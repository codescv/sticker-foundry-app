import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LiveStudioProcess {
  alive: boolean;
  pid?: number;
  studioDir?: string;
  pidStart?: string;
}

export class StudioDirMismatchError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = 'StudioDirMismatchError';
  }
}

function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function parseStartTime(statText: string): string | undefined {
  const closeParen = statText.lastIndexOf(')');
  if (closeParen < 0) return undefined;
  const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
  return fields[19];
}

/**
 * Extract ONLY the single `STICKER_FOUNDRY_HOME` variable from `/proc/<pid>/environ`.
 * Never logs, returns, or stores any other environment variable!
 */
function extractDataDirFromEnviron(environBuf: Buffer): string | null {
  let start = 0;
  const prefix = 'STICKER_FOUNDRY_HOME=';
  for (let i = 0; i <= environBuf.length; i++) {
    if (i === environBuf.length || environBuf[i] === 0) {
      if (i > start) {
        const entry = environBuf.subarray(start, i).toString('utf8');
        if (entry.startsWith(prefix)) {
          const val = entry.slice(prefix.length).trim();
          return val || null;
        }
      }
      start = i + 1;
    }
  }
  return null;
}

export interface ProcScanOptions {
  procRoot?: string;
  uid?: number;
  defaultDataDir?: string;
}

/**
 * Same-UID Linux `/proc` scan checking for a live Studio `main.mjs` runner targeting `targetDataDir`.
 * Returns `{ alive, pid?, studioDir?, pidStart? }`.
 */
export function scanLiveStudioProcess(
  targetDataDir: string,
  opts: ProcScanOptions = {},
): LiveStudioProcess {
  const procRoot = opts.procRoot ?? '/proc';
  const expectedUid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  const defaultDataDir = opts.defaultDataDir ?? path.join(os.homedir(), '.local', 'share', 'sticker_foundry');
  const canonicalTarget = canonicalPath(targetDataDir);

  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return { alive: false };
  }

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;

    const procDir = path.join(procRoot, name);
    try {
      if (expectedUid >= 0) {
        const st = fs.statSync(procDir);
        if (st.uid !== expectedUid) continue;
      }
      const cmdRaw = fs.readFileSync(path.join(procDir, 'cmdline'));
      if (cmdRaw.length === 0) continue;
      const argv = cmdRaw
        .toString('utf8')
        .split('\0')
        .filter(Boolean);
      const mainArg = argv.find((arg) => /(?:^|\/)studio\/main\.mjs$/.test(arg));
      if (!mainArg) continue;

      let procDataDir = defaultDataDir;
      try {
        const envBuf = fs.readFileSync(path.join(procDir, 'environ'));
        const extracted = extractDataDirFromEnviron(envBuf);
        if (extracted) procDataDir = extracted;
      } catch {
        // Unreadable environ -> fall back to default data dir
      }

      if (canonicalPath(procDataDir) !== canonicalTarget) continue;

      const studioDir = canonicalPath(path.dirname(mainArg));
      let pidStart: string | undefined;
      try {
        pidStart = parseStartTime(fs.readFileSync(path.join(procDir, 'stat'), 'utf8'));
      } catch {
        /* optional */
      }
      return { alive: true, pid, studioDir, pidStart };
    } catch {
      continue;
    }
  }

  return { alive: false };
}

/**
 * Resolve the authoritative canonical `studioDir` at startup:
 * - If a live Studio runner is detected, resolves its canonical `studioDir`.
 * - If `configuredDir` (`STUDIO_BACKEND_DIR`) is ALSO set, asserts exact canonical equality
 *   and fails closed (`StudioDirMismatchError`, exit code 2) on mismatch.
 * - If no live runner is running, requires `configuredDir`.
 */
export function resolveStudioDir(
  configuredDir: string | undefined,
  dataDir: string,
  scanFn: (dataDir: string) => LiveStudioProcess = (d) => scanLiveStudioProcess(d),
): { studioDir: string; liveProcess: LiveStudioProcess } {
  const live = scanFn(dataDir);
  const canonicalConfigured = configuredDir ? canonicalPath(configuredDir) : undefined;

  if (live.alive && live.studioDir) {
    const canonicalLive = canonicalPath(live.studioDir);
    if (canonicalConfigured && canonicalConfigured !== canonicalLive) {
      throw new StudioDirMismatchError(
        `STUDIO_BACKEND_DIR (${canonicalConfigured}) disagrees with live Studio runner (${canonicalLive}, pid=${live.pid})`,
      );
    }
    return { studioDir: canonicalLive, liveProcess: live };
  }

  if (!canonicalConfigured) {
    throw new StudioDirMismatchError(
      'No live Studio runner detected and STUDIO_BACKEND_DIR is not set; cannot resolve Studio backend directory',
    );
  }
  if (!fs.existsSync(path.join(canonicalConfigured, 'main.mjs'))) {
    throw new StudioDirMismatchError(`STUDIO_BACKEND_DIR does not contain main.mjs: ${canonicalConfigured}`);
  }
  return { studioDir: canonicalConfigured, liveProcess: live };
}
