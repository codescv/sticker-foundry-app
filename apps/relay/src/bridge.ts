import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  ClientToRelay,
  EngineToRelay,
  WS_CLOSE,
  makeEnvelope,
  newId,
  parseEnvelope,
  validatePayload,
  type BridgeMode,
  type Envelope,
  type EngineStatusPayload,
  type SseReplayResPayload,
} from '@sticker-foundry/protocol';
import type { RelayConfig } from './config';
import type { DeviceAuth } from './auth/device';
import type { Pairing } from './pair';
import { MediaError, type MediaService } from './media';
import { ConcurrencyLimiter, SlidingWindowLimiter, clientIp } from './ratelimit';
import { safeEqual } from './security';
import type { Logger } from './log';

const MAX_CLIENT_LEGS = 256;

const CLIENT_FORBIDDEN_TYPES = new Set(['device.revoked', 'sse.replay_res', 'rpc.res', 'sse.event']);
const CLIENT_FORBIDDEN_PREFIXES = ['engine.', 'relay.', 'pair.', 'bridge.'];

interface Leg {
  ws: WebSocket;
  alive: boolean;
  rotateTimer?: NodeJS.Timeout;
  forceTimer?: NodeJS.Timeout;
}

interface ClientLeg extends Leg {
  deviceId: string;
  expiresAt: number;
  ip: string;
}

interface EngineLeg extends Leg {
  id: number;
  bootId?: number | string;
  connSeq?: number;
  hello: boolean;
  draining: boolean;
  drainTimer?: NodeJS.Timeout;
  chain: Promise<void>;
}

interface PendingRpc {
  reqId: string;
  leg: ClientLeg;
  timer: NodeJS.Timeout;
}

export interface BridgeDeps {
  config: RelayConfig;
  auth: DeviceAuth;
  pairing: Pairing;
  media: MediaService | null;
  logger: Logger;
  mediaPutLimiter: SlidingWindowLimiter;
  mediaGetLimiter: SlidingWindowLimiter;
}

function nowS(): number {
  return Date.now() / 1000;
}

