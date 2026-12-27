/**
 * Device token wire format (`sfdt1`):
 *   sfdt1.<b64url(device_id "|" issued_at "|" exp "|" kind)>.<b64url(HMAC-SHA256(DEVICE_HMAC_KEY, bodyBytes))>
 *
 * `device_id`: `^dev_[0-9A-Za-z]{24}$`
 * `issued_at`, `exp`: integer Unix seconds (`exp > issued_at`)
 * `kind`: `'pair'`
 *
 * HMAC is computed and verified exclusively by the relay.
 */

export const DEVICE_TOKEN_PREFIX = 'sfdt1';
export const DEVICE_ID_RE = /^dev_[0-9A-Za-z]{24}$/;
export const MAX_DEVICE_TOKEN_LEN = 768;

export interface DeviceTokenClaims {
  device_id: string;
  issued_at: number;
  exp: number;
  kind: 'pair';
}

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('invalid base64url');
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeClaims(c: DeviceTokenClaims): string {
  return `${c.device_id}|${Math.floor(c.issued_at)}|${Math.floor(c.exp)}|${c.kind}`;
}

export function decodeClaims(body: string): DeviceTokenClaims | null {
  const parts = body.split('|');
  if (parts.length !== 4) return null;
  const [device_id, issuedStr, expStr, kind] = parts;
  if (!DEVICE_ID_RE.test(device_id)) return null;
  if (!/^\d{1,12}$/.test(issuedStr) || !/^\d{1,12}$/.test(expStr)) return null;
  if (kind !== 'pair') return null;
  const issued_at = Number(issuedStr);
  const exp = Number(expStr);
  if (!Number.isSafeInteger(issued_at) || !Number.isSafeInteger(exp) || exp <= issued_at) return null;
  return { device_id, issued_at, exp, kind };
}

export interface SplitDeviceToken {
  body: string;
  bodyB64: string;
  macB64: string;
  claims: DeviceTokenClaims;
}

/** Split and structurally validate a device token without checking the MAC. */
export function splitDeviceToken(token: string): SplitDeviceToken | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_DEVICE_TOKEN_LEN) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== DEVICE_TOKEN_PREFIX) return null;
  try {
    const body = new TextDecoder().decode(b64urlDecode(parts[1]));
    const claims = decodeClaims(body);
    if (!claims) return null;
    return { body, bodyB64: parts[1], macB64: parts[2], claims };
  } catch {
    return null;
  }
}
