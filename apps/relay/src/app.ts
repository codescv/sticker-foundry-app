import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Hono, type Context } from 'hono';
import { createAdaptorServer } from '@hono/node-server';
import {
  MediaSignGetReqSchema,
  PairHttpReqSchema,
  PairOfferPayloadSchema,
} from '@sticker-foundry/protocol';
import type { RelayConfig } from './config';
import { DeviceAuth } from './auth/device';
import { authenticateHttpBearer } from './auth/httpAuth';
import { Pairing } from './pair';
import { Bridge } from './bridge';
import { GcsMedia, LocalDiskMedia, MediaError, MediaService, localMediaHandler, type MediaBackend } from './media';
import { SlidingWindowLimiter, clientIp } from './ratelimit';
import { securityHeaders } from './security';
import { consoleLogger, type Logger } from './log';

export interface RelayDeps {
  media?: MediaBackend;
  logger?: Logger;
  nowSec?: () => number;
}

export interface Relay {
  server: Server;
  bridge: Bridge;
  auth: DeviceAuth;
  pairing: Pairing;
  app: Hono<NodeEnv>;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  origin(): string;
  shutdown(): Promise<void>;
  close(): Promise<void>;
}

type NodeEnv = { Bindings: { incoming: import('node:http').IncomingMessage } };

const MAX_SMALL_JSON_BODY = 4 * 1024;

async function readSmallJson(c: Context): Promise<unknown> {
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_SMALL_JSON_BODY) throw new Error('body too large');
  const text = await c.req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_SMALL_JSON_BODY) throw new Error('body too large');
  return JSON.parse(text);
}

