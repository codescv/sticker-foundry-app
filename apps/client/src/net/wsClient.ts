import { PROTOCOL_VERSION, WS_CLOSE } from '@sticker-foundry/protocol';
import { recordWebDiag } from '../native/webDiagLog';
import type { SseEventMessage } from './types';

export { PROTOCOL_VERSION, WS_CLOSE };

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'online'
  | 'engine_offline'
  | 'revoked';

export interface RpcRequestPayload {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface RpcResponsePayload {
  status: number;
  body: unknown;
}

export interface WsEnvelope {
  v: number;
  type: string;
  id: string;
  ts: number;
  reply_to?: string;
  seq?: number;
  device_id?: string;
  payload?: Record<string, unknown>;
}

export interface WsClientCallbacks {
  onStateChange: (state: ConnectionState) => void;
  onRunnerAlive: (alive: boolean) => void;
  onSseEvent: (event: SseEventMessage) => void;
  onResyncRequired: () => void;
  onTokenRefreshed: (token: string, expiresAt: number) => void;
  onTokenRevoked: (reason: 'expired' | 'revoked') => void;
}

interface PendingRpc {
  resolve: (res: RpcResponsePayload) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const RPC_TIMEOUT_MS = 60_000;
const HEARTBEAT_MS = 25_000;
const REFRESH_THRESHOLD_S = 14 * 86400;

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function relayOriginToWsUrl(relayOrigin: string): string {
  const u = new URL(relayOrigin);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = '';
  u.hash = '';
  return u.toString();
}

export class RelayWsClient {
  private relayOrigin = '';
  private deviceToken = '';
  private tokenExp = 0;
  private ws: WebSocket | null = null;
  private intentionalClose = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempts = 0;
  private lastEventSeq = 0;
  private authed = false;
  private pending = new Map<string, PendingRpc>();
  private openWaiters: Array<() => void> = [];
  private callbacks: WsClientCallbacks;

  constructor(callbacks: WsClientCallbacks) {
    this.callbacks = callbacks;
  }

  connect(relayOrigin: string, deviceToken: string, tokenExp = 0): void {
    this.relayOrigin = relayOrigin;
    this.deviceToken = deviceToken;
    this.tokenExp = tokenExp;
    this.intentionalClose = false;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    this.openSocket();
  }

  updateToken(deviceToken: string, tokenExp: number): void {
    this.deviceToken = deviceToken;
    this.tokenExp = tokenExp;
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.authed = false;
    this.clearReconnectTimer();
    this.clearHeartbeat();
    this.failPending(new Error('WS_DISCONNECTED'));
    if (this.ws) {
      try {
        this.ws.close(1000, 'client_disconnect');
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
    this.callbacks.onStateChange('disconnected');
  }

  reconnectNow(): void {
    if (!this.relayOrigin || !this.deviceToken || this.intentionalClose) return;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      if (this.authed) {
        this.sendEnvelope('ping', {});
        return;
      }
    }
    this.openSocket();
  }

  getLastEventSeq(): number {
    return this.lastEventSeq;
  }

  isReady(): boolean {
    return this.authed && this.ws?.readyState === WebSocket.OPEN;
  }

  async rpc(req: RpcRequestPayload): Promise<RpcResponsePayload> {
    if (!this.isReady()) {
      await this.waitUntilReady(8_000);
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return {
        status: 503,
        body: { ok: false, error: { code: 'ENGINE_OFFLINE', message: 'Relay socket offline' } },
      };
    }

    const id = makeId('req');
    const env: WsEnvelope = {
      v: PROTOCOL_VERSION,
      type: 'rpc.req',
      id,
      ts: Date.now() / 1000,
      payload: {
        method: req.method,
        path: req.path,
        ...(req.query ? { query: req.query } : {}),
        ...(req.headers ? { headers: req.headers } : {}),
        ...(req.body !== undefined ? { body: req.body } : {}),
      },
    };

    return new Promise<RpcResponsePayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          status: 504,
          body: { ok: false, error: { code: 'RPC_TIMEOUT', message: 'Request timed out' } },
        });
      }, RPC_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws?.send(JSON.stringify(env));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private waitUntilReady(timeoutMs: number): Promise<void> {
    if (this.isReady()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.openWaiters.push(() => {
        clearTimeout(timer);
        done();
      });
    });
  }

  private flushOpenWaiters(): void {
    const list = this.openWaiters.splice(0, this.openWaiters.length);
    for (const fn of list) fn();
  }

