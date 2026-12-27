import type { DeviceTokenClaims } from '@sticker-foundry/protocol';
import { safeEqual } from '../security';
import type { DeviceAuth } from './device';

export function extractBearer(authHeader: string | undefined | null): string | null {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1].trim() : null;
}

export type HttpAuthResult =
  | { ok: true; role: 'engine' }
  | { ok: true; role: 'device'; claims: DeviceTokenClaims }
  | { ok: false; status: 401 | 503; code: 'UNAUTHORIZED' | 'ENGINE_OFFLINE'; message: string };

/**
 * Authenticate an HTTP Bearer token as either the trusted Engine (`ENGINE_TOKEN`)
 * or a paired Device (`sfdt1`). Fails closed with 503 ENGINE_OFFLINE if a valid
 * device token arrives before `revocationsSynced` is true.
 */
export function authenticateHttpBearer(
  authHeader: string | undefined | null,
  auth: DeviceAuth,
  engineToken: string,
  opts: { allowDevice?: boolean } = {},
): HttpAuthResult {
  const token = extractBearer(authHeader);
  if (!token) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'missing bearer token' };
  }
  if (safeEqual(token, engineToken)) {
    return { ok: true, role: 'engine' };
  }
  if (opts.allowDevice === false) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'invalid engine token' };
  }
  const verified = auth.verify(token);
  if (!verified.ok) {
    if (verified.reason === 'revocations_unsynced') {
      return { ok: false, status: 503, code: 'ENGINE_OFFLINE', message: 'engine revocation state not yet synced' };
    }
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: verified.reason };
  }
  return { ok: true, role: 'device', claims: verified.claims };
}
