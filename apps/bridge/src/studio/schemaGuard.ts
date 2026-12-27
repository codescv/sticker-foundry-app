import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scanLiveStudioProcess, type LiveStudioProcess } from './procGuard';

export const SKEW_EXIT_CODE = 75; // EX_TEMPFAIL

export class SchemaMismatchError extends Error {
  readonly exitCode = 3;
  constructor(
    message: string,
    readonly currentVersion: number | null,
    readonly expectedVersion: number,
  ) {
    super(message);
    this.name = 'SchemaMismatchError';
  }
}

/** Compute expected schema version as max(Number(f.slice(0, 3))) across migrations/^\d{3}_.+\.sql$. */
export function computeExpectedSchemaVersion(studioDir: string): number {
  const migrationsDir = path.join(studioDir, 'server', 'migrations');
  if (!fs.existsSync(migrationsDir)) {
    throw new SchemaMismatchError(`Studio migrations directory missing: ${migrationsDir}`, null, 0);
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f))
    .sort();
  if (files.length === 0) {
    throw new SchemaMismatchError(`No SQL migrations found in ${migrationsDir}`, null, 0);
  }
  let maxVer = 0;
  for (const f of files) {
    const v = Number(f.slice(0, 3));
    if (v > maxVer) maxVer = v;
  }
  return maxVer;
}

/** Read `PRAGMA user_version` strictly via a separate read-only DatabaseSync handle. */
export function readDbUserVersionReadOnly(dbPath: string): number {
  if (!fs.existsSync(dbPath)) {
    throw new SchemaMismatchError(`foundry.db not found at ${dbPath}; start desktop Studio first`, null, 0);
  }
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = ro.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    return Number(row?.user_version ?? 0);
  } finally {
    ro.close();
  }
}

/**
 * Fail-closed pre-flight check run BEFORE calling Studio's `openDatabase(dataDir)`.
 * Guarantees passive bridge NEVER migrates `foundry.db` and NEVER runs `VACUUM INTO` backups.
 */
export function verifySchemaVersion(dataDir: string, studioDir: string): { schemaVersion: number; mainMjsMtimeMs: number } {
  const expected = computeExpectedSchemaVersion(studioDir);
  const dbPath = path.join(dataDir, 'foundry.db');
  if (!fs.existsSync(dbPath)) {
    throw new SchemaMismatchError(`foundry.db does not exist at ${dbPath}`, null, expected);
  }
  const current = readDbUserVersionReadOnly(dbPath);
  if (current !== expected) {
    throw new SchemaMismatchError(
      `foundry.db PRAGMA user_version (${current}) !== Studio expected (${expected}); refusing to migrate in passive mode`,
      current,
      expected,
    );
  }
  const mainMjsPath = path.join(studioDir, 'main.mjs');
  const mainMjsMtimeMs = fs.existsSync(mainMjsPath) ? fs.statSync(mainMjsPath).mtimeMs : 0;
  return { schemaVersion: current, mainMjsMtimeMs };
}

export interface RuntimeSkewCheckInput {
  dataDir: string;
  studioDir: string;
  initialSchemaVersion: number;
  initialMainMjsMtimeMs: number;
  procScanFn?: (dataDir: string) => LiveStudioProcess;
}

export interface RuntimeSkewResult {
  skewed: boolean;
  reason?: string;
}

/**
 * 5s runtime skew watchdog check: detects DB schema drift, `main.mjs` mtime updates,
 * or a live runner switching to a different canonical `studioDir`.
 */
export function checkRuntimeSkew(input: RuntimeSkewCheckInput): RuntimeSkewResult {
  const dbPath = path.join(input.dataDir, 'foundry.db');
  try {
    const currentVer = readDbUserVersionReadOnly(dbPath);
    if (currentVer !== input.initialSchemaVersion) {
      return {
        skewed: true,
        reason: `schema_version_changed:${input.initialSchemaVersion}->${currentVer}`,
      };
    }
  } catch (err) {
    return {
      skewed: true,
      reason: `db_unreadable:${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const mainMjsPath = path.join(input.studioDir, 'main.mjs');
  try {
    const st = fs.statSync(mainMjsPath);
    if (st.mtimeMs !== input.initialMainMjsMtimeMs) {
      return {
        skewed: true,
        reason: `main_mjs_mtime_changed:${input.initialMainMjsMtimeMs}->${st.mtimeMs}`,
      };
    }
  } catch {
    return { skewed: true, reason: 'main_mjs_missing' };
  }

  const scan = input.procScanFn ?? ((d) => scanLiveStudioProcess(d));
  const live = scan(input.dataDir);
  if (live.alive && live.studioDir) {
    let curReal: string;
    let liveReal: string;
    try {
      curReal = fs.realpathSync(input.studioDir);
    } catch {
      curReal = path.resolve(input.studioDir);
    }
    try {
      liveReal = fs.realpathSync(live.studioDir);
    } catch {
      liveReal = path.resolve(live.studioDir);
    }
    if (curReal !== liveReal) {
      return { skewed: true, reason: `runner_studio_dir_changed:${curReal}->${liveReal}` };
    }
  }

  return { skewed: false };
}