  private openSocket(): void {
    this.clearHeartbeat();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.onopen = null;
        old.onmessage = null;
        old.onerror = null;
        old.onclose = null;
        old.close();
      } catch {
        // Ignore cleanup errors.
      }
    }

    if (!this.relayOrigin || !this.deviceToken) return;
    this.authed = false;
    this.callbacks.onStateChange('connecting');

    const wsUrl = relayOriginToWsUrl(this.relayOrigin);
    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.sendEnvelope('auth.hello', {
        device_token: this.deviceToken,
        ...(this.lastEventSeq > 0 ? { last_event_seq: this.lastEventSeq } : {}),
      });
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      if (typeof event.data !== 'string') return;
      let msg: WsEnvelope;
      try {
        msg = JSON.parse(event.data) as WsEnvelope;
      } catch {
        return;
      }
      this.handleMessage(msg);
    };

    socket.onerror = () => {
      // Handled by onclose.
    };

    socket.onclose = (ev) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.authed = false;
      this.clearHeartbeat();
      this.failPendingAsOffline();

      if (this.intentionalClose) return;

      recordWebDiag('WS', `close code=${ev.code}`);

      // CRITICAL: 4453 (and HTTP 503) means engine offline / revocations unsynced.
      // NEVER wipe paired device token on 4453!
      if (ev.code === WS_CLOSE.ENGINE_OFFLINE) {
        this.callbacks.onStateChange('engine_offline');
        this.scheduleReconnect();
        return;
      }

      // Slow-network handshake timeout (e.g. relay closes 4401 with reason "auth timeout" / "auth_timeout")
      // must reconnect instead of falsely wiping a valid paired token.
      const reasonLower = String(ev.reason ?? '').toLowerCase();
      if (ev.code === WS_CLOSE.UNAUTHORIZED && reasonLower.includes('timeout')) {
        this.callbacks.onStateChange('engine_offline');
        this.scheduleReconnect();
        return;
      }

      if (
        ev.code === WS_CLOSE.UNAUTHORIZED ||
        ev.code === WS_CLOSE.FORBIDDEN ||
        ev.code === WS_CLOSE.REVOKED
      ) {
        this.callbacks.onStateChange('revoked');
        this.callbacks.onTokenRevoked(ev.code === WS_CLOSE.REVOKED ? 'revoked' : 'expired');
        return;
      }

      if (ev.code === WS_CLOSE.ROTATE) {
        this.reconnectAttempts = 0;
        this.openSocket();
        return;
      }

      this.callbacks.onStateChange('engine_offline');
      this.scheduleReconnect();
    };
  }

  private handleMessage(msg: WsEnvelope): void {
    const payload = (msg.payload ?? {}) as Record<string, unknown>;

    switch (msg.type) {
      case 'auth.ok': {
        this.authed = true;
        this.reconnectAttempts = 0;
        const engineOnline = payload.engine_online !== false;
        const runnerAlive = payload.runner_alive !== false;
        if (typeof payload.expires_at === 'number') {
          this.tokenExp = payload.expires_at;
        }
        this.callbacks.onRunnerAlive(runnerAlive);
        this.callbacks.onStateChange(engineOnline ? 'online' : 'engine_offline');
        recordWebDiag('WS', `auth.ok engine_online=${engineOnline} runner_alive=${runnerAlive}`);
        this.startHeartbeat();
        this.flushOpenWaiters();
        this.maybeSilentRefresh();
        break;
      }

      case 'auth.refreshed':
      case 'auth.refresh.ok': {
        if (typeof payload.device_token === 'string' && typeof payload.expires_at === 'number') {
          this.deviceToken = payload.device_token;
          this.tokenExp = payload.expires_at;
          this.callbacks.onTokenRefreshed(payload.device_token, payload.expires_at);
        }
        break;
      }

      case 'rpc.res': {
        const replyTo = msg.reply_to;
        if (!replyTo) return;
        const entry = this.pending.get(replyTo);
        if (!entry) return;
        this.pending.delete(replyTo);
        clearTimeout(entry.timer);
        const status = typeof payload.status === 'number' ? payload.status : 500;
        entry.resolve({ status, body: payload.body });
        break;
      }

      case 'sse.event': {
        const seq = typeof msg.seq === 'number' ? msg.seq : Number(payload.seq ?? 0);
        if (seq > this.lastEventSeq) this.lastEventSeq = seq;
        this.callbacks.onSseEvent({
          seq,
          event: String(payload.event ?? ''),
          project_id: typeof payload.project_id === 'string' ? payload.project_id : undefined,
          ref_id: typeof payload.ref_id === 'string' ? payload.ref_id : undefined,
          data: (payload.data && typeof payload.data === 'object'
            ? (payload.data as Record<string, unknown>)
            : undefined),
        });
        break;
      }

      case 'sse.resync_required': {
        this.callbacks.onResyncRequired();
        break;
      }

      case 'bridge.runner_status': {
        if (typeof payload.runner_alive === 'boolean') {
          this.callbacks.onRunnerAlive(payload.runner_alive);
        }
        break;
      }

      case 'engine.status': {
        const online = payload.online !== false;
        this.callbacks.onStateChange(online ? 'online' : 'engine_offline');
        const runnerSuffix =
          typeof payload.runner_alive === 'boolean' ? ` runner_alive=${payload.runner_alive}` : '';
        recordWebDiag('WS', `engine.status online=${online}${runnerSuffix}`);
        if (typeof payload.runner_alive === 'boolean') {
          this.callbacks.onRunnerAlive(payload.runner_alive);
        }
        break;
      }

      case 'relay.rotate':
      case 'relay.restarting': {
        this.reconnectAttempts = 0;
        this.openSocket();
        break;
      }

      case 'ping': {
        this.sendEnvelope('pong', {});
        break;
      }

      default:
        break;
    }
  }

  private maybeSilentRefresh(): void {
    if (!this.tokenExp) return;
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.tokenExp - nowSec < REFRESH_THRESHOLD_S) {
      this.sendEnvelope('auth.refresh', {});
    }
  }

  private sendEnvelope(type: string, payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const env: WsEnvelope = {
      v: PROTOCOL_VERSION,
      type,
      id: makeId('msg'),
      ts: Date.now() / 1000,
      payload,
    };
    try {
      this.ws.send(JSON.stringify(env));
    } catch {
      // Ignore send failure during close.
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendEnvelope('ping', {});
    }, HEARTBEAT_MS);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delay = Math.min(15_000, 800 * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    const jitter = Math.floor(Math.random() * 250);
    this.reconnectTimer = setTimeout(() => {
      if (!this.intentionalClose) {
        this.openSocket();
      }
    }, delay + jitter);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private failPendingAsOffline(): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({
        status: 503,
        body: { ok: false, error: { code: 'ENGINE_OFFLINE', message: 'Connection closed' } },
      });
      this.pending.delete(id);
    }
  }

  private failPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}
