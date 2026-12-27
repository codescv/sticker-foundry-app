/**
 * Playwright E2E same-origin static + reverse proxy harness.
 *
 * Serves built production `apps/client/dist` on `127.0.0.1:<port>` while proxying
 * `/health`, `/healthz`, `/engine/status`, `/pair`, `/media/*`, `/local-media/*`,
 * and WebSocket `/ws` to a real local `@sticker-foundry/relay` backed by
 * `@sticker-foundry/bridge`'s `startMockBridge()` + local fake `EMAIL_CMD` wrapper.
 *
 * Keeping everything same-origin allows Chromium to enforce the exact unmodified
 * production `<meta http-equiv="Content-Security-Policy">` in `dist/index.html`
 * with 0 `securitypolicyviolation` events.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  return PROXY_PREFIXES.some((p) => urlPath === p || urlPath.startsWith(`${p}/`) || urlPath.startsWith(`${p}?`));
}

function createFakeEmailWrapper(dir: string): { cmdPath: string; logPath: string } {
  const logPath = path.join(dir, 'sent-emails.jsonl');
  const cmdPath = path.join(dir, 'fake-send-mail.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const entry = { argv: args, ts: Date.now() };
for (const a of args) {
  if (a.startsWith('--body-file=')) {
    const p = a.slice('--body-file='.length);
    if (existsSync(p)) entry.body = readFileSync(p, 'utf8');
  }
}
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + '\\n');
`;
  writeFileSync(cmdPath, script, { mode: 0o700 });
  chmodSync(cmdPath, 0o700);
  return { cmdPath, logPath };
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
    throw new Error(`Built client not found at ${DIST_DIR}/index.html. Run pnpm --filter @sticker-foundry/client build first.`);
  }

  const workDir = mkdtempSync(path.join(tmpdir(), 'sf-e2e-'));
  const mediaDir = path.join(workDir, 'local-media');
  const stateDir = path.join(workDir, 'bridge-state');
  const { cmdPath: emailCmd, logPath: emailLogPath } = createFakeEmailWrapper(workDir);

  const engineToken = randomBytes(24).toString('hex');
  const deviceHmacKey = randomBytes(32).toString('hex');

  // Dynamic imports resolved after backend packages are present in the monorepo.
  const relayMod = (await import('../apps/relay/src/app.js')) as Record<string, unknown>;
  const bridgeMod = (await import('../apps/bridge/src/index.js')) as Record<string, unknown>;

  let relayPort = 0;
  let stopRelay: () => Promise<void> = async () => {};

  if (typeof relayMod.startRelayServer === 'function') {
    const started = await (
      relayMod.startRelayServer as (opts: Record<string, unknown>) => Promise<{
        port: number;
        close: () => Promise<void>;
      }>
    )({
      host: '127.0.0.1',
      port: 0,
      engineToken,
      deviceHmacKey,
      localMediaDir: mediaDir,
    });
    relayPort = started.port;
    stopRelay = started.close;
  } else if (typeof relayMod.createRelayServer === 'function') {
    const started = await (
      relayMod.createRelayServer as (opts: Record<string, unknown>) => Promise<{
        port: number;
        close: () => Promise<void>;
      }>
    )({
      host: '127.0.0.1',
      port: 0,
      engineToken,
      deviceHmacKey,
      localMediaDir: mediaDir,
    });
    relayPort = started.port;
    stopRelay = started.close;
  } else {
    throw new Error('Unsupported relay export shape in apps/relay/src/app');
  }

  const relayUrl = `http://127.0.0.1:${relayPort}`;

  let stopBridge: () => Promise<void> = async () => {};
  if (typeof bridgeMod.startMockBridge === 'function') {
    const bridge = await (
      bridgeMod.startMockBridge as (opts: Record<string, unknown>) => Promise<{
        close?: () => Promise<void>;
        stop?: () => Promise<void>;
      }>
    )({
      relayUrl,
      engineToken,
      stateDir,
      agentEmail: 'agent@example.com',
      emailCmd,
    });
    stopBridge = async () => {
      if (typeof bridge.close === 'function') await bridge.close();
      else if (typeof bridge.stop === 'function') await bridge.stop();
    };
  } else {
    throw new Error('startMockBridge not exported from @sticker-foundry/bridge');
  }

  // Wait for bridge /engine WS handshake + revocationsSynced
  for (let i = 0; i < 40; i++) {
    const statusRes = await fetch(`${relayUrl}/engine/status`).catch(() => null);
    if (statusRes?.ok) {
      const json = (await statusRes.json()) as { online?: boolean; revocations_synced?: boolean };
      if (json.online && json.revocations_synced) break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  // Push a fresh 6-digit pairing offer
  const pairCode = '483920';
  const salt = randomBytes(16).toString('hex');
  const codeHash = createHash('sha256').update(`${pairCode}${salt}`).digest('hex');
  const offerRes = await fetch(`${relayUrl}/pair/offer`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${engineToken}`,
    },
    body: JSON.stringify({
      code_hash: codeHash,
      salt,
      expires_at: Math.floor(Date.now() / 1000) + 120,
    }),
  });
  if (!offerRes.ok) {
    throw new Error(`Failed to register E2E pair offer (${offerRes.status})`);
  }

  // Same-origin HTTP + WS reverse proxy server serving apps/client/dist
  const proxyServer = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    const cleanPath = reqUrl.split('?')[0] || '/';

    if (isProxiedPath(cleanPath)) {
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

    // Static file serving from built apps/client/dist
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

  // Transparent TCP tunnel for same-origin WS /ws upgrade
  proxyServer.on('upgrade', (req, clientSocket, head) => {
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

  const addr = proxyServer.address();
  const proxyPort = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${proxyPort}`;

  return {
    baseUrl,
    relayUrl,
    pairCode,
    emailLogPath,
    stop: async () => {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await stopBridge().catch(() => undefined);
      await stopRelay().catch(() => undefined);
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
