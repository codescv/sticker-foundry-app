import { App } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import { isNative } from './platform';

export const PAIR_SCHEME = 'sfpair';
const PAIR_CODE_RE = /^\d{6}$/;

export interface ParsedPairingLink {
  url: string;
  host: string;
  code: string;
}

export interface NormalizeOriginOptions {
  /** Allow plain `http://127.0.0.1` or `http://localhost` ONLY in local dev/E2E. Release builds enforce `https:` strictly. */
  allowLocalHttp?: boolean;
}

export function isLocalDevContext(): boolean {
  if (isNative()) return false;
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  return host === '127.0.0.1' || host === 'localhost';
}

/**
 * Validates and normalizes a relay origin string.
 * Rejects userinfo, non-root paths, query strings, and fragments.
 * Enforces `https:` strictly unless `allowLocalHttp` is true and host is loopback.
 */
export function normalizeRelayOrigin(
  raw: string | null | undefined,
  options: NormalizeOriginOptions = {},
): string | null {
  const input = (raw ?? '').trim();
  if (!input || input.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;

  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }
  if (parsed.protocol === 'http:' && options.allowLocalHttp === true && isLoopback) {
    return parsed.origin;
  }
  return null;
}

/**
 * Parses `sfpair://pair?url=<percent-encoded-https-origin>&code=<6-digits>`.
 * Enforces HTTPS-only origin (no userinfo, no path/query/fragment inside `url`).
 */
export function parsePairingUri(
  input: string,
  options: NormalizeOriginOptions = {},
): ParsedPairingLink | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || raw.length > 2048) return null;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== PAIR_SCHEME) return null;

  const route = `${parsed.host}/${parsed.pathname}`
    .split('/')
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  if (route.length !== 1 || route[0] !== 'pair') return null;

  const code = (parsed.searchParams.get('code') ?? '').replace(/[\s-]/g, '');
  if (!PAIR_CODE_RE.test(code)) return null;

  const rawUrl = parsed.searchParams.get('url');
  const origin = normalizeRelayOrigin(rawUrl, options);
  if (!origin) return null;

  const host = new URL(origin).host;
  return { url: origin, host, code };
}

let launchLinkConsumed = false;

export function onPairingDeepLink(cb: (link: ParsedPairingLink) => void): () => void {
  let active = true;
  const opts: NormalizeOriginOptions = { allowLocalHttp: isLocalDevContext() };

  const handleUrl = (url: string | undefined, isLaunch: boolean): void => {
    if (!active || !url) return;
    if (isLaunch && launchLinkConsumed) return;
    const parsed = parsePairingUri(url, opts);
    if (!parsed) return;
    if (isLaunch) launchLinkConsumed = true;
    cb(parsed);
  };

  if (isNative()) {
    let listener: PluginListenerHandle | undefined;
    void App.addListener('appUrlOpen', (event) => handleUrl(event.url, false))
      .then((h) => {
        if (active) listener = h;
        else void h.remove();
      })
      .catch(() => undefined);
    void App.getLaunchUrl()
      .then((res) => handleUrl(res?.url, true))
      .catch(() => undefined);

    return () => {
      active = false;
      if (listener) void listener.remove();
    };
  }

  return () => {
    active = false;
  };
}

export function resetDeepLinkStateForTests(): void {
  launchLinkConsumed = false;
}
