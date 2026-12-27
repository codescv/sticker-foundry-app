import fs from 'node:fs';
import path from 'node:path';

export interface LockInfo {
  pid: number;
  pid_start: string | null;
  started_at: number;
}

export function readProcStartTime(pid: number, procRoot = '/proc'): string | null {
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    // Field 22 (1-indexed) after closing ')' of comm is starttime (index 19 after ') ').
    const closeParen = stat.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function isPidAliveWithStart(pid: number, expectedStart: string | null, procRoot = '/proc'): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
  }
  if (expectedStart) {
    const actual = readProcStartTime(pid, procRoot);
    if (actual === null) return false;
    return actual === expectedStart;
  }
  return true;
}

/**
 * Single-instance bridge lock stored strictly in BRIDGE_STATE_DIR/bridge.lock
 * (NEVER inside Studio's dataDir). Uses atomic O_CREAT|O_EXCL with stale-PID recovery.
 */
export class BridgeStateLock {
  readonly lockPath: string;
  private held = false;

  constructor(
    readonly stateDir: string,
    private readonly procRoot = '/proc',
  ) {
    this.lockPath = path.join(stateDir, 'bridge.lock');
  }

  acquire(): LockInfo {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const info: LockInfo = {
      pid: process.pid,
      pid_start: readProcStartTime(process.pid, this.procRoot),
      started_at: Date.now(),
    };
    const payload = JSON.stringify(info) + '\n';

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(this.lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        try {
          fs.writeFileSync(fd, payload, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        this.held = true;
        return info;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
        // Check whether existing holder is stale
        let existing: Partial<LockInfo> | null = null;
        try {
          existing = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) as Partial<LockInfo>;
        } catch {
          existing = null;
        }
        if (existing?.pid && isPidAliveWithStart(existing.pid, existing.pid_start ?? null, this.procRoot)) {
          throw new Error(`Another bridge daemon is already running (pid=${existing.pid}, lock=${this.lockPath})`);
        }
        try {
          fs.unlinkSync(this.lockPath);
        } catch {
          /* race */
        }
      }
    }
    throw new Error(`Failed to acquire bridge lock at ${this.lockPath}`);
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) as Partial<LockInfo>;
      if (raw.pid === process.pid) {
        fs.unlinkSync(this.lockPath);
      }
    } catch {
      /* already removed */
    }
  }
}

export interface PairedDeviceRecord {
  device_id: string;
  name: string;
  platform: string;
  model?: string;
  paired_at: number;
  expires_at: number;
  revoked_at?: number | null;
}

interface DevicesFile {
  devices: PairedDeviceRecord[];
}

/**
 * Persistent paired/revoked device registry stored in `<BRIDGE_STATE_DIR>/devices.json`
 * (mode 0600, atomic rename).
 */
export class DeviceStore {
  readonly filePath: string;
  private devices = new Map<string, PairedDeviceRecord>();

  constructor(readonly stateDir: string) {
    this.filePath = path.join(stateDir, 'devices.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<DevicesFile>;
      if (Array.isArray(parsed.devices)) {
        for (const d of parsed.devices) {
          if (d && typeof d.device_id === 'string') {
            this.devices.set(d.device_id, d);
          }
        }
      }
    } catch {
      /* ignore corrupt file */
    }
  }

  private save(): void {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const body = JSON.stringify({ devices: [...this.devices.values()] }, null, 2) + '\n';
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      /* ignore */
    }
  }

  reload(): void {
    this.devices.clear();
    this.load();
  }

  recordPaired(record: Omit<PairedDeviceRecord, 'revoked_at'>): PairedDeviceRecord {
    const existing = this.devices.get(record.device_id);
    const saved: PairedDeviceRecord = {
      ...record,
      revoked_at: existing?.revoked_at ?? null,
    };
    this.devices.set(saved.device_id, saved);
    this.save();
    return saved;
  }

  revoke(deviceId: string): boolean {
    const existing = this.devices.get(deviceId);
    const now = Math.floor(Date.now() / 1000);
    if (existing) {
      if (existing.revoked_at) return true;
      existing.revoked_at = now;
      this.save();
      return true;
    }
    this.devices.set(deviceId, {
      device_id: deviceId,
      name: 'revoked',
      platform: 'unknown',
      paired_at: now,
      expires_at: now,
      revoked_at: now,
    });
    this.save();
    return true;
  }

  list(): PairedDeviceRecord[] {
    return [...this.devices.values()].sort((a, b) => b.paired_at - a.paired_at);
  }

  getRevokedIds(): string[] {
    const out: string[] = [];
    for (const d of this.devices.values()) {
      if (d.revoked_at) out.push(d.device_id);
    }
    return out;
  }
}