export function createRelay(config: RelayConfig, deps: RelayDeps = {}): Relay {
  const log = deps.logger ?? consoleLogger;
  const L = config.limits;
  const auth = new DeviceAuth(config.deviceHmacKey, L.deviceTokenTtlS, deps.nowSec);
  const pairing = new Pairing(
    L.pairMaxAttemptsPerOffer,
    L.pairMaxTtlS,
    deps.nowSec ? () => deps.nowSec!() : () => Date.now() / 1000,
  );

  let boundOrigin = '';
  const origin = () => config.publicOrigin ?? boundOrigin;

  let backend: MediaBackend | null = deps.media ?? null;
  const ttl = { putTtlS: L.mediaPutTtlS, getTtlS: L.mediaGetTtlS };
  let local: LocalDiskMedia | null = backend instanceof LocalDiskMedia ? backend : null;
  if (!backend && config.localMediaDir) {
    local = new LocalDiskMedia(config.localMediaDir, config.deviceHmacKey, origin, ttl);
    backend = local;
  } else if (!backend && config.mediaBucket) {
    backend = new GcsMedia(config.mediaBucket, ttl);
  }
  const media = backend
    ? new MediaService(backend, {
        clientMediaMaxBytes: L.clientMediaMaxBytes,
        casBlobMaxBytes: L.casBlobMaxBytes,
        exportZipMaxBytes: L.exportZipMaxBytes,
      })
    : null;

  const mediaPutLimiter = new SlidingWindowLimiter(L.mediaSignPutPerMinPerDevice, 60_000);
  const mediaGetLimiter = new SlidingWindowLimiter(L.mediaSignGetPerMinPerDevice, 60_000);
  const pairLimiter = new SlidingWindowLimiter(L.pairIpLimit, L.pairIpWindowMs);

  const bridge = new Bridge({
    config,
    auth,
    pairing,
    media,
    logger: log,
    mediaPutLimiter,
    mediaGetLimiter,
  });

  const secHeaders = securityHeaders(config);
  const app = new Hono<NodeEnv>();
  const ipOf = (c: Context<NodeEnv>) =>
    clientIp(c.req.header('x-forwarded-for'), c.env?.incoming?.socket?.remoteAddress, config.trustProxy);

  app.use('*', async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(secHeaders)) c.res.headers.set(k, v);
  });

  app.onError((err, c) => {
    log.error('http handler failed', { path: new URL(c.req.url).pathname, error: err.message });
    return c.json({ error: 'INTERNAL' }, 500);
  });

  // Strict exact-origin CORS for native WebViews & configured origins (never `*`).
  const corsPaths = new Set(['/health', '/healthz', '/engine/status', '/pair', '/media/sign-put', '/media/sign-get']);
  app.use('*', async (c, next) => {
    const reqOrigin = c.req.header('origin');
    const p = new URL(c.req.url).pathname;
    const isCorsPath = corsPaths.has(p) || (Boolean(local) && p.startsWith('/local-media/'));
    const allowed = Boolean(reqOrigin && isCorsPath && config.corsOrigins.includes(reqOrigin));

    if (c.req.method === 'OPTIONS' && isCorsPath) {
      if (!allowed) return c.body(null, 403);
      return c.body(null, 204, {
        'Access-Control-Allow-Origin': reqOrigin!,
        'Access-Control-Allow-Methods': p.startsWith('/local-media/') ? 'GET, HEAD, PUT, OPTIONS' : 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-goog-content-length-range',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      });
    }
    await next();
    if (allowed) {
      c.res.headers.set('Access-Control-Allow-Origin', reqOrigin!);
      c.res.headers.append('Vary', 'Origin');
    }
  });

  app.get('/healthz', (c) => c.text('ok', 200, { 'Cache-Control': 'no-store' }));
  app.get('/health', (c) => c.text('ok', 200, { 'Cache-Control': 'no-store' }));
  app.get('/engine/status', (c) => c.json(bridge.engineStatus(), 200, { 'Cache-Control': 'no-store' }));

  app.post('/pair/offer', async (c) => {
    c.header('Cache-Control', 'no-store');
    const authRes = authenticateHttpBearer(c.req.header('authorization'), auth, config.engineToken, { allowDevice: false });
    if (!authRes.ok) return c.json({ error: authRes.code }, authRes.status);

    let raw: unknown;
    try {
      raw = await readSmallJson(c);
    } catch {
      return c.json({ error: 'BAD_REQUEST' }, 400);
    }
    const parsed = PairOfferPayloadSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: 'BAD_REQUEST' }, 400);
    pairing.setOffer(parsed.data);
    log.info('pair offer accepted via http');
    return c.body(null, 204);
  });

  app.post('/pair', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!pairLimiter.hit(ipOf(c))) return c.json({ error: 'RATE_LIMITED' }, 429);

    // Fail closed unless primary host bridge is online & revocations are synced.
    if (!bridge.engineOnline || !auth.revocationsSynced) {
      return c.json({ error: 'ENGINE_OFFLINE' }, 503);
    }

    let raw: unknown;
    try {
      raw = await readSmallJson(c);
    } catch {
      return c.json({ error: 'BAD_REQUEST' }, 400);
    }
    const parsed = PairHttpReqSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: 'BAD_REQUEST' }, 400);
    const code = parsed.data.code.replace(/[\s-]/g, '');
    if (!/^\d{6}$/.test(code)) return c.json({ error: 'BAD_REQUEST' }, 400);

    const r = pairing.redeem(code);
    if (!r.ok) {
      if (r.reason === 'burned') {
        log.warn('pair offer burned after failed attempts', { attempts: r.attempts });
        bridge.sendControlToEngine('pair.burned', { code_hash: r.code_hash, attempts: r.attempts });
      }
      return c.json({ error: 'PAIR_FAILED' }, 403);
    }

    const { token, claims } = auth.issue();
    const pushed = bridge.sendControlToEngine('pair.redeem', {
      device_id: claims.device_id,
      device: {
        ...parsed.data.device,
        name: parsed.data.device.name || r.offer.name || parsed.data.device.model || parsed.data.device.platform,
      },
      issued_at: claims.issued_at,
      expires_at: claims.exp,
    });
    if (!pushed) {
      return c.json({ error: 'ENGINE_OFFLINE' }, 503);
    }

    log.info('device paired', { device_id: claims.device_id, platform: parsed.data.device.platform });
    return c.json({
      device_id: claims.device_id,
      device_token: token,
      expires_at: claims.exp,
    });
  });

  app.post('/media/sign-put', async (c) => {
    c.header('Cache-Control', 'no-store');
    const authRes = authenticateHttpBearer(c.req.header('authorization'), auth, config.engineToken);
    if (!authRes.ok) return c.json({ error: authRes.code }, authRes.status);
    if (!media) return c.json({ error: 'INTERNAL', message: 'media storage not configured' }, 500);

    if (authRes.role === 'device' && !mediaPutLimiter.hit(authRes.claims.device_id)) {
      return c.json({ error: 'RATE_LIMITED' }, 429);
    }
    let raw: unknown;
    try {
      raw = await readSmallJson(c);
    } catch {
      return c.json({ error: 'BAD_REQUEST' }, 400);
    }
    try {
      const signed = await media.signPut(authRes.role === 'engine' ? 'engine' : 'client', raw);
      return c.json(signed, 200);
    } catch (err) {
      if (err instanceof MediaError) {
        return c.json({ error: err.code, message: err.message }, err.status);
      }
      log.error('media sign-put failed', { error: err instanceof Error ? err.message : String(err) });
      return c.json({ error: 'INTERNAL' }, 500);
    }
  });

  app.post('/media/sign-get', async (c) => {
    c.header('Cache-Control', 'no-store');
    const authRes = authenticateHttpBearer(c.req.header('authorization'), auth, config.engineToken);
    if (!authRes.ok) return c.json({ error: authRes.code }, authRes.status);
    if (!media) return c.json({ error: 'INTERNAL', message: 'media storage not configured' }, 500);

    if (authRes.role === 'device' && !mediaGetLimiter.hit(authRes.claims.device_id)) {
      return c.json({ error: 'RATE_LIMITED' }, 429);
    }
    let raw: unknown;
    try {
      raw = await readSmallJson(c);
    } catch {
      return c.json({ error: 'BAD_REQUEST' }, 400);
    }
    const parsed = MediaSignGetReqSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: 'BAD_REQUEST' }, 400);
    try {
      const signed = await media.signGet(parsed.data.object);
      return c.json(signed, 200);
    } catch (err) {
      if (err instanceof MediaError) {
        return c.json({ error: err.code, message: err.message }, err.status);
      }
      log.error('media sign-get failed', { error: err instanceof Error ? err.message : String(err) });
      return c.json({ error: 'INTERNAL' }, 500);
    }
  });

  if (local) {
    app.on(['GET', 'HEAD', 'PUT'], '/local-media/*', localMediaHandler(local));
  }

  app.all('/pair', (c) => c.json({ error: 'METHOD_NOT_ALLOWED' }, 405));
  app.all('*', (c) => c.json({ error: 'NOT_FOUND' }, 404));

  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    if (!bridge.handleUpgrade(req, socket, head)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 30_000;

  let closing: Promise<void> | null = null;
  const closeServer = () =>
    (closing ??= new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }));

  return {
    server,
    bridge,
    auth,
    pairing,
    app,
    origin,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address() as AddressInfo;
          const h = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
          boundOrigin = `http://${h}:${addr.port}`;
          resolve(addr);
        });
      });
    },
    async shutdown() {
      await bridge.shutdown();
      await closeServer();
    },
    async close() {
      bridge.close();
      await closeServer();
    },
  };
}
