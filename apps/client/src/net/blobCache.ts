/**
 * Client-side content-addressed SHA-256 ObjectURL LRU cache.
 *
 * GCS V4 signed URLs rotate every 15 minutes, which defeats URL-keyed browser caching.
 * Extracting the content SHA-256 key from `/media/cas/<pid>/<sha>.<ext>` (or signed media paths)
 * lets us keep decoded blobs warm in RAM across rotating signed URLs without touching Web Storage.
 */
const MAX_ENTRIES = 120;
const CAS_KEY_RE = /\/media\/cas\/([^/]+)\/([0-9a-f]{16,64})(?:\.[A-Za-z0-9]+)?/i;
const GENERIC_SHA_RE = /([0-9a-f]{64})(?:\.[A-Za-z0-9]+)?/i;

interface CacheEntry {
  objectUrl: string;
  mime: string;
  bytes: number;
}

const lru = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<string>>();

export function extractMediaCacheKey(url: string): string {
  if (!url) return '';
  if (url.startsWith('data:') || url.startsWith('blob:')) return url;
  try {
    const u = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'https://localhost');
    const casMatch = CAS_KEY_RE.exec(u.pathname);
    if (casMatch) {
      return `cas:${casMatch[1]}:${casMatch[2].toLowerCase()}`;
    }
    const shaMatch = GENERIC_SHA_RE.exec(u.pathname);
    if (shaMatch) {
      return `sha:${shaMatch[1].toLowerCase()}`;
    }
    return `path:${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

function touch(key: string, entry: CacheEntry): void {
  lru.delete(key);
  lru.set(key, entry);
  while (lru.size > MAX_ENTRIES) {
    const oldestKey = lru.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = lru.get(oldestKey);
    lru.delete(oldestKey);
    if (evicted && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(evicted.objectUrl);
    }
  }
}

export async function getCachedObjectUrl(url: string): Promise<string> {
  if (!url) throw new Error('blobCache: empty URL');
  if (url.startsWith('data:') || url.startsWith('blob:')) return url;
  if (url.startsWith('/api/media/')) {
    throw new Error('blobCache: unhydrated studio-local media URL');
  }

  const key = extractMediaCacheKey(url);
  const existing = lru.get(key);
  if (existing) {
    touch(key, existing);
    return existing.objectUrl;
  }

  const pending = inflight.get(key);
  if (pending) return pending;

  const task = (async () => {
    const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (!res.ok) {
      throw new Error(`blobCache fetch failed (${res.status})`);
    }
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
      throw new Error('blobCache rejected non-media HTML response');
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    touch(key, { objectUrl, mime: blob.type || 'application/octet-stream', bytes: blob.size });
    return objectUrl;
  })();

  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}

export async function loadCachedImage(url: string): Promise<HTMLImageElement> {
  const objectUrl = await getCachedObjectUrl(url);
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image decode failed'));
    img.src = objectUrl;
  });
}

export function getBlobCacheSize(): number {
  return lru.size;
}

export function clearBlobCache(): void {
  for (const entry of lru.values()) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(entry.objectUrl);
    }
  }
  lru.clear();
  inflight.clear();
}
