import { z } from 'zod';

/** Shared wire protocol constants for Sticker Foundry Mobile (v1). */
export const PROTOCOL_VERSION = 1 as const;

export const PlatformSchema = z.enum(['android', 'ios', 'web']);
export type Platform = z.infer<typeof PlatformSchema>;

export const BridgeModeSchema = z.enum(['passive', 'mock']);
export type BridgeMode = z.infer<typeof BridgeModeSchema>;

export const ERROR_CODES = [
  'UNAUTHORIZED',
  'FORBIDDEN',
  'ENGINE_OFFLINE',
  'RATE_LIMITED',
  'BAD_REQUEST',
  'BAD_PATH',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'PAIR_FAILED',
  'TOO_LARGE',
  'BUSY',
  'FORBIDDEN_STAGE',
  'INVALID_PATCH_OP',
  'EMAIL_BRIDGE_UNAVAILABLE',
  'CAP_EXCEEDED',
  'VALIDATION_ERROR',
  'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** WebSocket close codes used by the relay and clients. */
export const WS_CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  SERVICE_RESTART: 1012,
  ROTATE: 4000,
  UNAUTHORIZED: 4401,
  FORBIDDEN: 4403,
  SUPERSEDED: 4409,
  REVOKED: 4410,
  RATE_LIMITED: 4429,
  ENGINE_OFFLINE: 4453,
});

/** Client-uploaded objects (`ref` / `annotation`) ONLY. */
export const CLIENT_UPLOAD_OBJECT_RE =
  /^media\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|jpeg|webp|heic)$/;

/** Content-addressed Studio CAS blobs mirrored to GCS. */
export const CAS_OBJECT_RE =
  /^media\/cas\/[A-Za-z0-9_-]{1,64}\/[0-9a-f]{64}\.[a-z0-9]{1,5}$/;

/** Exported release ZIP bundles mirrored to GCS. */
export const EXPORT_OBJECT_RE = /^media\/exports\/[0-9a-f]{64}\.zip$/;

/** Any relay-issued media object path. */
export const OBJECT_RE =
  /^media\/(?:uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|jpeg|webp|heic)|cas\/[A-Za-z0-9_-]{1,64}\/[0-9a-f]{64}\.[a-z0-9]{1,5}|exports\/[0-9a-f]{64}\.zip)$/;

/** Shared operational limits across relay, bridge, and client. */
export const LIMITS = Object.freeze({
  ENGINE_INBOUND_QUEUE: 1000,
  SSE_REPLAY_MAX: 200,
  ROTATE_AFTER_MS: 55 * 60 * 1000,
  ROTATE_GRACE_MS: 3000,
  ROTATE_FORCE_CLOSE_MS: 60_000,
  ENGINE_DRAIN_MS: 3000,
  AUTH_HELLO_TIMEOUT_MS: 5000,
  RPC_TIMEOUT_MS: 60_000,
  PING_INTERVAL_MS: 25_000,
  PAIR_TTL_S: 120,
  PAIR_MAX_TTL_S: 180,
  PAIR_MAX_ATTEMPTS_PER_OFFER: 5,
  PAIR_IP_LIMIT: 5,
  PAIR_IP_WINDOW_MS: 10 * 60 * 1000,
  DEVICE_TOKEN_TTL_S: 90 * 86400,
  DEVICE_TOKEN_MAX_TTL_S: 365 * 86400,
  DEVICE_TOKEN_REFRESH_WINDOW_S: 14 * 86400,
  MEDIA_PUT_TTL_S: 600,
  MEDIA_GET_TTL_S: 900,
  CLIENT_MEDIA_MAX_BYTES: 25 * 1024 * 1024,
  CAS_BLOB_MAX_BYTES: 25 * 1024 * 1024,
  EXPORT_ZIP_MAX_BYTES: 100 * 1024 * 1024,
  CLIENT_MAX_FRAME_BYTES: 1_048_576,
  ENGINE_MAX_FRAME_BYTES: 2 * 1_048_576,
  JSON_BODY_MAX_BYTES: 2 * 1024 * 1024,
  EMAIL_RATE_LIMIT_PER_HOUR: 10,
  EMAIL_MAX_CONCURRENT: 1,
  EMAIL_ATTACHMENT_MAX_BYTES: 10 * 1024 * 1024,
  EMAIL_NOTE_MAX_CHARS: 4000,
  EMAIL_SUBJECT_MAX_CHARS: 160,
});
