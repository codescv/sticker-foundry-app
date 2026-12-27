import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { WS_CLOSE, makeEnvelope, parseEnvelope, type Envelope } from '@sticker-foundry/protocol';
import {
  DEFAULT_CORS_ORIGINS,
  DEFAULT_LIMITS,
  DeviceAuth,
  GcsMedia,
  createRelay,
  silentLogger,
  type GcsBucketLike,
  type Relay,
  type RelayConfig,
} from './index';

const ENGINE_TOKEN = 'test-engine-token-at-least-16-chars';
const HMAC_KEY = 'test-device-hmac-key-at-least-32-bytes-long!!';

function makeConfig(overrides: Partial<RelayConfig> = {}, limitOverrides: Partial<RelayConfig['limits']> = {}): RelayConfig {
  return {
    engineToken: ENGINE_TOKEN,
    deviceHmacKey: HMAC_KEY,
    corsOrigins: [...DEFAULT_CORS_ORIGINS],
    trustProxy: true,
    cloudRun: false,
    localMode: Boolean(overrides.localMediaDir),
    limits: { ...DEFAULT_LIMITS, heartbeatMs: 0, rotateAfterMs: 0, ...limitOverrides },
    ...overrides,
  };
}

function nextMessage(ws: WebSocket, predicate?: (env: Envelope) => boolean, timeoutMs = 4000): Promise<Envelope> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      cleanup();
      reject(new Error('timeout waiting for ws message'));
    }, timeoutMs);
    const onMsg = (data: WebSocket.RawData) => {
      const parsed = parseEnvelope(data.toString());
      if (!parsed.ok) return;
      if (!predicate || predicate(parsed.envelope)) {
        cleanup();
        resolve(parsed.envelope);
      }
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`ws closed early (${code})`));
    };
    const cleanup = () => {
      clearTimeout(t);
      ws.off('message', onMsg);
      ws.off('close', onClose);
    };
    ws.on('message', onMsg);
    ws.on('close', onClose);
  });
}

function waitClose(ws: WebSocket, timeoutMs = 4000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting for ws close')), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(t);
      resolve({ code, reason: reason.toString() });
    });
  });
}

