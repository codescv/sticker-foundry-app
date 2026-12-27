import { createHash, timingSafeEqual } from 'node:crypto';
import type { RelayConfig } from './config';

/** Constant-time string comparison (hashes both sides to avoid length timing leaks). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

export function buildCsp(localMode: boolean): string {
  const loop = localMode ? ' http://127.0.0.1:* ws://127.0.0.1:*' : '';
  return [
    "default-src 'none'",
    "script-src 'none'",
    "style-src 'none'",
    `img-src 'self' data: blob: https://storage.googleapis.com${loop}`,
    `connect-src 'self' wss: https://storage.googleapis.com${loop}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
  ].join('; ');
}

export function securityHeaders(config: Pick<RelayConfig, 'localMode' | 'cloudRun'>): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Security-Policy': buildCsp(config.localMode),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  };
  if (config.cloudRun) {
    h['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains';
  }
  return h;
}
