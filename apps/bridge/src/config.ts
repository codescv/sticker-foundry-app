import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BridgeMode } from '@sticker-foundry/protocol';

export const BRIDGE_VERSION = '0.1.2';

export class BridgeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeConfigError';
  }
}

export interface BridgeFileConfig {
  relay_url?: string;
  engine_token?: string;
  studio_backend_dir?: string;
  studio_data_dir?: string;
  bridge_state_dir?: string;
  agent_email?: string;
  email_cmd?: string;
  allow_custom_recipient?: boolean;
  paid_hourly_cap?: number;
}

export interface BridgeConfig {
  mode: BridgeMode;
  relayWsUrl: string;
  relayHttpOrigin: string;
  engineToken: string;
  studioBackendDir?: string;
  studioDataDir: string;
  bridgeStateDir: string;
  agentEmail?: string;
  emailCmd?: string;
  allowCustomRecipient: boolean;
  paidHourlyCap: number;
  bridgeVersion: string;
}

const DEFAULT_CONFIG_PATH = () => path.join(os.homedir(), '.config', 'sticker-foundry', 'bridge.json');
const DEFAULT_STATE_DIR = () => path.join(os.homedir(), '.local', 'state', 'sticker-foundry-bridge');
const DEFAULT_STUDIO_DATA_DIR = () => path.join(os.homedir(), '.local', 'share', 'sticker_foundry');

export function deriveRelayUrls(raw: string): { wsUrl: string; httpOrigin: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new BridgeConfigError(`Invalid RELAY_URL: ${raw}`);
  }
  if (u.protocol === 'ws:' || u.protocol === 'wss:') {
    const httpProto = u.protocol === 'wss:' ? 'https:' : 'http:';
    const wsPath = u.pathname === '/' || u.pathname === '' ? '/engine' : u.pathname;
    return {
      wsUrl: `${u.protocol}//${u.host}${wsPath}`,
      httpOrigin: `${httpProto}//${u.host}`,
    };
  }
  if (u.protocol === 'http:' || u.protocol === 'https:') {
    const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return {
      wsUrl: `${wsProto}//${u.host}/engine`,
      httpOrigin: u.origin,
    };
  }
  throw new BridgeConfigError(`RELAY_URL must use wss:, ws:, https:, or http: (got ${u.protocol})`);
}

export function loadFileConfig(configPath = DEFAULT_CONFIG_PATH()): BridgeFileConfig {
  if (!fs.existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as BridgeFileConfig;
    }
  } catch (err) {
    throw new BridgeConfigError(`Failed to parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {};
}

export function saveFileConfig(cfg: BridgeFileConfig, configPath = DEFAULT_CONFIG_PATH()): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, configPath);
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    /* ignore non-posix */
  }
}

export function resolveBridgeMode(raw: string | undefined, opts: { allowMock?: boolean } = {}): BridgeMode {
  const norm = (raw ?? 'passive').trim().toLowerCase();
  if (norm === '' || norm === 'passive' || norm === 'auto') {
    return 'passive';
  }
  if (norm === 'mock' && opts.allowMock) {
    return 'mock';
  }
  throw new BridgeConfigError(
    `Unsupported BRIDGE_MODE "${raw}": Phase 1 production bridge supports strictly "passive" mode only`,
  );
}

export function loadBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts: { configPath?: string; allowMock?: boolean } = {},
): BridgeConfig {
  const fileCfg = loadFileConfig(opts.configPath);
  const mode = resolveBridgeMode(env.BRIDGE_MODE, { allowMock: opts.allowMock });

  const rawRelayUrl = (env.RELAY_URL ?? fileCfg.relay_url ?? '').trim();
  if (!rawRelayUrl) throw new BridgeConfigError('RELAY_URL is required');
  const { wsUrl, httpOrigin } = deriveRelayUrls(rawRelayUrl);

  const engineToken = (env.ENGINE_TOKEN ?? fileCfg.engine_token ?? '').trim();
  if (engineToken.length < 16) throw new BridgeConfigError('ENGINE_TOKEN is required (>= 16 chars)');

  const studioBackendDir = (env.STUDIO_BACKEND_DIR ?? fileCfg.studio_backend_dir ?? '').trim() || undefined;
  const studioDataDir = path.resolve(
    (env.STUDIO_DATA_DIR ?? env.STICKER_FOUNDRY_HOME ?? fileCfg.studio_data_dir ?? DEFAULT_STUDIO_DATA_DIR()).trim(),
  );
  const bridgeStateDir = path.resolve((env.BRIDGE_STATE_DIR ?? fileCfg.bridge_state_dir ?? DEFAULT_STATE_DIR()).trim());

  const agentEmail = (env.AGENT_EMAIL ?? fileCfg.agent_email ?? '').trim() || undefined;
  const emailCmd = (env.EMAIL_CMD ?? fileCfg.email_cmd ?? '').trim() || undefined;
  const allowCustomRecipient =
    env.ALLOW_CUSTOM_RECIPIENT === '1' ||
    env.ALLOW_CUSTOM_RECIPIENT === 'true' ||
    Boolean(fileCfg.allow_custom_recipient);

  const rawCap = env.BRIDGE_PAID_HOURLY_CAP ?? (fileCfg.paid_hourly_cap !== undefined ? String(fileCfg.paid_hourly_cap) : '0');
  const paidHourlyCap = Number(rawCap);
  if (!Number.isInteger(paidHourlyCap) || paidHourlyCap < 0) {
    throw new BridgeConfigError('BRIDGE_PAID_HOURLY_CAP must be a non-negative integer');
  }

  return {
    mode,
    relayWsUrl: wsUrl,
    relayHttpOrigin: httpOrigin,
    engineToken,
    studioBackendDir,
    studioDataDir,
    bridgeStateDir,
    agentEmail,
    emailCmd,
    allowCustomRecipient,
    paidHourlyCap,
    bridgeVersion: BRIDGE_VERSION,
  };
}
