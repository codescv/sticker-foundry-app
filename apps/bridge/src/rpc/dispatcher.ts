import { LIMITS, type RpcReqPayload, type RpcResPayload } from '@sticker-foundry/protocol';
import type { MediaHydrator } from '../media/hydrator';
import type { StudioAdapter } from '../studio/types';
import { matchAllowlistedRoute, validateRpcPath } from './allowlist';
import { guardMobilePatchBody } from './patchGuard';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_FORWARD_HEADERS = new Set(['idempotency-key', 'content-type']);

export function stripForbiddenKeys(val: unknown): unknown {
  if (!val || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(stripForbiddenKeys);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = stripForbiddenKeys(v);
  }
  return out;
}

export interface BridgeRouteContext {
  deviceId: string;
  method: string;
  pathname: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

export type BridgeRouteHandler = (ctx: BridgeRouteContext) => Promise<{ status: number; body: unknown }>;

export interface DispatcherOptions {
  studio: StudioAdapter;
  bridgeHandler: BridgeRouteHandler;
  hydrator?: MediaHydrator;
  paidHourlyCap?: number;
  nowMs?: () => number;
}

function errorRes(status: number, code: string, message: string): RpcResPayload {
  return {
    status,
    body: {
      ok: false,
      error: { code, message },
    },
  };
}

function sanitizeStudioResponse(pathname: string, body: unknown): unknown {
  if (!body || typeof body !== 'object') return body;
  const obj = body as Record<string, unknown>;

  // Strip `data_dir` from `/api/bootstrap` and `pid` from `/api/health` before crossing the relay.
  if (pathname === '/api/bootstrap') {
    const out = { ...obj };
    if (out.data && typeof out.data === 'object' && !Array.isArray(out.data)) {
      const data = { ...(out.data as Record<string, unknown>) };
      delete data.data_dir;
      out.data = data;
    } else {
      delete out.data_dir;
    }
    return out;
  }

  if (pathname === '/api/health') {
    const out = { ...obj };
    if (out.data && typeof out.data === 'object' && !Array.isArray(out.data)) {
      const data = { ...(out.data as Record<string, unknown>) };
      delete data.pid;
      out.data = data;
    } else {
      delete out.pid;
    }
    return out;
  }

  return body;
}

/**
 * Zero-trust RPC dispatcher:
 * - Enforces path traversal checks (`400 BAD_PATH`) and exact allowlist (`404 NOT_FOUND`)
 * - Strips prototype-pollution keys and enforces 2 MiB JSON cap (`413 TOO_LARGE`)
 * - Applies `patchGuard` on `/fork` and `/preview`
 * - Enforces optional `BRIDGE_PAID_HOURLY_CAP` on paid generation endpoints (`429 CAP_EXCEEDED`)
 * - Forwards ONLY `idempotency-key` and `content-type` headers
 * - Strips host-sensitive fields (`data_dir`, `pid`) and hydrates media URLs
 */
export class RpcDispatcher {
  private readonly paidTimestamps: number[] = [];
  private readonly nowMs: () => number;

  constructor(private readonly opts: DispatcherOptions) {
    this.nowMs = opts.nowMs ?? Date.now;
  }

  get paidCallsLastHour(): number {
    this.prunePaid();
    return this.paidTimestamps.length;
  }

  private prunePaid(): void {
    const cutoff = this.nowMs() - 3_600_000;
    while (this.paidTimestamps.length > 0 && this.paidTimestamps[0] <= cutoff) {
      this.paidTimestamps.shift();
    }
  }

  private checkPaidCap(entryPattern: string, body: unknown): boolean {
    const cap = this.opts.paidHourlyCap ?? 0;
    if (cap <= 0) return true;
    // On master run retry, enforce only when consent_paid is truthy
    if (entryPattern.endsWith('/retry')) {
      const b = body as Record<string, unknown> | undefined;
      if (!b?.consent_paid) return true;
    }
    this.prunePaid();
    if (this.paidTimestamps.length >= cap) return false;
    this.paidTimestamps.push(this.nowMs());
    return true;
  }

