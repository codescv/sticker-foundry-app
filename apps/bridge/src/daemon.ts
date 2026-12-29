import { createHash, randomBytes, randomInt } from 'node:crypto';
import WebSocket from 'ws';
import {
  LIMITS,
  buildPairUri,
  makeEnvelope,
  parseEnvelope,
  type Envelope,
  type MediaSignPutReq,
  type MediaSignPutRes,
  type RpcReqPayload,
  type SseEventPayload,
} from '@sticker-foundry/protocol';
import { createBridgeRoutes } from './bridgeRoutes';
import { BRIDGE_VERSION } from './config';
import { EmailSender } from './email/sender';
import { ThreadStore } from './email/threads';
import { MediaHydrator, type MediaSignerClient } from './media/hydrator';
import { RpcDispatcher } from './rpc/dispatcher';
import { BridgeStateLock, DeviceStore } from './stateLock';
import type { LiveStudioProcess } from './studio/procGuard';
import { SKEW_EXIT_CODE } from './studio/schemaGuard';
import type { StudioAdapter } from './studio/types';
import { StudioTailer } from './sync/tailer';

export interface BridgeDaemonOptions {
  relayWsUrl: string;
  relayHttpOrigin: string;
  engineToken: string;
  bridgeStateDir: string;
  studio: StudioAdapter;
  agentEmail?: string;
  emailCmd?: string;
  allowCustomRecipient?: boolean;
  paidHourlyCap?: number;
  runnerAlive?: boolean;
  runnerProbeFn?: () => boolean;
  skewConfig?: {
    dataDir: string;
    studioDir: string;
    initialSchemaVersion: number;
    initialMainMjsMtimeMs: number;
    procScanFn?: (dataDir: string) => LiveStudioProcess;
  };
  useLock?: boolean;
  onSkewExit?: (reason: string, exitCode: number) => void;
  logger?: {
    info(msg: string, fields?: Record<string, unknown>): void;
    warn(msg: string, fields?: Record<string, unknown>): void;
    error(msg: string, fields?: Record<string, unknown>): void;
  };
}

export interface CreatedPairOffer {
  code: string;
  uri: string;
  expires_at: number;
  code_hash: string;
  salt: string;
}

const silentLog = { info() {}, warn() {}, error() {} };

/**
 * Outbound host bridge daemon connecting to Relay `/engine` over WSS:
 * - Monotonic `(boot_id, conn_seq)` seamless 55-min rotation takeover
 * - Seeds `revoked_device_ids` on `engine.hello` and persists `pair.redeem` in `DeviceStore`
 * - Dispatches `rpc.req` through zero-trust `RpcDispatcher` + `MediaHydrator`
 * - Publishes SQLite events, job progress, and Email-Agent replies via `StudioTailer`
 */
export class BridgeDaemon {
  readonly devices: DeviceStore;
  readonly threads: ThreadStore;
  readonly dispatcher: RpcDispatcher;
  readonly hydrator: MediaHydrator;
  readonly emailSender: EmailSender;
  readonly tailer: StudioTailer;
  private readonly lock: BridgeStateLock | null;
  private readonly bootId = Date.now();
  private readonly startedAtMs = Date.now();
  private readonly log;
  private connSeq = 0;
  private ws: WebSocket | null = null;
  private pendingWs: WebSocket | null = null;
  private connected = false;
  private runnerAlive: boolean;
  private closing = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 500;
  private readyResolve: (() => void) | null = null;
  private readonly readyPromise: Promise<void>;

