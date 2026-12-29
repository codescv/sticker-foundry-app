#!/usr/bin/env node
// Vendor-neutral vocabulary & leak guard:
// Fails if tracked source files OR compiled outputs contain internal-infrastructure terms,
// concrete Cloud Run URLs, corporate emails/domains, or host-private paths.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// Assembled from string fragments so this guard file never self-matches.
const TERMS = [
  ['cloud', 'top'],
  ['goo', 'gle3'],
  ['bla', 'ze'],
  ['dog', 'foody'],
  ['beyond', 'corp'],
  ['jet', 'ski'],
  ['lo', 'as'],
  ['gc', 'ert'],
  ['bo', 'rg', 'cfg'],
  ['pi', 'per'],
  ['crit', 'ique'],
  ['mo', 'ma'],
  ['bu', 'ganizer'],
  ['go', '/'],
].map((p) => p.join(''));

const vocabRe = new RegExp(`\\b(${TERMS.map(esc).join('|')})`, 'i');

const leakParts = [
  // Any concrete Cloud Run hostname (shell templates like ${REGION}.run.app do not match).
  `[a-z0-9][a-z0-9-]*\\.(?:a\\.)?${['run', 'app'].join('\\.')}\\b`,
  // Relay deployment hostnames (secret name `*-relay-engine-token` is allowed).
  `(?:${['sticker', 'foundry'].join('-')}|${['ke', 'soku'].join('')})-relay-(?!engine-token\\b)[a-z0-9-]+(?:\\.[a-z0-9-]+)+`,
  // Corporate emails and domains.
  `[a-z0-9._%+-]+@${['goo', 'gle'].join('')}\\.com\\b`,
  `${['goo', 'glers'].join('')}\\.com`,
  `corp\\.${['goo', 'gle'].join('')}\\.com`,
  // Host-private filesystem prefixes.
  `/${['goo', 'gle'].join('')}/`,
  `\\.${['gem', 'ini'].join('')}/`,
];

// Optional untracked, gitignored operator-local leak list (never committed).
const localLeaksPath = join(root, '.check-terms.local.json');
if (existsSync(localLeaksPath)) {
  try {
    const parsed = JSON.parse(readFileSync(localLeaksPath, 'utf8'));
    if (Array.isArray(parsed?.extraLeaks)) {
      for (const item of parsed.extraLeaks) {
        if (typeof item === 'string' && item.trim().length >= 4) {
          leakParts.push(esc(item.trim()));
        }
      }
    }
  } catch (err) {
    console.error(`Failed to parse .check-terms.local.json: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const leakRe = new RegExp(leakParts.join('|'), 'i');

let files;
try {
  files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
} catch {
  console.error('git not available');
  process.exit(1);
}

const BINARY = /\.(png|jpg|jpeg|webp|gif|ico|jar|jks|keystore|apk|aab|ipa|ttf|otf|woff2?|gz|br|zip|mp4|webm)$/i;
const hits = [];
const leaks = [];

function scanText(label, text, checkVocab) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (checkVocab && vocabRe.test(line)) {
      hits.push(`${label}:${i + 1}: ${line.trim().slice(0, 120)}`);
    }
    const m = leakRe.exec(line);
    if (m) {
      const start = Math.max(0, m.index - 40);
      const end = m.index + m[0].length + 40;
      leaks.push(`${label}:${i + 1}: ...${line.slice(start, end).trim()}...`);
    }
  }
}

for (const f of files) {
  if (BINARY.test(f) || f.endsWith('pnpm-lock.yaml')) continue;
  let text;
  try {
    text = readFileSync(join(root, f), 'utf8');
  } catch {
    continue;
  }
  scanText(f, text, true);
}

// Compiled outputs are gitignored; scan them explicitly when present.
const BUILD_DIRS = [
  'apps/client/dist',
  'apps/relay/dist',
  'apps/bridge/dist',
  'apps/client/android/app/src/main/assets/public',
  'apps/ios/WebBundle',
];

let built = 0;
function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walk(p);
    } else if (st.isFile() && !BINARY.test(name) && st.size < 20 * 1024 * 1024) {
      built += 1;
      try {
        scanText(relative(root, p), readFileSync(p, 'utf8'), true);
      } catch {
        /* ignore unreadable */
      }
    }
  }
}

for (const d of BUILD_DIRS) {
  const full = join(root, d);
  if (existsSync(full)) walk(full);
}

if (hits.length) console.error(`✗ ${hits.length} forbidden term(s):\n` + hits.join('\n'));
if (leaks.length) console.error(`✗ ${leaks.length} host/email/URL leak(s):\n` + leaks.join('\n'));
if (hits.length || leaks.length) process.exit(1);
console.log(`✓ vocabulary clean, zero leaks (${files.length} tracked files, ${built} built files)`);