  async dispatch(req: RpcReqPayload, deviceId: string): Promise<RpcResPayload> {
    const pathCheck = validateRpcPath(req.path);
    if (!pathCheck.ok) {
      return errorRes(pathCheck.status, pathCheck.code, pathCheck.message);
    }

    const entry = matchAllowlistedRoute(req.method, pathCheck.pathname);
    if (!entry) {
      return errorRes(404, 'NOT_FOUND', `Route not allowlisted: ${req.method} ${pathCheck.pathname}`);
    }

    // Sanitize body & enforce 2 MiB serialized JSON cap
    let cleanBody: unknown = req.body;
    if (cleanBody !== undefined) {
      let serialized: string;
      try {
        serialized = JSON.stringify(cleanBody);
      } catch {
        return errorRes(400, 'BAD_REQUEST', 'Request body is not JSON-serializable');
      }
      if (Buffer.byteLength(serialized, 'utf8') > LIMITS.JSON_BODY_MAX_BYTES) {
        return errorRes(413, 'TOO_LARGE', 'Request body exceeds 2 MiB limit');
      }
      cleanBody = stripForbiddenKeys(JSON.parse(serialized));
    }

    // Enforce mobile patchGuard on /fork and /preview
    if (entry.patchGuard) {
      const guarded = guardMobilePatchBody(entry.patchGuard, cleanBody);
      if (!guarded.ok) {
        return errorRes(guarded.status, guarded.code, guarded.message);
      }
      cleanBody = guarded.body;
    }

    // Mobile clients follow a Zero-QA UX (no QA badges or waiver dialogs), so explicit user
    // adoption from Version PK defaults `override_qa: true` unless the caller explicitly sets it.
    if (
      entry.method === 'POST' &&
      cleanBody &&
      typeof cleanBody === 'object' &&
      !Array.isArray(cleanBody) &&
      (entry.pattern === '/api/slots/:sid/promote' ||
        (entry.pattern === '/api/slots/:sid/pk' && Boolean((cleanBody as Record<string, unknown>).promote)))
    ) {
      const bodyObj = cleanBody as Record<string, unknown>;
      if (bodyObj.override_qa === undefined) {
        cleanBody = { ...bodyObj, override_qa: true };
      }
    }

    // Mobile export follows the same Zero-QA + frictionless ZIP sharing UX: default opt-in
    // `override_qa: true` and `allow_incomplete_meta: true` on `POST /api/exports` unless
    // explicitly specified by the caller (physical blockers like empty/unchampioned slots still apply).
    if (
      entry.method === 'POST' &&
      entry.pattern === '/api/exports' &&
      cleanBody &&
      typeof cleanBody === 'object' &&
      !Array.isArray(cleanBody)
    ) {
      const bodyObj = cleanBody as Record<string, unknown>;
      if (bodyObj.override_qa === undefined || bodyObj.allow_incomplete_meta === undefined) {
        cleanBody = {
          ...bodyObj,
          ...(bodyObj.override_qa === undefined ? { override_qa: true } : {}),
          ...(bodyObj.allow_incomplete_meta === undefined ? { allow_incomplete_meta: true } : {}),
        };
      }
    }

    // Enforce optional hourly paid-call cap
    if (entry.paidEndpoint && !this.checkPaidCap(entry.pattern, cleanBody)) {
      return errorRes(429, 'CAP_EXCEEDED', 'Bridge hourly paid-call cap exceeded');
    }

    // Forward ONLY idempotency-key + content-type (NEVER host, origin, x-sidecar-token, x-forwarded-*, authorization)
    const cleanHeaders: Record<string, string> = {};
    if (req.headers) {
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (ALLOWED_FORWARD_HEADERS.has(lk) && typeof v === 'string' && !/[\r\n\0]/.test(v)) {
          cleanHeaders[lk] = v.slice(0, 256);
        }
      }
    }

    // Sanitize query string map
    const cleanQuery: Record<string, string> = {};
    if (req.query) {
      for (const [k, v] of Object.entries(req.query)) {
        if (typeof v === 'string' && !FORBIDDEN_KEYS.has(k)) {
          cleanQuery[k] = v;
        }
      }
    }

    let rawRes: { status: number; body: unknown };
    try {
      if (entry.surface === 'bridge') {
        rawRes = await this.opts.bridgeHandler({
          deviceId,
          method: req.method,
          pathname: pathCheck.pathname,
          query: cleanQuery,
          headers: cleanHeaders,
          body: cleanBody,
        });
      } else {
        rawRes = await this.opts.studio.dispatch({
          method: req.method,
          pathname: pathCheck.pathname,
          query: cleanQuery,
          headers: cleanHeaders,
          body: cleanBody,
        });
      }
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      const status = typeof e.status === 'number' && e.status >= 400 && e.status <= 599 ? e.status : 500;
      const safeMessage = status < 500 && e.message ? e.message : 'Internal bridge error';
      return errorRes(status, status < 500 ? e.code || 'BAD_REQUEST' : 'INTERNAL', safeMessage);
    }

    let outBody = sanitizeStudioResponse(pathCheck.pathname, rawRes.body);
    if (this.opts.hydrator && rawRes.status >= 200 && rawRes.status < 300) {
      try {
        outBody = await this.opts.hydrator.hydratePayload(outBody, entry.hydrationPolicy);
      } catch {
        // Degrade gracefully to unhydrated response rather than crashing the daemon or dropping rpc.res.
      }
    }

    return {
      status: rawRes.status,
      body: outBody,
    };
  }
}