  constructor(private readonly opts: BridgeDaemonOptions) {
    this.log = opts.logger ?? silentLog;
    this.runnerAlive = opts.runnerAlive ?? (opts.runnerProbeFn ? opts.runnerProbeFn() : true);
    this.lock = opts.useLock === false ? null : new BridgeStateLock(opts.bridgeStateDir);
    this.devices = new DeviceStore(opts.bridgeStateDir);
    this.threads = new ThreadStore(opts.bridgeStateDir);

    const signer: MediaSignerClient = {
      signPut: (req) => this.httpSignPut(req),
      signGet: (object) => this.httpSignGet(object),
    };

    this.hydrator = new MediaHydrator(opts.studio, signer);
    this.emailSender = new EmailSender({
      studio: opts.studio,
      threads: this.threads,
      signer,
      agentEmail: opts.agentEmail,
      emailCmd: opts.emailCmd,
      allowCustomRecipient: opts.allowCustomRecipient,
      logger: this.log,
    });

    const bridgeHandler = createBridgeRoutes({
      studio: opts.studio,
      threads: this.threads,
      emailSender: this.emailSender,
      signer,
      bridgeVersion: BRIDGE_VERSION,
      agentEmail: opts.agentEmail,
      isRunnerAlive: () => this.runnerAlive,
      isRelayConnected: () => this.connected,
      paidCapHourly: opts.paidHourlyCap ?? 0,
      getPaidCallsLastHour: () => this.dispatcher.paidCallsLastHour,
      startedAtMs: this.startedAtMs,
    });

    this.dispatcher = new RpcDispatcher({
      studio: opts.studio,
      bridgeHandler,
      hydrator: this.hydrator,
      paidHourlyCap: opts.paidHourlyCap ?? 0,
    });

    this.tailer = new StudioTailer({
      studio: opts.studio,
      threads: this.threads,
      hydrator: this.hydrator,
      emitSseEvent: (seq, payload) => this.emitSseEvent(seq, payload),
      onRunnerStatusChange: (alive) => {
        this.runnerAlive = alive;
        this.sendFrame(makeEnvelope('bridge.runner_status', { runner_alive: alive }));
      },
      onSkew: (reason) => {
        this.log.warn('runtime studio skew detected; draining for clean restart', { reason, exitCode: SKEW_EXIT_CODE });
        void this.close().finally(() => {
          if (this.opts.onSkewExit) this.opts.onSkewExit(reason, SKEW_EXIT_CODE);
          else process.exit(SKEW_EXIT_CODE);
        });
      },
      skewConfig: opts.skewConfig,
      runnerProbeFn: opts.runnerProbeFn,
    });

    this.readyPromise = new Promise<void>((resolve) => {
      this.readyResolve = resolve;
    });
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get isRunnerAlive(): boolean {
    return this.runnerAlive;
  }

  setRunnerAlive(alive: boolean): void {
    if (this.runnerAlive === alive) return;
    this.runnerAlive = alive;
    this.sendFrame(makeEnvelope('bridge.runner_status', { runner_alive: alive }));
  }

  async start(): Promise<void> {
    if (this.lock) this.lock.acquire();
    await this.tailer.start();
    this.connect();
    await this.readyPromise;
  }

  private async httpSignPut(req: MediaSignPutReq): Promise<MediaSignPutRes> {
    const resp = await fetch(`${this.opts.relayHttpOrigin}/media/sign-put`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.opts.engineToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(req),
    });
    if (!resp.ok) {
      throw new Error(`Relay /media/sign-put failed (${resp.status})`);
    }
    return (await resp.json()) as MediaSignPutRes;
  }

