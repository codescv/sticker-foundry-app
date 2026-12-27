import type { MediaSignPutReq, MediaSignPutRes } from '@sticker-foundry/protocol';
import type { StudioAdapter } from '../studio/types';

export interface MediaSignerClient {
  signPut(req: MediaSignPutReq): Promise<MediaSignPutRes>;
  signGet(object: string): Promise<{ object: string; url: string; expires_at: number }>;
}

interface CacheEntry {
  url: string;
  expiresAt: number;
}

const STUDIO_MEDIA_URL_RE = /^\/api\/media\/([A-Za-z0-9_-]{1,64})\/([0-9a-f]{64})(?:\?(.*))?$/;
const LAZY_SLOTS_LIST_KEYS = new Set([
  'atlas480_url',
  'atlas240_url',
  'video_url',
  'kf_start_url',
  'kf_end_url',
  'nocap_url',
  'media',
  'atlas480',
  'atlas240',
  'video',
  'kf_start',
  'kf_end',
  'frame0_nocap',
]);

const MAX_CACHE_ENTRIES = 4000;
const EXPIRY_MARGIN_S = 180;
const MAX_CONCURRENCY = 10;

/**
 * Rewrites Studio-local `/api/media/:pid/:sha` URLs in outgoing JSON bodies into
 * content-addressed GCS/LocalDisk V4 signed GET URLs with LRU caching, GCS `already_exists`
 * dedup, bounded concurrency (6), and eager-vs-lazy policy on `/slots` lists.
 */
export class MediaHydrator {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<string | null>>();

  constructor(
    private readonly studio: StudioAdapter,
    private readonly signer: MediaSignerClient,
    private readonly nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  private getCached(key: string): string | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt - this.nowSec() <= EXPIRY_MARGIN_S) {
      this.cache.delete(key);
      return null;
    }
    // LRU touch
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.url;
  }

  private setCached(key: string, entry: CacheEntry): void {
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  async hydrateMediaUrl(rawUrl: string): Promise<string> {
    const m = STUDIO_MEDIA_URL_RE.exec(rawUrl);
    if (!m) return rawUrl;
    const projectId = m[1];
    const sha256 = m[2];
    const qs = m[3] ? new URLSearchParams(m[3]) : null;
    const kind = qs?.get('k') ?? undefined;

    // Content-addressed cache lookup BEFORE touching SQLite or disk.
    const cacheKey = `${projectId}:${sha256}`;
    const hit = this.getCached(cacheKey);
    if (hit) return hit;

    const pending = this.inflight.get(cacheKey);
    if (pending) {
      try {
        return (await pending) ?? rawUrl;
      } catch {
        return rawUrl;
      }
    }

    const work = (async (): Promise<string | null> => {
      try {
        const asset = await this.studio.readAssetFile(projectId, sha256, kind);
        if (!asset) return null;

        const ticket = await this.signer.signPut({
          purpose: 'cas_blob',
          project_id: projectId,
          sha256,
          mime: asset.mime,
          bytes: asset.bytes.length,
        });

        if (!ticket.already_exists) {
          if (!ticket.put_url) return null;
          const headers: Record<string, string> = {
            ...(ticket.headers ?? {}),
            'Content-Type': asset.mime,
          };
          const putResp = await fetch(ticket.put_url, {
            method: 'PUT',
            headers,
            body: new Uint8Array(asset.bytes),
          });
          if (!putResp.ok) return null;
        }

        const getUrl = ticket.get_url;
        const getExp = ticket.get_expires_at ?? this.nowSec() + 900;
        if (getUrl) {
          this.setCached(cacheKey, { url: getUrl, expiresAt: getExp });
          return getUrl;
        }
        const signedGet = await this.signer.signGet(ticket.object);
        this.setCached(cacheKey, { url: signedGet.url, expiresAt: signedGet.expires_at });
        return signedGet.url;
      } catch {
        return null;
      } finally {
        this.inflight.delete(cacheKey);
      }
    })();

    this.inflight.set(cacheKey, work);
    try {
      return (await work) ?? rawUrl;
    } catch {
      return rawUrl;
    }
  }

  /**
   * Hydrate outgoing JSON body in place (cloning plain containers as needed) honoring eager-vs-lazy policy.
   */
  async hydratePayload(body: unknown, policy: 'all' | 'slots_list' | 'none'): Promise<unknown> {
    if (policy === 'none' || !body || typeof body !== 'object') return body;

    const targets: Array<{ container: Record<string, unknown> | unknown[]; key: string | number; url: string }> = [];

    const collect = (node: unknown, parentKey: string | null) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          const v = node[i];
          if (typeof v === 'string' && STUDIO_MEDIA_URL_RE.test(v)) {
            targets.push({ container: node, key: i, url: v });
          } else {
            collect(v, parentKey);
          }
        }
        return;
      }
      const obj = node as Record<string, unknown>;
      const hasListPreview =
        (typeof obj.gif240_url === 'string' && obj.gif240_url.length > 0) ||
        (typeof obj.thumb240_url === 'string' && obj.thumb240_url.length > 0) ||
        (typeof obj.thumb_url === 'string' && obj.thumb_url.length > 0);
      for (const [k, v] of Object.entries(obj)) {
        if (policy === 'slots_list') {
          if (LAZY_SLOTS_LIST_KEYS.has(k)) continue;
          if (k === 'gif480_url' && hasListPreview) continue;
        }
        if (typeof v === 'string' && STUDIO_MEDIA_URL_RE.test(v)) {
          targets.push({ container: obj, key: k, url: v });
        } else if (v && typeof v === 'object') {
          collect(v, k);
        }
      }
    };

    const cloned = structuredClone(body);
    collect(cloned, null);

    if (targets.length === 0) return cloned;

    // Deduplicate unique URLs and hydrate with bounded concurrency pool of 6.
    const uniqueUrls = [...new Set(targets.map((t) => t.url))];
    const resolved = new Map<string, string>();
    let cursor = 0;

    const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, uniqueUrls.length) }, async () => {
      while (cursor < uniqueUrls.length) {
        const idx = cursor++;
        const url = uniqueUrls[idx];
        try {
          resolved.set(url, await this.hydrateMediaUrl(url));
        } catch {
          resolved.set(url, url);
        }
      }
    });
    await Promise.all(workers);

    for (const t of targets) {
      const next = resolved.get(t.url);
      if (next) {
        (t.container as Record<string | number, unknown>)[t.key] = next;
      }
    }
    return cloned;
  }
}