async function connectEngine(
  origin: string,
  opts: { bootId?: string | number; connSeq?: number; revoked?: string[]; runnerAlive?: boolean } = {},
): Promise<WebSocket> {
  const wsUrl = origin.replace(/^http/, 'ws') + '/engine';
  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${ENGINE_TOKEN}` } });
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  const welcomeP = nextMessage(ws, (e) => e.type === 'engine.welcome');
  ws.send(
    JSON.stringify(
      makeEnvelope('engine.hello', {
        boot_id: opts.bootId ?? 'boot_1',
        conn_seq: opts.connSeq ?? 1,
        mode: 'mock',
        runner_alive: opts.runnerAlive ?? true,
        revoked_device_ids: opts.revoked ?? [],
      }),
    ),
  );
  await welcomeP;
  return ws;
}

describe('@sticker-foundry/relay', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function startRelay(
    overrides: Partial<RelayConfig> = {},
    limitOverrides: Partial<RelayConfig['limits']> = {},
    deps?: { media?: RelayConfig['mediaBucket'] extends string ? never : any; nowSec?: () => number },
  ): Promise<{ relay: Relay; origin: string; mediaDir: string }> {
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-relay-media-'));
    cleanups.push(() => fs.rmSync(mediaDir, { recursive: true, force: true }));
    const relay = createRelay(makeConfig({ localMediaDir: mediaDir, ...overrides }, limitOverrides), {
      logger: silentLogger,
      ...deps,
    });
    await relay.listen(0, '127.0.0.1');
    cleanups.push(() => relay.close());
    return { relay, origin: relay.origin(), mediaDir };
  }

  it('enforces DeviceAuth sfdt1 verification, expiry, canonical encoding, and fail-closed revocationsSynced', () => {
    let now = 1_766_800_000;
    const auth = new DeviceAuth(HMAC_KEY, 3600, () => now);
    const { token, claims } = auth.issue();

    // Fail-closed before sync
    expect(auth.verify(token)).toEqual({ ok: false, reason: 'revocations_unsynced' });

    // Sync opens gate
    auth.markRevocationsSynced([]);
    expect(auth.verify(token)).toEqual({ ok: true, claims });

    // Tampered MAC rejected
    const badMac = token.slice(0, -4) + 'AAAA';
    expect(auth.verify(badMac)).toEqual({ ok: false, reason: 'bad_mac' });

    // Non-canonical body encoding rejected (trailing padding)
    const [p0, p1, p2] = token.split('.');
    expect(auth.verify(`${p0}.${p1}==.${p2}`)).toEqual({ ok: false, reason: 'malformed' });

    // Expired rejected
    now = claims.exp;
    expect(auth.verify(token)).toEqual({ ok: false, reason: 'expired' });

    // Revoked rejected
    now = claims.issued_at + 10;
    auth.revoke([claims.device_id]);
    expect(auth.verify(token)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('fails closed (503 / 4453) on /media/*, /ws, auth.refresh, and /pair prior to engine.hello revocationsSynced', async () => {
    const { relay, origin } = await startRelay();
    const { token } = relay.auth.issue();

    // /pair returns 503 when engine offline
    const pairOffline = await fetch(`${origin}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '123456', device: { platform: 'android' } }),
    });
    expect(pairOffline.status).toBe(503);

    // /media/sign-put and /media/sign-get return 503 until revocationsSynced
    const putPreSync = await fetch(`${origin}/media/sign-put`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'ref', mime: 'image/png', bytes: 128 }),
    });
    expect(putPreSync.status).toBe(503);

    const getPreSync = await fetch(`${origin}/media/sign-get`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ object: 'media/uploads/123e4567-e89b-12d3-a456-426614174000.png' }),
    });
    expect(getPreSync.status).toBe(503);

    // WS /ws closes 4453 before revocationsSynced
    const wsPre = new WebSocket(origin.replace(/^http/, 'ws') + '/ws');
    await new Promise<void>((r) => wsPre.once('open', () => r()));
    const closedP = waitClose(wsPre);
    wsPre.send(JSON.stringify(makeEnvelope('auth.hello', { device_token: token })));
    const closed = await closedP;
    expect(closed.code).toBe(WS_CLOSE.ENGINE_OFFLINE);

    // Query-string tokens are strictly rejected on /ws upgrade
    const wsQuery = new WebSocket(origin.replace(/^http/, 'ws') + `/ws?device_token=${encodeURIComponent(token)}`);
    const errStatus = await new Promise<number>((resolve) => {
      wsQuery.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    });
    expect(errStatus).toBe(400);

    // Connect engine -> revocationsSynced flips true -> client connects & refreshes
    const engineWs = await connectEngine(origin);
    cleanups.push(() => {
      engineWs.close();
    });

    const wsClient = new WebSocket(origin.replace(/^http/, 'ws') + '/ws');
    await new Promise<void>((r) => wsClient.once('open', () => r()));
    cleanups.push(() => {
      wsClient.close();
    });
    const okP = nextMessage(wsClient, (e) => e.type === 'auth.ok');
    wsClient.send(JSON.stringify(makeEnvelope('auth.hello', { device_token: token })));
    await okP;

    // Simulate unsynced state -> auth.refresh MUST fail closed
    relay.auth.resetRevocationSync();
    const errP = nextMessage(wsClient, (e) => e.type === 'error');
    wsClient.send(JSON.stringify(makeEnvelope('auth.refresh', {})));
    const errFrame = await errP;
    expect(errFrame.payload.code).toBe('ENGINE_OFFLINE');

    // Re-sync -> auth.refresh succeeds
    relay.auth.markRevocationsSynced([]);
    const refP = nextMessage(wsClient, (e) => e.type === 'auth.refreshed');
    wsClient.send(JSON.stringify(makeEnvelope('auth.refresh', {})));
    const refFrame = await refP;
    expect(typeof refFrame.payload.device_token).toBe('string');
  });

  it('enforces pairing 120s TTL, 5-attempt global burn, IP rate limit (rightmost XFF), and live pair.redeem', async () => {
    const { origin } = await startRelay({}, { pairIpLimit: 5, pairMaxAttemptsPerOffer: 5 });
    const engineWs = await connectEngine(origin);
    cleanups.push(() => {
      engineWs.close();
    });

    const salt = randomBytes(16).toString('hex');
    const code = '424242';
    const code_hash = createHash('sha256').update(code + salt, 'utf8').digest('hex');

    // Submit offer via HTTP Bearer ENGINE_TOKEN
    const offerRes = await fetch(`${origin}/pair/offer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ENGINE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code_hash, salt, expires_at: Math.floor(Date.now() / 1000) + 120, name: 'Pixel 9' }),
    });
    expect(offerRes.status).toBe(204);

    // 5 wrong attempts from different IPs globally burn the offer and emit pair.burned
    const burnedP = nextMessage(engineWs, (e) => e.type === 'pair.burned');
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${origin}/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `1.2.3.4, 10.0.0.${i + 1}` },
        body: JSON.stringify({ code: '000000', device: { platform: 'android' } }),
      });
      expect(r.status).toBe(403);
    }
    const burned = await burnedP;
    expect(burned.payload.attempts).toBe(5);

    // Now the real code fails because offer was burned
    const afterBurn = await fetch(`${origin}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.99' },
      body: JSON.stringify({ code, device: { platform: 'android' } }),
    });
    expect(afterBurn.status).toBe(403);

    // Per-IP rate limit (5/10m using rightmost XFF even if leftmost changes!)
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${origin}/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `9.9.9.${i}, 198.51.100.7` },
        body: JSON.stringify({ code: '111111', device: { platform: 'android' } }),
      });
      expect(r.status).toBe(403);
    }
    const limited = await fetch(`${origin}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '8.8.8.8, 198.51.100.7' },
      body: JSON.stringify({ code: '111111', device: { platform: 'android' } }),
    });
    expect(limited.status).toBe(429);

    // Fresh offer succeeds and emits pair.redeem to live engine
    const offer2 = await fetch(`${origin}/pair/offer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ENGINE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code_hash, salt, expires_at: Math.floor(Date.now() / 1000) + 120 }),
    });
    expect(offer2.status).toBe(204);

    const redeemP = nextMessage(engineWs, (e) => e.type === 'pair.redeem');
    const paired = await fetch(`${origin}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.88' },
      body: JSON.stringify({ code, device: { platform: 'android', model: 'Pixel' } }),
    });
    expect(paired.status).toBe(200);
    const pairedBody = (await paired.json()) as { device_id: string; device_token: string; expires_at: number };
    expect(pairedBody.device_token.startsWith('sfdt1.')).toBe(true);
    const redeemEnv = await redeemP;
    expect(redeemEnv.payload.device_id).toBe(pairedBody.device_id);
  });

  it('routes RPC, overwrites device_id, handles engine takeover + disconnect 503 cleanup, rotation, replay, and live revocation', async () => {
    const { relay, origin } = await startRelay({}, { rotateAfterMs: 120, rotateForceCloseMs: 400, engineDrainMs: 100 });
    const engine1 = await connectEngine(origin, { bootId: 'boot_1', connSeq: 1 });
    cleanups.push(() => {
      engine1.close();
    });

    const { token, claims } = relay.auth.issue();
    const client = new WebSocket(origin.replace(/^http/, 'ws') + '/ws');
    await new Promise<void>((r) => client.once('open', () => r()));
    cleanups.push(() => {
      client.close();
    });

    const authOkP = nextMessage(client, (e) => e.type === 'auth.ok');
    const replayReqP = nextMessage(engine1, (e) => e.type === 'sse.replay_req');
    client.send(JSON.stringify(makeEnvelope('auth.hello', { device_token: token, last_event_seq: 10 })));
    await authOkP;

    // Engine answers replay_req with missed event
    const replayReq = await replayReqP;
    expect(replayReq.payload.since).toBe(10);
    const replayedP = nextMessage(client, (e) => e.type === 'sse.event');
    engine1.send(
      JSON.stringify(
        makeEnvelope(
          'sse.replay_res',
          {
            events: [{ seq: 11, ts: Date.now() / 1000, payload: { event: 'job.succeeded', project_id: 'p1', data: { ok: true } } }],
          },
          { device_id: claims.device_id },
        ),
      ),
    );
    const replayed = await replayedP;
    expect(replayed.seq).toBe(11);

    // Rotation notice fires
    const rotateFrame = await nextMessage(client, (e) => e.type === 'relay.rotate');
    expect(rotateFrame.payload.grace_ms).toBe(DEFAULT_LIMITS.rotateGraceMs);

    // Takeover by newer conn_seq supersedes engine1
    const engine1Closed = waitClose(engine1);
    const engine2 = await connectEngine(origin, { bootId: 'boot_1', connSeq: 2 });
    cleanups.push(() => {
      engine2.close();
    });
    expect((await engine1Closed).code).toBe(WS_CLOSE.SUPERSEDED);

    // Older conn_seq is rejected
    const stale = new WebSocket(origin.replace(/^http/, 'ws') + '/engine', {
      headers: { Authorization: `Bearer ${ENGINE_TOKEN}` },
    });
    await new Promise<void>((r) => stale.once('open', () => r()));
    const staleClosed = waitClose(stale);
    stale.send(
      JSON.stringify(
        makeEnvelope('engine.hello', {
          boot_id: 'boot_1',
          conn_seq: 1,
          mode: 'mock',
          runner_alive: true,
          revoked_device_ids: [],
        }),
      ),
    );
    expect((await staleClosed).code).toBe(WS_CLOSE.SUPERSEDED);

    // Reconnect a fresh client leg to test RPC device_id overwrite + engine disconnect 503 cleanup
    const client2 = new WebSocket(origin.replace(/^http/, 'ws') + '/ws');
    await new Promise<void>((r) => client2.once('open', () => r()));
    cleanups.push(() => {
      client2.close();
    });
    const ok2 = nextMessage(client2, (e) => e.type === 'auth.ok');
    client2.send(JSON.stringify(makeEnvelope('auth.hello', { device_token: token })));
    await ok2;

    const reqSawP = nextMessage(engine2, (e) => e.type === 'rpc.req');
    client2.send(
      JSON.stringify(
        makeEnvelope('rpc.req', { method: 'GET', path: '/api/health' }, { id: 'req_spoof', device_id: 'dev_spoofed0000000000000000' }),
      ),
    );
    const reqSaw = await reqSawP;
    expect(reqSaw.device_id).toBe(claims.device_id);

    // Disconnect engine2 while req_spoof is still pending -> client2 receives immediate 503 ENGINE_OFFLINE
    const errResP = nextMessage(client2, (e) => e.type === 'rpc.res' && e.reply_to === 'req_spoof');
    engine2.close();
    const errRes = await errResP;
    expect(errRes.payload.status).toBe(503);

    // Live device.revoked closes connected client leg with 4410
    const engine3 = await connectEngine(origin, { bootId: 'boot_2', connSeq: 1 });
    cleanups.push(() => {
      engine3.close();
    });
    const clientRevokedClose = waitClose(client2);
    engine3.send(JSON.stringify(makeEnvelope('device.revoked', { device_ids: [claims.device_id] })));
    expect((await clientRevokedClose).code).toBe(WS_CLOSE.REVOKED);
  });

  it('supports LocalDiskMedia & mocked GcsMedia dedup, byte caps (413), traversal rejection, and exact CORS', async () => {
    const { relay, origin } = await startRelay({}, { clientMediaMaxBytes: 128 });
    const engineWs = await connectEngine(origin);
    cleanups.push(() => {
      engineWs.close();
    });
    const { token } = relay.auth.issue();

    // CORS allows https://localhost and rejects evil origin
    const corsOk = await fetch(`${origin}/engine/status`, { headers: { Origin: 'https://localhost' } });
    expect(corsOk.headers.get('access-control-allow-origin')).toBe('https://localhost');
    const corsBad = await fetch(`${origin}/pair`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(corsBad.status).toBe(403);

    // Client forbidden from requesting cas_blob or export_zip
    const clientCas = await fetch(`${origin}/media/sign-put`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        purpose: 'cas_blob',
        project_id: 'p1',
        sha256: 'a'.repeat(64),
        mime: 'image/png',
        bytes: 64,
      }),
    });
    expect(clientCas.status).toBe(403);

    // Client sign-put for ref + PUT within cap succeeds; oversized PUT fails 413
    const signPutRes = await fetch(`${origin}/media/sign-put`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'ref', mime: 'image/png', bytes: 64 }),
    });
    expect(signPutRes.status).toBe(200);
    const putData = (await signPutRes.json()) as { object: string; put_url: string; headers: Record<string, string> };
    expect(putData.object.startsWith('media/uploads/')).toBe(true);

    const tooBig = await fetch(putData.put_url, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.alloc(200, 1),
    });
    expect(tooBig.status).toBe(413);

    const okPut = await fetch(putData.put_url, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.alloc(32, 7),
    });
    expect(okPut.status).toBe(200);

    // Traversal against /local-media/ fails 400
    const trav = await fetch(`${origin}/local-media/media/uploads/%2e%2e/secret.png`);
    expect(trav.status).toBe(400);

    // Engine CAS dedup: first sign-put already_exists=false -> upload -> second sign-put already_exists=true
    const sha = 'c'.repeat(64);
    const firstCas = await fetch(`${origin}/media/sign-put`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ENGINE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'cas_blob', project_id: 'proj_1', sha256: sha, mime: 'image/png', bytes: 16 }),
    });
    const firstBody = (await firstCas.json()) as { already_exists: boolean; put_url: string; get_url: string };
    expect(firstBody.already_exists).toBe(false);
    await fetch(firstBody.put_url, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: Buffer.alloc(16, 3) });

    const secondCas = await fetch(`${origin}/media/sign-put`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ENGINE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'cas_blob', project_id: 'proj_1', sha256: sha, mime: 'image/png', bytes: 16 }),
    });
    const secondBody = (await secondCas.json()) as { already_exists: boolean; put_url?: string; get_url: string };
    expect(secondBody.already_exists).toBe(true);
    expect(secondBody.put_url).toBeUndefined();
    expect(secondBody.get_url).toContain('/local-media/');

    // Mocked GcsMedia V4 signing & exists dedup
    const stored = new Set<string>();
    const fakeBucket: GcsBucketLike = {
      file(name: string) {
        return {
          async exists() {
            return [stored.has(name)];
          },
          async getSignedUrl(cfg) {
            return [`https://storage.googleapis.com/test-bucket/${name}?action=${String(cfg.action)}`];
          },
          async save() {
            stored.add(name);
          },
        };
      },
    };
    const gcs = new GcsMedia('test-bucket', { putTtlS: 600, getTtlS: 900 }, fakeBucket);
    const putGcs = await gcs.signPut(`media/cas/p1/${sha}.png`, 'image/png', 1024);
    expect(putGcs.headers?.['x-goog-content-length-range']).toBe('0,1024');
    expect(await gcs.exists(`media/cas/p1/${sha}.png`)).toBe(false);
    await gcs.put(`media/cas/p1/${sha}.png`, Buffer.from('abc'), 'image/png');
    expect(await gcs.exists(`media/cas/p1/${sha}.png`)).toBe(true);
  });

  it('closes slow auth.hello timeout with GOING_AWAY (1001) instead of UNAUTHORIZED (4401)', async () => {
    const { origin } = await startRelay({}, { authHelloTimeoutMs: 80 });
    const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/ws');
    await new Promise<void>((r) => ws.once('open', () => r()));
    const closed = await waitClose(ws);
    expect(closed.code).toBe(WS_CLOSE.GOING_AWAY);
    expect(closed.reason).toBe('auth timeout');
  });
});
