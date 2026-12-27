import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DEVICE_TOKEN_PREFIX,
  LIMITS,
  b64urlDecode,
  b64urlEncode,
  encodeClaims,
  splitDeviceToken,
  type DeviceTokenClaims,
} from '@sticker-foundry/protocol';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Cryptographically random `dev_` + 24 base62 chars (matches DEVICE_ID_RE). */
export function newDeviceId(): string {
  const bytes = randomBytes(24);
  let out = 'dev_';
  for (let i = 0; i < bytes.length; i++) out += BASE62[bytes[i] % 62];
  return out;
}

export type VerifyResult =
  | { ok: true; claims: DeviceTokenClaims }
  | { ok: false; reason: 'malformed' | 'bad_mac' | 'expired' | 'revocations_unsynced' | 'revoked' };

/**
 * Stateless HMAC device tokens (`sfdt1.<b64url(claims)>.<b64url(mac)>`) with explicit expiration
 * and fail-closed revocation sync (`revocationsSynced` MUST be true after `engine.hello`).
 */
export class DeviceAuth {
  private readonly key: Buffer;
  private readonly revoked = new Set<string>();
  private _revocationsSynced = false;

  constructor(
    hmacKey: string,
    private readonly defaultTtlS: number = LIMITS.DEVICE_TOKEN_TTL_S,
    private readonly nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    if (!hmacKey || hmacKey.length < 32) throw new Error('DEVICE_HMAC_KEY must be >= 32 chars');
    this.key = Buffer.from(hmacKey, 'utf8');
  }

  private mac(body: string): Buffer {
    return createHmac('sha256', this.key).update(body, 'utf8').digest();
  }

  get revocationsSynced(): boolean {
    return this._revocationsSynced;
  }

  /** Seed revocations from `engine.hello` and flip fail-closed gate open. */
  markRevocationsSynced(revokedIds: Iterable<string>): void {
    this.revoke(revokedIds);
    this._revocationsSynced = true;
  }

  /** Reset revocation sync state (used in tests or explicit state reset). */
  resetRevocationSync(): void {
    this._revocationsSynced = false;
  }

  issue(
    deviceId: string = newDeviceId(),
    issuedAt: number = this.nowSec(),
    ttlS: number = this.defaultTtlS,
  ): { token: string; claims: DeviceTokenClaims } {
    const safeTtl = Math.max(60, Math.min(Math.floor(ttlS), LIMITS.DEVICE_TOKEN_MAX_TTL_S));
    const iat = Math.floor(issuedAt);
    const claims: DeviceTokenClaims = {
      device_id: deviceId,
      issued_at: iat,
      exp: iat + safeTtl,
      kind: 'pair',
    };
    const body = encodeClaims(claims);
    const bodyB64 = b64urlEncode(new TextEncoder().encode(body));
    const macB64 = b64urlEncode(this.mac(body));
    return {
      token: `${DEVICE_TOKEN_PREFIX}.${bodyB64}.${macB64}`,
      claims,
    };
  }

  verify(
    token: string | undefined | null,
    opts: { nowSec?: number; requireRevocationsSynced?: boolean } = {},
  ): VerifyResult {
    if (!token) return { ok: false, reason: 'malformed' };
    const parts = splitDeviceToken(token);
    if (!parts) return { ok: false, reason: 'malformed' };

    let given: Uint8Array;
    try {
      given = b64urlDecode(parts.macB64);
    } catch {
      return { ok: false, reason: 'malformed' };
    }

    const expected = this.mac(parts.body);
    const canonical = b64urlEncode(new TextEncoder().encode(parts.body)) === parts.bodyB64;
    const sameLen = given.length === expected.length;
    const macOk = timingSafeEqual(sameLen ? Buffer.from(given) : expected, expected) && sameLen;
    if (!macOk || !canonical) return { ok: false, reason: 'bad_mac' };

    const now = opts.nowSec ?? this.nowSec();
    if (now >= parts.claims.exp) return { ok: false, reason: 'expired' };

    const requireSynced = opts.requireRevocationsSynced ?? true;
    if (requireSynced && !this._revocationsSynced) {
      return { ok: false, reason: 'revocations_unsynced' };
    }

    if (this.revoked.has(parts.claims.device_id)) return { ok: false, reason: 'revoked' };
    return { ok: true, claims: parts.claims };
  }

  revoke(ids: Iterable<string>): void {
    for (const id of ids) {
      if (typeof id === 'string' && id) this.revoked.add(id);
    }
  }

  isRevoked(id: string): boolean {
    return this.revoked.has(id);
  }

  get revokedCount(): number {
    return this.revoked.size;
  }
}
