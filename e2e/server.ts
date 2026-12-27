/**
 * Playwright E2E same-origin static + reverse proxy harness.
 *
 * Serves built production `apps/client/dist` on `127.0.0.1:<proxyPort>` while proxying
 * `/health`, `/healthz`, `/engine/status`, `/pair`, `/media/*`, `/local-media/*`,
 * and WebSocket `/ws` to a real local `@sticker-foundry/relay` backed by
 * `@sticker-foundry/bridge`'s `startMockBridge({ createFakeEmailCmd: true })`.
 *
 * Passing `PUBLIC_ORIGIN = http://127.0.0.1:<proxyPort>` to the relay guarantees
 * that every LocalDiskMedia signed URL resolves same-origin (`'self'`), allowing
 * Chromium to enforce the exact unmodified production Meta CSP in `dist/index.html`
 * with 0 `securitypolicyviolation` events.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelay } from '../apps/relay/src/app';
import { loadConfig } from '../apps/relay/src/config';
import { silentLogger } from '../apps/relay/src/log';
import { startMockBridge } from '../apps/bridge/src/index';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(REPO_ROOT, 'apps', 'client', 'dist');

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const PROXY_PREFIXES = ['/health', '/healthz', '/engine', '/pair', '/media', '/local-media', '/ws'];

function isProxiedPath(urlPath: string): boolean {
  return PROXY_PREFIXES.some(
    (p) => urlPath === p || urlPath.startsWith(`${p}/`) || urlPath.startsWith(`${p}?`),
  );
}

export interface E2eStack {
  baseUrl: string;
  relayUrl: string;
  pairCode: string;
  emailLogPath: string;
  stop: () => Promise<void>;
}

export async function startE2eStack(): Promise<E2eStack> {
  if (!existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(
      `Built client not found at ${DIST_DIR}/index.html. Run pnpm --filter @sticker-foundry/client build first.`,
    );
  }

  const workDir = mkdtempSync(path.join(tmpdir(), 'sf-e2e-'));
  const mediaDir = path.join(workDir, 'local-media');
  const engineToken = randomBytes(24).toString('hex');
  const deviceHmacKey = randomBytes(32).toString('hex');

  // 1. Bind the same-origin proxy first so we know its exact ephemeral port for PUBLIC_ORIGIN.
  let relayPort = 0;

  const proxyServer = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    const cleanPath = reqUrl.split('?')[0] || '/';

    if (isProxiedPath(cleanPath) && relayPort > 0) {
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: relayPort,
          path: reqUrl,
          method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${relayPort}` },
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res);
        },
      );
      proxyReq.on('error', () => {
        res.writeHead(502);
        res.end('Bad Gateway');
      });
      req.pipe(proxyReq);
      return;
    }

    const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
    const resolved = path.resolve(DIST_DIR, rel);
    const target =
      resolved.startsWith(DIST_DIR) && existsSync(resolved)
        ? resolved
        : path.join(DIST_DIR, 'index.html');
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(readFileSync(target));
  });

  proxyServer.on('upgrade', (req, clientSocket, head) => {
    if (relayPort <= 0) {
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(relayPort, '127.0.0.1', () => {
      const reqLine = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      const headerLines = Object.entries(req.headers)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v ?? ''}`)
        .join('\r\n');
      upstream.write(`${reqLine}${headerLines}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  await new Promise<void>((resolve) => {
    proxyServer.listen(0, '127.0.0.1', () => resolve());
  });

  const proxyAddr = proxyServer.address();
  const proxyPort = typeof proxyAddr === 'object' && proxyAddr ? proxyAddr.port : 0;
  const baseUrl = `http://127.0.0.1:${proxyPort}`;

  // 2. Start real local Relay with PUBLIC_ORIGIN = baseUrl so signed local media URLs stay same-origin.
  const relayConfig = loadConfig({
    ENGINE_TOKEN: engineToken,
    DEVICE_HMAC_KEY: deviceHmacKey,
    LOCAL_MEDIA_DIR: mediaDir,
    PUBLIC_ORIGIN: baseUrl,
    CORS_ORIGINS: baseUrl,
  });
  const relay = createRelay(relayConfig, { logger: silentLogger });
  const relayAddr = await relay.listen(0, '127.0.0.1');
  relayPort = relayAddr.port;
  const relayUrl = `http://127.0.0.1:${relayPort}`;

  // 3. Start real Mock Bridge connected to our local relay via the proxy URL (so signed media fetches work).
  const bridge = await startMockBridge({
    relayUrl,
    engineToken,
    createFakeEmailCmd: true,
    agentEmail: 'agent@example.com',
    runnerAlive: true,
    seedRepliedThread: true,
  });

  // 4. Wait for bridge /engine WS handshake + revocationsSynced.
  for (let i = 0; i < 50; i++) {
    const statusRes = await fetch(`${relayUrl}/engine/status`).catch(() => null);
    if (statusRes?.ok) {
      const json = (await statusRes.json()) as { online?: boolean; revocations_synced?: boolean };
      if (json.online && json.revocations_synced) break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  // 5. Create live 6-digit pairing offer via bridge daemon.
  const offer = await bridge.createPairOffer('E2E Mobile Client');

  return {
    baseUrl,
    relayUrl,
    pairCode: offer.code,
    emailLogPath: bridge.fakeEmailLogPath || '',
    stop: async () => {
      await bridge.close().catch(() => undefined);
      await relay.close().catch(() => undefined);
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
