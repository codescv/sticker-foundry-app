import { z } from 'zod';
import { PlatformSchema } from './constants';
import { DEVICE_ID_RE } from './device-token';

export const PAIR_CODE_RE = /^\d{6}$/;

export const PairOfferPayloadSchema = z.object({
  code_hash: z.string().regex(/^[0-9a-fA-F]{64}$/),
  salt: z.string().min(8).max(128),
  expires_at: z.number().positive(),
  name: z.string().max(64).optional(),
});
export type PairOfferPayload = z.infer<typeof PairOfferPayloadSchema>;

export const PairDeviceInfoSchema = z
  .object({
    platform: PlatformSchema,
    model: z.string().max(64).optional(),
    name: z.string().max(64).optional(),
  })
  .passthrough();
export type PairDeviceInfo = z.infer<typeof PairDeviceInfoSchema>;

export const PairHttpReqSchema = z.object({
  code: z.string().min(6).max(32),
  device: PairDeviceInfoSchema,
});
export type PairHttpReq = z.infer<typeof PairHttpReqSchema>;

export const PairHttpResSchema = z.object({
  device_id: z.string().regex(DEVICE_ID_RE),
  device_token: z.string().min(16).max(768),
  expires_at: z.number().int().positive(),
});
export type PairHttpRes = z.infer<typeof PairHttpResSchema>;

export const PairRedeemPayloadSchema = z.object({
  device_id: z.string().regex(DEVICE_ID_RE),
  device: PairDeviceInfoSchema,
  issued_at: z.number().int().positive(),
  expires_at: z.number().int().positive(),
});
export type PairRedeemPayload = z.infer<typeof PairRedeemPayloadSchema>;

export const PairBurnedPayloadSchema = z.object({
  code_hash: z.string().regex(/^[0-9a-fA-F]{64}$/),
  attempts: z.number().int().positive(),
});
export type PairBurnedPayload = z.infer<typeof PairBurnedPayloadSchema>;

export const DeviceRevokedPayloadSchema = z.object({
  device_ids: z.array(z.string().regex(DEVICE_ID_RE)).min(1).max(256),
});
export type DeviceRevokedPayload = z.infer<typeof DeviceRevokedPayloadSchema>;

export type ParsePairUriResult =
  | { ok: true; origin: string; host: string; code: string }
  | { ok: false; error: string };

/**
 * Parse and strictly validate a `sfpair://pair?url=<origin>&code=<6-digits>` URI.
 * In production (`allowHttp: false`, the default), ONLY `https:` origins without userinfo,
 * non-root paths, queries, or fragments are accepted.
 */
export function parsePairUri(rawUri: string, opts: { allowHttp?: boolean } = {}): ParsePairUriResult {
  if (typeof rawUri !== 'string' || rawUri.length === 0 || rawUri.length > 1024) {
    return { ok: false, error: 'invalid pairing uri' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUri.trim());
  } catch {
    return { ok: false, error: 'malformed pairing uri' };
  }
  if (parsed.protocol !== 'sfpair:') {
    return { ok: false, error: 'uri scheme must be sfpair:' };
  }
  const hostOk = parsed.hostname === 'pair' && (parsed.pathname === '' || parsed.pathname === '/');
  if (!hostOk) {
    return { ok: false, error: 'uri host must be sfpair://pair' };
  }
  const rawUrl = parsed.searchParams.get('url');
  const rawCode = (parsed.searchParams.get('code') ?? '').replace(/[\s-]/g, '');
  if (!rawUrl) return { ok: false, error: 'missing url parameter' };
  if (!PAIR_CODE_RE.test(rawCode)) return { ok: false, error: 'code must be 6 digits' };

  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'malformed relay url' };
  }
  const allowHttp = Boolean(opts.allowHttp);
  if (target.protocol !== 'https:' && !(allowHttp && target.protocol === 'http:')) {
    return { ok: false, error: allowHttp ? 'relay url must be https: or http:' : 'relay url must use https:' };
  }
  if (target.username || target.password) {
    return { ok: false, error: 'relay url must not include credentials' };
  }
  if ((target.pathname && target.pathname !== '/') || target.search || target.hash) {
    return { ok: false, error: 'relay url must be a bare origin without path, query, or hash' };
  }
  if (!target.hostname) {
    return { ok: false, error: 'relay url missing host' };
  }
  return {
    ok: true,
    origin: target.origin,
    host: target.host,
    code: rawCode,
  };
}

/** Build a canonical `sfpair://pair?url=...&code=...` pairing URI. */
export function buildPairUri(origin: string, code: string): string {
  const u = new URL(origin);
  if (!PAIR_CODE_RE.test(code)) throw new Error('pairing code must be 6 digits');
  const params = new URLSearchParams({ url: u.origin, code });
  return `sfpair://pair?${params.toString()}`;
}