  private async httpSignGet(object: string): Promise<{ object: string; url: string; expires_at: number }> {
    const resp = await fetch(`${this.opts.relayHttpOrigin}/media/sign-get`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.opts.engineToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ object }),
    });
    if (!resp.ok) {
      throw new Error(`Relay /media/sign-get failed (${resp.status})`);
    }
    return (await resp.json()) as { object: string; url: string; expires_at: number };
  }

  private connect(isRotation = false): void {
    if (this.closing) return;
    const seq = ++this.connSeq;
    const prevWs = isRotation ? this.ws : null;

    const ws = new WebSocket(this.opts.relayWsUrl, {
      headers: { Authorization: `Bearer ${this.opts.engineToken}` },
    });
    this.pendingWs = ws;

    ws.on('open', () => {
      this.reconnectDelayMs = 500;
      this.devices.reload();
      const hello = makeEnvelope('engine.hello', {
        boot_id: this.bootId,
        conn_seq: seq,
        mode: this.opts.studio.mode,
        runner_alive: this.runnerAlive,
        revoked_device_ids: this.devices.getRevokedIds(),
        bridge_version: BRIDGE_VERSION,
      });
      ws.send(JSON.stringify(hello));
    });

    ws.on('message', (data) => {
      const parsed = parseEnvelope(data.toString(), LIMITS.ENGINE_MAX_FRAME_BYTES);
      if (!parsed.ok) return;
      void this.handleFrame(ws, prevWs, parsed.envelope).catch((err: unknown) => {
        this.log.error('unhandled error processing relay frame', {
          type: parsed.envelope.type,
          error: err instanceof Error ? err.message : String(err),
        });
        if (parsed.envelope.type === 'rpc.req' && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify(
              makeEnvelope(
                'rpc.res',
                {
                  status: 500,
                  body: { ok: false, error: { code: 'INTERNAL', message: 'Internal bridge error' } },
                },
                {
                  reply_to: parsed.envelope.id,
                  device_id: parsed.envelope.device_id ?? 'unknown',
                },
              ),
            ),
          );
        }
      });
    });

    ws.on('error', (err) => {
      this.log.warn('relay ws error', { error: err.message });
    });

    ws.on('close', (code) => {
      const wasActive = this.ws === ws;
      const wasPending = this.pendingWs === ws;
      if (wasPending) this.pendingWs = null;
      if (wasActive) {
        this.ws = null;
        this.connected = false;
      }
      if (!this.closing && !this.ws && !this.pendingWs && (wasActive || wasPending)) {
        this.log.warn('relay ws closed; scheduling reconnect', { code, delayMs: this.reconnectDelayMs });
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(delayOverrideMs?: number): void {
    if (this.closing || this.reconnectTimer) return;
    const delay = delayOverrideMs ?? this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(15_000, Math.round(this.reconnectDelayMs * 1.8));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private sendFrame(env: Envelope): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(env));
    return true;
  }

  private emitSseEvent(seq: number | undefined, payload: SseEventPayload): void {
    this.sendFrame(makeEnvelope('sse.event', payload as unknown as Record<string, unknown>, seq !== undefined ? { seq } : {}));
  }

  private async handleFrame(ws: WebSocket, prevWs: WebSocket | null, env: Envelope): Promise<void> {
    switch (env.type) {
      case 'engine.welcome': {
        if (this.pendingWs === ws) this.pendingWs = null;
        this.ws = ws;
        this.connected = true;
        if (prevWs && prevWs !== ws && prevWs.readyState === WebSocket.OPEN) {
          prevWs.close(1000, 'rotated');
        }
        if (this.readyResolve) {
          this.readyResolve();
          this.readyResolve = null;
        }
        return;
      }
      case 'ping':
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(makeEnvelope('pong', { server_ts: Date.now() / 1000 }, { reply_to: env.id })));
        }
        return;
      case 'relay.rotate':
        this.log.info('relay requested rotation; opening seamless replacement leg');
        this.connect(true);
        return;
      case 'relay.restarting': {
        const retryMs = typeof env.payload.retry_ms === 'number' ? env.payload.retry_ms : 3000;
        this.log.info('relay restarting', { retryMs });
        this.scheduleReconnect(retryMs);
        return;
      }
      case 'pair.redeem': {
        const p = env.payload as {
          device_id?: string;
          device?: { platform?: string; name?: string; model?: string };
          issued_at?: number;
          expires_at?: number;
        };
        if (typeof p.device_id === 'string') {
          this.devices.recordPaired({
            device_id: p.device_id,
            name: String(p.device?.name || p.device?.model || p.device?.platform || 'Mobile Device'),
            platform: String(p.device?.platform || 'unknown'),
            ...(p.device?.model ? { model: String(p.device.model) } : {}),
            paired_at: Number(p.issued_at || Math.floor(Date.now() / 1000)),
            expires_at: Number(p.expires_at || Math.floor(Date.now() / 1000) + LIMITS.DEVICE_TOKEN_TTL_S),
          });
          this.log.info('persisted paired device', { device_id: p.device_id });
        }
        return;
      }
      case 'pair.burned':
        this.log.warn('pairing offer burned after failed attempts', env.payload);
        return;
      case 'sse.replay_req': {
        const since = typeof env.payload.since === 'number' ? env.payload.since : 0;
        const replay = await this.tailer.handleReplay(since);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify(
              makeEnvelope('sse.replay_res', replay as unknown as Record<string, unknown>, {
                reply_to: env.id,
                ...(env.device_id ? { device_id: env.device_id } : {}),
              }),
            ),
          );
        }
        return;
      }
      case 'rpc.req': {
        const deviceId = env.device_id ?? 'unknown';
        const reqPayload = env.payload as unknown as RpcReqPayload;
        let resPayload;
        try {
          resPayload = await this.dispatcher.dispatch(reqPayload, deviceId);
          if (resPayload.status >= 400) {
            const errObj = (resPayload.body as {
              error?: { code?: unknown; details?: { failures?: Array<{ field?: unknown; code?: unknown }> } };
            } | undefined)?.error;
            const errCode = typeof errObj?.code === 'string' ? errObj.code : undefined;
            const rawFailures = Array.isArray(errObj?.details?.failures) ? errObj.details.failures : [];
            const failureCodes = rawFailures
              .slice(0, 8)
              .map((f) => {
                const field = typeof f?.field === 'string' ? f.field : '';
                const code = typeof f?.code === 'string' ? f.code : '';
                return field && code ? `${field}:${code}` : code || field;
              })
              .filter(Boolean);
            this.log.warn('rpc returned error response', {
              method: reqPayload?.method,
              path: typeof reqPayload?.path === 'string' ? reqPayload.path.split('?')[0] : undefined,
              status: resPayload.status,
              ...(errCode ? { code: errCode } : {}),
              ...(failureCodes.length > 0 ? { failure_codes: failureCodes } : {}),
            });
          }
        } catch (err) {
          this.log.error('rpc dispatch threw unexpectedly', {
            path: reqPayload?.path,
            error: err instanceof Error ? err.message : String(err),
          });
          resPayload = {
            status: 500,
            body: { ok: false, error: { code: 'INTERNAL', message: 'Internal bridge error' } },
          };
        }
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify(
              makeEnvelope('rpc.res', resPayload as unknown as Record<string, unknown>, {
                reply_to: env.id,
                device_id: deviceId,
              }),
            ),
          );
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * Generate a fresh 6-digit pairing offer (120s TTL), push it to Relay, and return the `sfpair://` URI.
   */
  async createPairOffer(name?: string, ttlS: number = LIMITS.PAIR_TTL_S): Promise<CreatedPairOffer> {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const salt = randomBytes(16).toString('hex');
    const code_hash = createHash('sha256').update(code + salt, 'utf8').digest('hex');
    const expires_at = Math.floor(Date.now() / 1000) + Math.min(ttlS, LIMITS.PAIR_MAX_TTL_S);

    const payload = { code_hash, salt, expires_at, ...(name ? { name } : {}) };
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      this.sendFrame(makeEnvelope('pair.offer', payload));
    } else {
      const resp = await fetch(`${this.opts.relayHttpOrigin}/pair/offer`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.opts.engineToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) throw new Error(`POST /pair/offer failed (${resp.status})`);
    }
    const uri = buildPairUri(this.opts.relayHttpOrigin, code);
    return { code, uri, expires_at, code_hash, salt };
  }

  /** Revoke a device persistently and push live `device.revoked` to Relay. */
  revokeDevice(deviceId: string): void {
    this.devices.revoke(deviceId);
    this.sendFrame(makeEnvelope('device.revoked', { device_ids: [deviceId] }));
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.tailer.stop();
    if (this.pendingWs) {
      this.pendingWs.terminate();
      this.pendingWs = null;
    }
    if (this.ws) {
      this.ws.close(1000, 'bridge closing');
      this.ws = null;
    }
    this.connected = false;
    await this.opts.studio.close();
    if (this.lock) this.lock.release();
  }
}
