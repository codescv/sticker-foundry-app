import type { RpcMethod } from '@sticker-foundry/protocol';

const FORBIDDEN_RAW_PATH_RE = /(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c|\\|\/\/|\0|[\r\n]/i;

/** Strict identifier parameter class: alphanumeric + underscore + hyphen (NO dots, NO slashes). */
const ID = '[A-Za-z0-9_-]{1,64}';
const ART_ROLE = '(?:all|banner|banner_jpg|cover|icon|reward_guide|reward_thanks|avatar)';

export interface AllowlistEntry {
  method: RpcMethod;
  pattern: string;
  regex: RegExp;
  surface: 'bridge' | 'studio';
  patchGuard?: 'fork' | 'preview';
  paidEndpoint?: boolean;
  hydrationPolicy: 'all' | 'slots_list' | 'none';
}

function compile(
  method: RpcMethod,
  pattern: string,
  opts: {
    surface: 'bridge' | 'studio';
    patchGuard?: 'fork' | 'preview';
    paidEndpoint?: boolean;
    hydrationPolicy?: 'all' | 'slots_list' | 'none';
  },
): AllowlistEntry {
  const regexStr =
    '^' +
    pattern
      .split('/')
      .map((seg) => {
        if (seg === ':role') return ART_ROLE;
        if (seg.startsWith(':')) return ID;
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/') +
    '$';
  return {
    method,
    pattern,
    regex: new RegExp(regexStr),
    surface: opts.surface,
    patchGuard: opts.patchGuard,
    paidEndpoint: opts.paidEndpoint,
    hydrationPolicy: opts.hydrationPolicy ?? 'all',
  };
}

/**
 * Exact zero-trust allowlist = §2.7 Studio API Parity Matrix + 6 `/api/bridge/*` routes.
 * Every route not matched here returns 404 NOT_FOUND before reaching loopback or Studio.
 */
export const ALLOWLIST: readonly AllowlistEntry[] = Object.freeze([
  // ── 6 Bridge routes ──
  compile('GET', '/api/bridge/config', { surface: 'bridge', hydrationPolicy: 'none' }),
  compile('GET', '/api/bridge/status', { surface: 'bridge', hydrationPolicy: 'none' }),
  compile('POST', '/api/bridge/projects/:pid/assets/from-media', { surface: 'bridge', hydrationPolicy: 'all' }),
  compile('POST', '/api/bridge/agent-email', { surface: 'bridge', hydrationPolicy: 'all' }),
  compile('GET', '/api/bridge/agent-threads', { surface: 'bridge', hydrationPolicy: 'all' }),
  compile('POST', '/api/bridge/agent-threads/cancel', { surface: 'bridge', hydrationPolicy: 'none' }),
  compile('POST', '/api/bridge/exports/:id/signed-download', { surface: 'bridge', hydrationPolicy: 'none' }),

  // ── Global / Projects ──
  compile('GET', '/api/health', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/bootstrap', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/projects', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/projects/:pid', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('PATCH', '/api/projects/:pid', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/settings', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('PATCH', '/api/settings', { surface: 'studio', hydrationPolicy: 'none' }),

  // ── 01 Character Design (Master Studio & Refs) ──
  compile('GET', '/api/projects/:pid/master/studio', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('PUT', '/api/projects/:pid/master/studio', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/projects/:pid/master/ideate', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/master/estimate', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/master/generate', { surface: 'studio', paidEndpoint: true, hydrationPolicy: 'all' }),
  compile('POST', '/api/projects/:pid/master/refine', { surface: 'studio', paidEndpoint: true, hydrationPolicy: 'all' }),
  compile('POST', '/api/projects/:pid/master/candidates', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/projects/:pid/master/refine-handoff-brief', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/master/runs/:runId/retry', { surface: 'studio', paidEndpoint: true, hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/master/runs/:runId/dismiss', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/projects/:pid/refs', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/projects/:pid/refs', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('PATCH', '/api/projects/:pid/refs/:rid', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('DELETE', '/api/projects/:pid/refs/:rid', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/refs/reorder', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/refs/:rid/lock', { surface: 'studio', hydrationPolicy: 'all' }),

  // ── 02 Idea Generator ──
  compile('POST', '/api/projects/:pid/ideate', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/projects/:pid/slots', { surface: 'studio', hydrationPolicy: 'slots_list' }),
  compile('POST', '/api/projects/:pid/slots', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/projects/:pid/slots/bulk', { surface: 'studio', hydrationPolicy: 'slots_list' }),
  compile('PATCH', '/api/slots/:sid', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('DELETE', '/api/slots/:sid', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/slots/reorder', { surface: 'studio', hydrationPolicy: 'none' }),

  // ── 03 Batch Board & Jobs ──
  compile('POST', '/api/runs/estimate', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/runs', { surface: 'studio', paidEndpoint: true, hydrationPolicy: 'none' }),
  compile('GET', '/api/batches', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/batches/:id/cancel', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/batches/:id/resume', { surface: 'studio', paidEndpoint: true, hydrationPolicy: 'none' }),
  compile('POST', '/api/batches/:id/keyframes/accept-top', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('GET', '/api/jobs', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/jobs/:id', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/jobs/:id/cancel', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/jobs/:id/retry', { surface: 'studio', paidEndpoint: true, hydrationPolicy: 'none' }),
  compile('POST', '/api/jobs/:id/rewrite-prompt', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/candidates/:cid/keyframes/select', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/candidates/:cid/quick-fix', { surface: 'studio', paidEndpoint: true, hydrationPolicy: 'all' }),
  compile('POST', '/api/candidates/:cid/audit', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/quick-fix-qa', { surface: 'studio', paidEndpoint: true, hydrationPolicy: 'none' }),

  // ── 04 Fine-Tune Editor ──
  compile('GET', '/api/slots/:sid', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('GET', '/api/candidates/:cid', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('GET', '/api/candidates/:cid/atlas', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/candidates/:cid/preview', { surface: 'studio', patchGuard: 'preview', hydrationPolicy: 'none' }),
  compile('POST', '/api/candidates/:cid/fork', { surface: 'studio', patchGuard: 'fork', hydrationPolicy: 'all' }),

  // ── Version PK ──
  compile('GET', '/api/projects/:pid/arena/queue', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/slots/:sid/candidates', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/slots/:sid/pk', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/pk/:id/undo', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/slots/:sid/promote', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/candidates/:cid/reject', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('DELETE', '/api/candidates/:cid', { surface: 'studio', hydrationPolicy: 'none' }),

  // ── 05 Email Feedback & Comments ──
  compile('GET', '/api/slots/:sid/comments', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/slots/:sid/comments', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('DELETE', '/api/comments/:id', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/comments/mark-in-progress', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/projects/:pid/agent-handoff-brief', { surface: 'studio', hydrationPolicy: 'none' }),

  // ── 06 Export ZIP & Publishing ──
  compile('GET', '/api/projects/:pid/designer', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('PUT', '/api/projects/:pid/designer', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/projects/:pid/albums', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/projects/:pid/albums', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/projects/:pid/albums/split', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('GET', '/api/albums/:aid', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('PATCH', '/api/albums/:aid', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('PUT', '/api/albums/:aid/items', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('GET', '/api/albums/:aid/validation', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/albums/:aid/copywrite', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/albums/:aid/foreign-note', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/albums/:aid/art', { surface: 'studio', hydrationPolicy: 'all' }),
  compile('POST', '/api/albums/:aid/art/:role/render', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/albums/:aid/guide.md', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/projects/:pid/exports', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('POST', '/api/exports', { surface: 'studio', hydrationPolicy: 'none' }),
  compile('GET', '/api/exports/:id', { surface: 'studio', hydrationPolicy: 'none' }),
]);

export type PathValidationResult =
  | { ok: true; pathname: string }
  | { ok: false; status: 400; code: 'BAD_PATH'; message: string };

/**
 * Strict path normalization & traversal guard (§2.4).
 * Rejects `..`, `%2e`, `%2f`, `%5c`, `\`, `//`, `\0`, CR/LF, embedded query/hash, or non-`/api/` paths.
 */
export function validateRpcPath(rawPath: unknown): PathValidationResult {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 512) {
    return { ok: false, status: 400, code: 'BAD_PATH', message: 'path must be a non-empty string <= 512 chars' };
  }
  if (!rawPath.startsWith('/')) {
    return { ok: false, status: 400, code: 'BAD_PATH', message: 'path must start with /' };
  }
  if (FORBIDDEN_RAW_PATH_RE.test(rawPath)) {
    return { ok: false, status: 400, code: 'BAD_PATH', message: 'path contains forbidden traversal or control sequence' };
  }
  let u: URL;
  try {
    u = new URL(rawPath, 'http://127.0.0.1');
  } catch {
    return { ok: false, status: 400, code: 'BAD_PATH', message: 'malformed path' };
  }
  if (u.pathname !== rawPath || u.search !== '' || u.hash !== '') {
    return { ok: false, status: 400, code: 'BAD_PATH', message: 'path must be canonical without query or fragment' };
  }
  return { ok: true, pathname: rawPath };
}

export function matchAllowlistedRoute(method: string, pathname: string): AllowlistEntry | null {
  const upper = method.toUpperCase();
  for (const entry of ALLOWLIST) {
    if (entry.method === upper && entry.regex.test(pathname)) {
      return entry;
    }
  }
  return null;
}