export function compareEngineKey(
  a: { boot_id: number | string; conn_seq: number },
  b: { boot_id: number | string; conn_seq: number },
): number {
  const sa = String(a.boot_id);
  const sb = String(b.boot_id);
  let c: number;
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    const ba = BigInt(sa);
    const bb = BigInt(sb);
    c = ba === bb ? 0 : ba > bb ? 1 : -1;
  } else {
    c = sa === sb ? 0 : sa > sb ? 1 : -1;
  }
  if (c !== 0) return c;
  return a.conn_seq === b.conn_seq ? 0 : a.conn_seq > b.conn_seq ? 1 : -1;
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n` +
        `X-Content-Type-Options: nosniff\r\n\r\n${text}`,
    );
  }
  socket.destroy();
}

function send(ws: WebSocket, data: string): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(data);
  return true;
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

/**
 * In-memory two-leg WebSocket bridge:
 * - `/engine`: single primary host bridge leg (monotonic `(boot_id, conn_seq)` takeover + 3s drain)
 * - `/ws`: authenticated mobile clients (`auth.hello` first-frame only, fail-closed `4453` until `revocationsSynced`)
 */
export class Bridge {
  private readonly config: RelayConfig;
  private readonly auth: DeviceAuth;
  private readonly pairing: Pairing;
  private readonly media: MediaService | null;
  private readonly log: Logger;
  private readonly mediaPutLimiter: SlidingWindowLimiter;
  private readonly mediaGetLimiter: SlidingWindowLimiter;
  private readonly wssClient: WebSocketServer;
  private readonly wssEngine: WebSocketServer;
  private readonly clients = new Set<ClientLeg>();
  private readonly pendingClients = new Set<WebSocket>();
  private readonly engines = new Set<EngineLeg>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private primary: EngineLeg | null = null;
  private runnerAlive = false;
  private bridgeMode: BridgeMode = 'passive';
  private statusSince = nowS();
  private engineSeq = 0;
  private heartbeat?: NodeJS.Timeout;
  private closed = false;
  private readonly hsConcurrent: ConcurrencyLimiter;
  private readonly hsRate: SlidingWindowLimiter;

  constructor(deps: BridgeDeps) {
    this.config = deps.config;
    this.auth = deps.auth;
    this.pairing = deps.pairing;
    this.media = deps.media;
    this.log = deps.logger;
    this.mediaPutLimiter = deps.mediaPutLimiter;
    this.mediaGetLimiter = deps.mediaGetLimiter;
    const L = this.config.limits;
    this.wssClient = new WebSocketServer({ noServer: true, maxPayload: L.clientMaxFrameBytes, perMessageDeflate: false });
    this.wssEngine = new WebSocketServer({ noServer: true, maxPayload: L.engineMaxFrameBytes, perMessageDeflate: false });
    this.hsConcurrent = new ConcurrencyLimiter(L.handshakeConcurrentPerIp);
    this.hsRate = new SlidingWindowLimiter(L.handshakePerMinutePerIp, 60_000);
    if (L.heartbeatMs > 0) {
      this.heartbeat = setInterval(() => this.beat(), L.heartbeatMs);
      this.heartbeat.unref();
    }
  }

  get engineOnline(): boolean {
    return !!this.primary && this.primary.ws.readyState === WebSocket.OPEN;
  }

  get revocationsSynced(): boolean {
    return this.auth.revocationsSynced;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  engineStatus(): EngineStatusPayload {
    return {
      online: this.engineOnline,
      revocations_synced: this.auth.revocationsSynced,
      runner_alive: this.engineOnline && this.runnerAlive,
      since: this.statusSince,
      mode: this.bridgeMode,
    };
  }

  /** Send a control frame (`pair.redeem`, `pair.burned`) directly to the live primary engine. */
  sendControlToEngine<P extends Record<string, unknown>>(type: string, payload: P): boolean {
    if (!this.primary || this.primary.ws.readyState !== WebSocket.OPEN) return false;
    return send(this.primary.ws, JSON.stringify(makeEnvelope(type, payload)));
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://relay.invalid');
    if (this.closed) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return true;
    }
    if (url.pathname === '/engine') {
      this.upgradeEngine(req, socket, head);
      return true;
    }
    if (url.pathname === '/ws') {
      this.upgradeClient(req, socket, head, url);
      return true;
    }
    return false;
  }

  private upgradeEngine(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const header = req.headers.authorization ?? '';
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m || !safeEqual(m[1].trim(), this.config.engineToken)) {
      this.log.warn('engine upgrade rejected: bad credentials');
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    this.wssEngine.handleUpgrade(req, socket, head, (ws) => this.onEngine(ws));
  }

  private upgradeClient(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    // Tokens MUST NEVER be accepted via URL query string.
    if (url.searchParams.has('token') || url.searchParams.has('device_token') || url.searchParams.has('auth')) {
      this.log.warn('client upgrade rejected: token in query string');
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    const ip = clientIp(req.headers['x-forwarded-for'], req.socket.remoteAddress, this.config.trustProxy);
    if (this.clients.size >= MAX_CLIENT_LEGS) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    if (!this.hsRate.hit(ip) || !this.hsConcurrent.acquire(ip)) {
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.hsConcurrent.release(ip);
    };
    socket.once('close', release);
    this.wssClient.handleUpgrade(req, socket, head, (ws) => this.onClient(ws, { ip, release }));
  }

  // ───────────────────────────── client leg ─────────────────────────────

  private onClient(ws: WebSocket, ctx: { ip: string; release: () => void }): void {
    this.pendingClients.add(ws);
    let leg: ClientLeg | null = null;
    const timer = setTimeout(() => {
      // Use GOING_AWAY (1001) on auth timeout so slow mobile networks never wipe a valid paired token.
      if (!leg) ws.close(WS_CLOSE.GOING_AWAY, 'auth timeout');
    }, this.config.limits.authHelloTimeoutMs);

    ws.on('message', (data, isBinary) => {
      if (leg) {
        this.onClientFrame(leg, data, isBinary);
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      leg = this.authenticateClient(ws, data, isBinary, ctx);
      if (leg) {
        clearTimeout(timer);
        ctx.release();
        this.pendingClients.delete(ws);
      }
    });
    ws.on('pong', () => {
      if (leg) leg.alive = true;
    });
    ws.on('error', (err) => this.log.warn('client leg error', { error: err.message }));
    ws.on('close', () => {
      clearTimeout(timer);
      ctx.release();
      this.pendingClients.delete(ws);
      if (leg) {
        this.clearLegTimers(leg);
        this.clients.delete(leg);
        for (const [reqId, pending] of this.pendingRpcs) {
          if (pending.leg === leg) {
            clearTimeout(pending.timer);
            this.pendingRpcs.delete(reqId);
          }
        }
      }
    });
  }

  private authenticateClient(
    ws: WebSocket,
    data: RawData,
    isBinary: boolean,
    ctx: { ip: string },
  ): ClientLeg | null {
    const fail = (code: number, reason: string) => {
      ws.close(code, reason);
      return null;
    };
    if (isBinary) return fail(WS_CLOSE.UNAUTHORIZED, 'auth required');
    const res = parseEnvelope(rawToString(data), this.config.limits.clientMaxFrameBytes);
    if (!res.ok || res.envelope.type !== 'auth.hello') {
      return fail(WS_CLOSE.UNAUTHORIZED, 'auth.hello required');
    }
    const v = validatePayload(ClientToRelay, 'auth.hello', res.envelope.payload);
    if (!v || !v.ok) return fail(WS_CLOSE.UNAUTHORIZED, 'invalid auth.hello');

    const hello = v.data;
    const verified = this.auth.verify(hello.device_token);
    if (!verified.ok) {
      if (verified.reason === 'revocations_unsynced') return fail(WS_CLOSE.ENGINE_OFFLINE, 'revocations_unsynced');
      if (verified.reason === 'revoked') return fail(WS_CLOSE.REVOKED, 'revoked');
      return fail(WS_CLOSE.UNAUTHORIZED, verified.reason);
    }

    const leg: ClientLeg = {
      ws,
      alive: true,
      deviceId: verified.claims.device_id,
      expiresAt: verified.claims.exp,
      ip: ctx.ip,
    };
    this.clients.add(leg);
    send(
      ws,
      JSON.stringify(
        makeEnvelope(
          'auth.ok',
          {
            device_id: leg.deviceId,
            engine_online: this.engineOnline,
            runner_alive: this.engineOnline && this.runnerAlive,
            server_ts: nowS(),
            expires_at: leg.expiresAt,
            mode: this.bridgeMode,
          },
          { reply_to: res.envelope.id },
        ),
      ),
    );
    this.scheduleRotate(leg);
    this.log.info('client leg authenticated', { device_id: leg.deviceId });

    if (hello.last_event_seq !== undefined) {
      this.requestEventReplay(leg, hello.last_event_seq);
    }
    return leg;
  }

  private requestEventReplay(leg: ClientLeg, since: number): void {
    if (!this.primary || this.primary.ws.readyState !== WebSocket.OPEN) {
      send(leg.ws, JSON.stringify(makeEnvelope('sse.resync_required', { reason: 'engine_offline' })));
      return;
    }
    const env = makeEnvelope('sse.replay_req', { since }, { id: newId('req'), device_id: leg.deviceId });
    send(this.primary.ws, JSON.stringify(env));
  }

  private sendError(ws: WebSocket, code: string, message: string, replyTo?: string): void {
    const payload: Record<string, unknown> = { code, message };
    if (replyTo) payload.reply_to = replyTo;
    send(ws, JSON.stringify(makeEnvelope('error', payload, replyTo ? { reply_to: replyTo } : {})));
  }

  private onClientFrame(leg: ClientLeg, data: RawData, isBinary: boolean): void {
    if (isBinary) {
      this.sendError(leg.ws, 'BAD_REQUEST', 'binary frames are not accepted');
      return;
    }
    const res = parseEnvelope(rawToString(data), this.config.limits.clientMaxFrameBytes);
    if (!res.ok) {
      this.sendError(leg.ws, 'BAD_REQUEST', res.error);
      return;
    }
    const env = res.envelope;

    if (CLIENT_FORBIDDEN_TYPES.has(env.type) || CLIENT_FORBIDDEN_PREFIXES.some((p) => env.type.startsWith(p))) {
      this.sendError(leg.ws, 'BAD_REQUEST', `frame type ${env.type} not allowed`, env.id);
      return;
    }

    switch (env.type) {
      case 'auth.hello':
        return;
      case 'ping':
        send(leg.ws, JSON.stringify(makeEnvelope('pong', { server_ts: nowS() }, { reply_to: env.id })));
        return;
      case 'auth.refresh':
        this.handleClientRefresh(leg, env);
        return;
      case 'media.sign_put':
        void this.handleClientMediaSignPut(leg, env);
        return;
      case 'media.sign_get':
        void this.handleClientMediaSignGet(leg, env);
        return;
      case 'sse.replay_req': {
        const since = typeof env.payload.since === 'number' && Number.isInteger(env.payload.since) && env.payload.since >= 0
          ? env.payload.since
          : null;
        if (since === null) {
          this.sendError(leg.ws, 'BAD_REQUEST', 'invalid since', env.id);
          return;
        }
        this.requestEventReplay(leg, since);
        return;
      }
      case 'rpc.req':
        this.handleClientRpc(leg, env);
        return;
      default:
        this.sendError(leg.ws, 'BAD_REQUEST', `unknown frame type: ${env.type}`, env.id);
    }
  }

  private handleClientRefresh(leg: ClientLeg, env: Envelope): void {
    if (!this.auth.revocationsSynced) {
      this.sendError(leg.ws, 'ENGINE_OFFLINE', 'revocations not synced', env.id);
      return;
    }
    if (this.auth.isRevoked(leg.deviceId)) {
      leg.ws.close(WS_CLOSE.REVOKED, 'revoked');
      return;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec >= leg.expiresAt) {
      leg.ws.close(WS_CLOSE.UNAUTHORIZED, 'expired');
      return;
    }
    const issued = this.auth.issue(leg.deviceId, nowSec, this.config.limits.deviceTokenTtlS);
    leg.expiresAt = issued.claims.exp;
    send(
      leg.ws,
      JSON.stringify(
        makeEnvelope(
          'auth.refreshed',
          {
            device_id: issued.claims.device_id,
            device_token: issued.token,
            expires_at: issued.claims.exp,
          },
          { reply_to: env.id },
        ),
      ),
    );
  }

  private async handleClientMediaSignPut(leg: ClientLeg, env: Envelope): Promise<void> {
    if (!this.media) {
      this.sendError(leg.ws, 'INTERNAL', 'media storage not configured', env.id);
      return;
    }
    if (!this.auth.revocationsSynced) {
      this.sendError(leg.ws, 'ENGINE_OFFLINE', 'revocations not synced', env.id);
      return;
    }
    if (this.auth.isRevoked(leg.deviceId)) {
      leg.ws.close(WS_CLOSE.REVOKED, 'revoked');
      return;
    }
    if (!this.mediaPutLimiter.hit(leg.deviceId)) {
      this.sendError(leg.ws, 'RATE_LIMITED', 'media sign-put rate limit exceeded', env.id);
      return;
    }
    try {
      const signed = await this.media.signPut('client', env.payload);
      if (this.auth.isRevoked(leg.deviceId)) {
        leg.ws.close(WS_CLOSE.REVOKED, 'revoked');
        return;
      }
      send(leg.ws, JSON.stringify(makeEnvelope('media.sign_put.ok', signed as unknown as Record<string, unknown>, { reply_to: env.id })));
    } catch (err) {
      this.sendMediaError(leg.ws, err, env.id);
    }
  }

  private async handleClientMediaSignGet(leg: ClientLeg, env: Envelope): Promise<void> {
    if (!this.media) {
      this.sendError(leg.ws, 'INTERNAL', 'media storage not configured', env.id);
      return;
    }
    if (!this.auth.revocationsSynced) {
      this.sendError(leg.ws, 'ENGINE_OFFLINE', 'revocations not synced', env.id);
      return;
    }
    if (this.auth.isRevoked(leg.deviceId)) {
      leg.ws.close(WS_CLOSE.REVOKED, 'revoked');
      return;
    }
    if (!this.mediaGetLimiter.hit(leg.deviceId)) {
      this.sendError(leg.ws, 'RATE_LIMITED', 'media sign-get rate limit exceeded', env.id);
      return;
    }
    try {
      const signed = await this.media.signGet(env.payload.object);
      if (this.auth.isRevoked(leg.deviceId)) {
        leg.ws.close(WS_CLOSE.REVOKED, 'revoked');
        return;
      }
      send(leg.ws, JSON.stringify(makeEnvelope('media.sign_get.ok', signed as unknown as Record<string, unknown>, { reply_to: env.id })));
    } catch (err) {
      this.sendMediaError(leg.ws, err, env.id);
    }
  }

  private sendMediaError(ws: WebSocket, err: unknown, replyTo: string): void {
    if (err instanceof MediaError) {
      this.sendError(ws, err.code, err.message, replyTo);
      return;
    }
    this.log.error('media signing failed', { error: err instanceof Error ? err.message : String(err) });
    this.sendError(ws, 'INTERNAL', 'media signing failed', replyTo);
  }

  private handleClientRpc(leg: ClientLeg, env: Envelope): void {
    if (this.auth.isRevoked(leg.deviceId)) {
      leg.ws.close(WS_CLOSE.REVOKED, 'revoked');
      return;
    }
    const v = validatePayload(ClientToRelay, 'rpc.req', env.payload);
    if (!v || !v.ok) {
      send(
        leg.ws,
        JSON.stringify(
          makeEnvelope(
            'rpc.res',
            {
              status: 400,
              body: { ok: false, error: { code: 'BAD_REQUEST', message: v && !v.ok ? v.error : 'invalid rpc.req' } },
            },
            { reply_to: env.id, device_id: leg.deviceId },
          ),
        ),
      );
      return;
    }

    if (!this.primary || this.primary.ws.readyState !== WebSocket.OPEN) {
      send(
        leg.ws,
        JSON.stringify(
          makeEnvelope(
            'rpc.res',
            {
              status: 503,
              body: { ok: false, error: { code: 'ENGINE_OFFLINE', message: 'Host bridge is offline' } },
            },
            { reply_to: env.id, device_id: leg.deviceId },
          ),
        ),
      );
      return;
    }

    // Relay ALWAYS overwrites device_id with the authenticated client's device_id.
    const forwarded = makeEnvelope('rpc.req', v.data as unknown as Record<string, unknown>, {
      id: env.id,
      ts: env.ts,
      device_id: leg.deviceId,
    });

    const timer = setTimeout(() => {
      const pending = this.pendingRpcs.get(env.id);
      if (!pending) return;
      this.pendingRpcs.delete(env.id);
      send(
        pending.leg.ws,
        JSON.stringify(
          makeEnvelope(
            'rpc.res',
            {
              status: 504,
              body: { ok: false, error: { code: 'ENGINE_OFFLINE', message: 'Host bridge RPC timed out' } },
            },
            { reply_to: env.id, device_id: pending.leg.deviceId },
          ),
        ),
      );
    }, this.config.limits.rpcTimeoutMs);
    timer.unref();

    this.pendingRpcs.set(env.id, { reqId: env.id, leg, timer });
    send(this.primary.ws, JSON.stringify(forwarded));
  }

  private failAllPendingRpcs(message: string): void {
    for (const [reqId, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(reqId);
      send(
        pending.leg.ws,
        JSON.stringify(
          makeEnvelope(
            'rpc.res',
            {
              status: 503,
              body: { ok: false, error: { code: 'ENGINE_OFFLINE', message } },
            },
            { reply_to: reqId, device_id: pending.leg.deviceId },
          ),
        ),
      );
    }
  }

  // ───────────────────────────── engine leg ─────────────────────────────

  private onEngine(ws: WebSocket): void {
    const leg: EngineLeg = {
      ws,
      alive: true,
      id: ++this.engineSeq,
      hello: false,
      draining: false,
      chain: Promise.resolve(),
    };
    this.engines.add(leg);
    const timer = setTimeout(() => {
      if (!leg.hello) ws.close(WS_CLOSE.UNAUTHORIZED, 'engine.hello required');
    }, this.config.limits.engineHelloTimeoutMs);

    ws.on('message', (data, isBinary) => {
      if (!leg.hello) {
        clearTimeout(timer);
        this.handleEngineHello(leg, data, isBinary);
        return;
      }
      leg.chain = leg.chain
        .then(() => this.onEngineFrame(leg, data, isBinary))
        .catch((err) => this.log.error('engine frame failed', { error: err instanceof Error ? err.message : String(err) }));
    });
    ws.on('pong', () => {
      leg.alive = true;
    });
    ws.on('error', (err) => this.log.warn('engine leg error', { error: err.message }));
    ws.on('close', (code) => {
      clearTimeout(timer);
      this.clearLegTimers(leg);
      if (leg.drainTimer) clearTimeout(leg.drainTimer);
      this.engines.delete(leg);
      if (this.primary === leg) {
        this.primary = null;
        this.runnerAlive = false;
        this.statusSince = nowS();
        this.log.warn('engine primary disconnected', { code });
        this.failAllPendingRpcs('Host bridge disconnected');
        this.broadcastStatus();
      }
    });
  }

  private handleEngineHello(leg: EngineLeg, data: RawData, isBinary: boolean): void {
    if (isBinary) {
      leg.ws.close(WS_CLOSE.UNAUTHORIZED, 'engine.hello required');
      return;
    }
    const res = parseEnvelope(rawToString(data), this.config.limits.engineMaxFrameBytes);
    if (!res.ok || res.envelope.type !== 'engine.hello') {
      leg.ws.close(WS_CLOSE.UNAUTHORIZED, 'engine.hello required');
      return;
    }
    const v = validatePayload(EngineToRelay, 'engine.hello', res.envelope.payload);
    if (!v || !v.ok) {
      leg.ws.close(WS_CLOSE.UNAUTHORIZED, 'invalid engine.hello');
      return;
    }
    const hello = v.data;
    const cur = this.primary;
    if (cur && cur.bootId !== undefined && cur.connSeq !== undefined) {
      if (compareEngineKey(hello, { boot_id: cur.bootId, conn_seq: cur.connSeq }) <= 0) {
        this.log.warn('engine leg rejected: not newer than primary', {
          boot_id: String(hello.boot_id),
          conn_seq: hello.conn_seq,
        });
        leg.ws.close(WS_CLOSE.SUPERSEDED, 'superseded');
        return;
      }
    }

    leg.hello = true;
    leg.bootId = hello.boot_id;
    leg.connSeq = hello.conn_seq;
    const wasOnline = !!cur;
    const prevRunner = this.runnerAlive;
    this.primary = leg;
    this.bridgeMode = hello.mode;
    this.runnerAlive = hello.runner_alive;
    if (cur) this.drainEngine(cur);

    // Seed revocations & flip fail-closed gate open.
    this.auth.markRevocationsSynced(hello.revoked_device_ids);
    this.disconnectRevokedClients(hello.revoked_device_ids);

    send(
      leg.ws,
      JSON.stringify(
        makeEnvelope('engine.welcome', { primary: true, server_ts: nowS() }, { reply_to: res.envelope.id }),
      ),
    );
    this.scheduleRotate(leg);
    this.log.info('engine leg primary', {
      boot_id: String(hello.boot_id),
      conn_seq: hello.conn_seq,
      mode: hello.mode,
      runner_alive: hello.runner_alive,
      takeover: wasOnline,
    });
    if (!wasOnline || prevRunner !== this.runnerAlive) {
      this.statusSince = nowS();
      this.broadcastStatus();
    }
  }

  private drainEngine(old: EngineLeg): void {
    old.draining = true;
    this.clearLegTimers(old);
    old.drainTimer = setTimeout(() => old.ws.close(WS_CLOSE.SUPERSEDED, 'superseded'), this.config.limits.engineDrainMs);
  }

  private broadcastStatus(): void {
    const frame = JSON.stringify(makeEnvelope('engine.status', this.engineStatus() as unknown as Record<string, unknown>));
    for (const c of this.clients) send(c.ws, frame);
  }

  private replyEngine(leg: EngineLeg, type: string, payload: Record<string, unknown>, replyTo?: string): void {
    send(leg.ws, JSON.stringify(makeEnvelope(type, payload, replyTo ? { reply_to: replyTo } : {})));
  }

  private async onEngineFrame(leg: EngineLeg, data: RawData, isBinary: boolean): Promise<void> {
    if (isBinary) {
      this.replyEngine(leg, 'error', { code: 'BAD_REQUEST', message: 'binary frames not accepted' });
      return;
    }
    const raw = rawToString(data);
    const res = parseEnvelope(raw, this.config.limits.engineMaxFrameBytes);
    if (!res.ok) {
      this.replyEngine(leg, 'error', { code: 'BAD_REQUEST', message: res.error });
      return;
    }
    const env = res.envelope;

    switch (env.type) {
      case 'engine.hello':
      case 'pong':
        return;
      case 'ping':
        this.replyEngine(leg, 'pong', { server_ts: nowS() }, env.id);
        return;
      case 'pair.offer': {
        const v = validatePayload(EngineToRelay, 'pair.offer', env.payload);
        if (!v || !v.ok) return this.replyEngine(leg, 'error', { code: 'BAD_REQUEST', message: 'invalid pair.offer' }, env.id);
        this.pairing.setOffer(v.data);
        return;
      }
      case 'device.revoked': {
        const v = validatePayload(EngineToRelay, 'device.revoked', env.payload);
        if (!v || !v.ok) return this.replyEngine(leg, 'error', { code: 'BAD_REQUEST', message: 'invalid device.revoked' }, env.id);
        this.auth.revoke(v.data.device_ids);
        this.disconnectRevokedClients(v.data.device_ids);
        return;
      }
      case 'bridge.runner_status': {
        const v = validatePayload(EngineToRelay, 'bridge.runner_status', env.payload);
        if (!v || !v.ok) return;
        if (this.runnerAlive !== v.data.runner_alive) {
          this.runnerAlive = v.data.runner_alive;
          this.broadcastStatus();
        }
        return;
      }
      case 'media.sign_put': {
        if (!this.media) return this.replyEngine(leg, 'error', { code: 'INTERNAL', message: 'media storage not configured' }, env.id);
        try {
          const signed = await this.media.signPut('engine', env.payload);
          this.replyEngine(leg, 'media.sign_put.ok', signed as unknown as Record<string, unknown>, env.id);
        } catch (err) {
          this.sendMediaError(leg.ws, err, env.id);
        }
        return;
      }
      case 'media.sign_get': {
        if (!this.media) return this.replyEngine(leg, 'error', { code: 'INTERNAL', message: 'media storage not configured' }, env.id);
        try {
          const signed = await this.media.signGet(env.payload.object);
          this.replyEngine(leg, 'media.sign_get.ok', signed as unknown as Record<string, unknown>, env.id);
        } catch (err) {
          this.sendMediaError(leg.ws, err, env.id);
        }
        return;
      }
      case 'rpc.res': {
        const replyTo = env.reply_to;
        if (replyTo && this.pendingRpcs.has(replyTo)) {
          const pending = this.pendingRpcs.get(replyTo)!;
          clearTimeout(pending.timer);
          this.pendingRpcs.delete(replyTo);
          send(pending.leg.ws, raw);
          return;
        }
        if (env.device_id) {
          for (const c of this.clients) {
            if (c.deviceId === env.device_id) send(c.ws, raw);
          }
        }
        return;
      }
      case 'sse.replay_res': {
        const v = validatePayload(EngineToRelay, 'sse.replay_res', env.payload);
        if (!v || !v.ok) return;
        this.deliverReplay(env.device_id, v.data);
        return;
      }
      case 'sse.event': {
        if (env.device_id) {
          for (const c of this.clients) if (c.deviceId === env.device_id) send(c.ws, raw);
        } else {
          for (const c of this.clients) send(c.ws, raw);
        }
        return;
      }
      default:
        return;
    }
  }

  private deliverReplay(deviceId: string | undefined, res: SseReplayResPayload): void {
    const targets = deviceId ? [...this.clients].filter((c) => c.deviceId === deviceId) : [];
    if (!targets.length) return;
    if (res.resync_required) {
      const frame = JSON.stringify(
        makeEnvelope('sse.resync_required', {
          reason: res.reason ?? 'gap',
          ...(res.min_seq !== undefined ? { min_seq: res.min_seq } : {}),
          ...(res.max_seq !== undefined ? { max_seq: res.max_seq } : {}),
        }),
      );
      for (const c of targets) send(c.ws, frame);
      return;
    }
    for (const item of res.events) {
      const frame = JSON.stringify(
        makeEnvelope('sse.event', item.payload as unknown as Record<string, unknown>, {
          seq: item.seq,
          ts: item.ts,
          device_id: deviceId,
        }),
      );
      for (const c of targets) send(c.ws, frame);
    }
  }

  private disconnectRevokedClients(ids: string[]): void {
    if (!ids.length) return;
    const set = new Set(ids);
    for (const c of this.clients) {
      if (set.has(c.deviceId)) {
        this.log.info('disconnecting revoked client leg', { device_id: c.deviceId });
        c.ws.close(WS_CLOSE.REVOKED, 'revoked');
      }
    }
  }

  // ───────────────────────────── timers & lifecycle ─────────────────────────────

  private scheduleRotate(leg: Leg): void {
    const L = this.config.limits;
    if (L.rotateAfterMs <= 0) return;
    leg.rotateTimer = setTimeout(() => {
      send(leg.ws, JSON.stringify(makeEnvelope('relay.rotate', { grace_ms: L.rotateGraceMs })));
      leg.forceTimer = setTimeout(() => leg.ws.close(WS_CLOSE.ROTATE, 'rotate'), L.rotateForceCloseMs);
      leg.forceTimer.unref();
    }, L.rotateAfterMs);
    leg.rotateTimer.unref();
  }

  private clearLegTimers(leg: Leg): void {
    if (leg.rotateTimer) clearTimeout(leg.rotateTimer);
    if (leg.forceTimer) clearTimeout(leg.forceTimer);
    leg.rotateTimer = undefined;
    leg.forceTimer = undefined;
  }

  private beat(): void {
    const legs: Leg[] = [...this.clients, ...this.engines];
    for (const leg of legs) {
      if (!leg.alive) {
        leg.ws.terminate();
        continue;
      }
      leg.alive = false;
      try {
        leg.ws.ping();
      } catch {
        /* closing */
      }
    }
  }

  async shutdown(retryMs = this.config.limits.restartRetryMs): Promise<void> {
    if (this.closed) return;
    const frame = JSON.stringify(makeEnvelope('relay.restarting', { retry_ms: retryMs }));
    for (const c of this.clients) send(c.ws, frame);
    for (const e of this.engines) send(e.ws, frame);
    await new Promise((r) => setTimeout(r, 80));
    this.close(WS_CLOSE.SERVICE_RESTART, 'restarting');
  }

  close(code: number = WS_CLOSE.GOING_AWAY, reason = 'going away'): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.failAllPendingRpcs('Relay shutting down');
    for (const c of this.clients) {
      this.clearLegTimers(c);
      c.ws.close(code, reason);
    }
    for (const ws of this.pendingClients) ws.close(code, reason);
    for (const e of this.engines) {
      this.clearLegTimers(e);
      if (e.drainTimer) clearTimeout(e.drainTimer);
      e.ws.close(code, reason);
    }
    this.clients.clear();
    this.pendingClients.clear();
    this.engines.clear();
    this.primary = null;
    this.wssClient.close();
    this.wssEngine.close();
  }
}
