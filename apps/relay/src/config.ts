import path from 'node:path';
import { LIMITS } from '@sticker-foundry/protocol';

export interface RelayLimits {
  rotateAfterMs: number;
  rotateGraceMs: number;
  rotateForceCloseMs: number;
  engineDrainMs: number;
  authHelloTimeoutMs: number;
  engineHelloTimeoutMs: number;
  rpcTimeoutMs: number;
  restartRetryMs: number;
  heartbeatMs: number;
  handshakeConcurrentPerIp: number;
  handshakePerMinutePerIp: number;
  pairMaxAttemptsPerOffer: number;
  pairIpLimit: number;
  pairIpWindowMs: number;
  pairMaxTtlS: number;
  mediaSignPutPerMinPerDevice: number;
  mediaSignGetPerMinPerDevice: number;
  clientMaxFrameBytes: number;
  engineMaxFrameBytes: number;
  clientMediaMaxBytes: number;
  casBlobMaxBytes: number;
  exportZipMaxBytes: number;
  mediaPutTtlS: number;
  mediaGetTtlS: number;
  deviceTokenTtlS: number;
  deviceTokenRefreshWindowS: number;
}

export interface RelayConfig {
  engineToken: string;
  deviceHmacKey: string;
  mediaBucket?: string;
  localMediaDir?: string;
  publicOrigin?: string;
  corsOrigins: string[];
  trustProxy: boolean;
  cloudRun: boolean;
  localMode: boolean;
  limits: RelayLimits;
}

export const DEFAULT_LIMITS: RelayLimits = Object.freeze({
  rotateAfterMs: LIMITS.ROTATE_AFTER_MS,
  rotateGraceMs: LIMITS.ROTATE_GRACE_MS,
  rotateForceCloseMs: LIMITS.ROTATE_FORCE_CLOSE_MS,
  engineDrainMs: LIMITS.ENGINE_DRAIN_MS,
  authHelloTimeoutMs: LIMITS.AUTH_HELLO_TIMEOUT_MS,
  engineHelloTimeoutMs: LIMITS.AUTH_HELLO_TIMEOUT_MS,
  rpcTimeoutMs: LIMITS.RPC_TIMEOUT_MS,
  restartRetryMs: 3000,
  heartbeatMs: LIMITS.PING_INTERVAL_MS,
  handshakeConcurrentPerIp: 5,
  handshakePerMinutePerIp: 30,
  pairMaxAttemptsPerOffer: LIMITS.PAIR_MAX_ATTEMPTS_PER_OFFER,
  pairIpLimit: LIMITS.PAIR_IP_LIMIT,
  pairIpWindowMs: LIMITS.PAIR_IP_WINDOW_MS,
  pairMaxTtlS: LIMITS.PAIR_MAX_TTL_S,
  mediaSignPutPerMinPerDevice: 60,
  mediaSignGetPerMinPerDevice: 180,
  clientMaxFrameBytes: LIMITS.CLIENT_MAX_FRAME_BYTES,
  engineMaxFrameBytes: LIMITS.ENGINE_MAX_FRAME_BYTES,
  clientMediaMaxBytes: LIMITS.CLIENT_MEDIA_MAX_BYTES,
  casBlobMaxBytes: LIMITS.CAS_BLOB_MAX_BYTES,
  exportZipMaxBytes: LIMITS.EXPORT_ZIP_MAX_BYTES,
  mediaPutTtlS: LIMITS.MEDIA_PUT_TTL_S,
  mediaGetTtlS: LIMITS.MEDIA_GET_TTL_S,
  deviceTokenTtlS: LIMITS.DEVICE_TOKEN_TTL_S,
  deviceTokenRefreshWindowS: LIMITS.DEVICE_TOKEN_REFRESH_WINDOW_S,
});

export const DEFAULT_CORS_ORIGINS = ['capacitor://localhost', 'https://localhost', 'http://localhost'];

export class ConfigError extends Error {}

function parseList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const engineToken = env.ENGINE_TOKEN ?? '';
  const deviceHmacKey = env.DEVICE_HMAC_KEY ?? '';
  if (engineToken.length < 16) throw new ConfigError('ENGINE_TOKEN is required (>= 16 chars)');
  if (deviceHmacKey.length < 32) throw new ConfigError('DEVICE_HMAC_KEY is required (>= 32 chars)');

  const cloudRun = Boolean(env.K_SERVICE);
  const localMediaDir = env.LOCAL_MEDIA_DIR ? path.resolve(env.LOCAL_MEDIA_DIR) : undefined;
  const publicOrigin = env.PUBLIC_ORIGIN ? env.PUBLIC_ORIGIN.replace(/\/+$/, '') : undefined;
  const extraCors = parseList(env.CORS_ORIGINS);
  const corsOrigins = [...new Set([...DEFAULT_CORS_ORIGINS, ...(publicOrigin ? [publicOrigin] : []), ...extraCors])];

  let deviceTokenTtlS = DEFAULT_LIMITS.deviceTokenTtlS;
  if (env.DEVICE_TOKEN_TTL_S) {
    const parsed = Number(env.DEVICE_TOKEN_TTL_S);
    if (!Number.isInteger(parsed) || parsed < 60 || parsed > LIMITS.DEVICE_TOKEN_MAX_TTL_S) {
      throw new ConfigError(`DEVICE_TOKEN_TTL_S must be an integer in [60, ${LIMITS.DEVICE_TOKEN_MAX_TTL_S}]`);
    }
    deviceTokenTtlS = parsed;
  }

  return {
    engineToken,
    deviceHmacKey,
    mediaBucket: env.MEDIA_BUCKET || undefined,
    localMediaDir,
    publicOrigin,
    corsOrigins,
    trustProxy: cloudRun || env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
    cloudRun,
    localMode: Boolean(localMediaDir),
    limits: { ...DEFAULT_LIMITS, deviceTokenTtlS },
  };
}

export function resolveBind(env: NodeJS.ProcessEnv = process.env): { host: string; port: number } {
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('PORT must be 0..65535');
  const host = env.RELAY_HOST ? env.RELAY_HOST : env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
  return { host, port };
}
