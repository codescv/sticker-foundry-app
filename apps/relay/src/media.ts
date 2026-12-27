import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { Context } from 'hono';
import {
  CAS_ALLOWED_MIMES,
  CLIENT_UPLOAD_MIMES,
  EXPORT_ALLOWED_MIMES,
  MediaSignPutReqSchema,
  OBJECT_RE,
  type MediaSignGetRes,
  type MediaSignPutReq,
  type MediaSignPutRes,
} from '@sticker-foundry/protocol';

export interface SignedUrl {
  url: string;
  /** Unix seconds. */
  expires_at: number;
  /** Headers the uploader MUST send with the PUT. */
  headers?: Record<string, string>;
}

export interface MediaBackend {
  readonly kind: 'gcs' | 'local';
  signPut(object: string, mime: string, maxBytes: number): Promise<SignedUrl>;
  signGet(object: string): Promise<SignedUrl>;
  exists(object: string): Promise<boolean>;
  put(object: string, data: Buffer, mime: string): Promise<void>;
}

export interface MediaTtl {
  putTtlS: number;
  getTtlS: number;
}

export interface MediaLimits {
  clientMediaMaxBytes: number;
  casBlobMaxBytes: number;
  exportZipMaxBytes: number;
}

const MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/;

const EXT_TO_MIME: Readonly<Record<string, string>> = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  heic: 'image/heic',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  json: 'application/json',
  zip: 'application/zip',
  bin: 'application/octet-stream',
});

export function mimeForObject(object: string): string {
  const ext = path.extname(object).slice(1).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

export class MediaError extends Error {
  constructor(
    readonly status: 400 | 403 | 413 | 500,
    readonly code: 'BAD_REQUEST' | 'FORBIDDEN' | 'TOO_LARGE' | 'INTERNAL',
    message: string,
  ) {
    super(message);
  }
}

export class MediaService {
  constructor(
    readonly backend: MediaBackend,
    private readonly limits: MediaLimits,
  ) {}

  async signPut(caller: 'client' | 'engine', raw: unknown): Promise<MediaSignPutRes> {
    const parsed = MediaSignPutReqSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MediaError(400, 'BAD_REQUEST', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    const req: MediaSignPutReq = parsed.data;
    const mime = req.mime.trim().toLowerCase();
    if (!MIME_RE.test(mime)) throw new MediaError(400, 'BAD_REQUEST', 'invalid mime');

    if (req.purpose === 'ref' || req.purpose === 'annotation') {
      const ext = CLIENT_UPLOAD_MIMES[mime];
      if (!ext) {
        throw new MediaError(400, 'BAD_REQUEST', 'client upload mime must be image/png, image/jpeg, image/webp, or image/heic');
      }
      if (req.bytes > this.limits.clientMediaMaxBytes) {
        throw new MediaError(413, 'TOO_LARGE', `upload exceeds max ${this.limits.clientMediaMaxBytes} bytes`);
      }
      const object = `media/uploads/${randomUUID()}.${ext}`;
      const put = await this.backend.signPut(object, mime, this.limits.clientMediaMaxBytes);
      return {
        object,
        already_exists: false,
        put_url: put.url,
        headers: put.headers,
        expires_at: put.expires_at,
      };
    }

    if (caller !== 'engine') {
      throw new MediaError(403, 'FORBIDDEN', `purpose "${req.purpose}" is restricted to host bridge`);
    }

    if (req.purpose === 'cas_blob') {
      if (!req.project_id || !req.sha256) {
        throw new MediaError(400, 'BAD_REQUEST', 'cas_blob requires project_id and sha256');
      }
      const ext = CAS_ALLOWED_MIMES[mime];
      if (!ext) {
        throw new MediaError(400, 'BAD_REQUEST', `unsupported cas_blob mime: ${mime}`);
      }
      if (req.bytes > this.limits.casBlobMaxBytes) {
        throw new MediaError(413, 'TOO_LARGE', `cas_blob exceeds max ${this.limits.casBlobMaxBytes} bytes`);
      }
      const object = `media/cas/${req.project_id}/${req.sha256}.${ext}`;
      if (await this.backend.exists(object)) {
        const get = await this.backend.signGet(object);
        return {
          object,
          already_exists: true,
          get_url: get.url,
          get_expires_at: get.expires_at,
        };
      }
      const [put, get] = await Promise.all([
        this.backend.signPut(object, mime, this.limits.casBlobMaxBytes),
        this.backend.signGet(object),
      ]);
      return {
        object,
        already_exists: false,
        put_url: put.url,
        headers: put.headers,
        expires_at: put.expires_at,
        get_url: get.url,
        get_expires_at: get.expires_at,
      };
    }

    // export_zip
    if (!req.sha256) {
      throw new MediaError(400, 'BAD_REQUEST', 'export_zip requires sha256');
    }
    if (!EXPORT_ALLOWED_MIMES[mime]) {
      throw new MediaError(400, 'BAD_REQUEST', 'export_zip requires application/zip');
    }
    if (req.bytes > this.limits.exportZipMaxBytes) {
      throw new MediaError(413, 'TOO_LARGE', `export_zip exceeds max ${this.limits.exportZipMaxBytes} bytes`);
    }
    const object = `media/exports/${req.sha256}.zip`;
    if (await this.backend.exists(object)) {
      const get = await this.backend.signGet(object);
      return {
        object,
        already_exists: true,
        get_url: get.url,
        get_expires_at: get.expires_at,
      };
    }
    const [put, get] = await Promise.all([
      this.backend.signPut(object, mime, this.limits.exportZipMaxBytes),
      this.backend.signGet(object),
    ]);
    return {
      object,
      already_exists: false,
      put_url: put.url,
      headers: put.headers,
      expires_at: put.expires_at,
      get_url: get.url,
      get_expires_at: get.expires_at,
    };
  }

  async signGet(object: unknown): Promise<MediaSignGetRes> {
    if (typeof object !== 'string' || !OBJECT_RE.test(object)) {
      throw new MediaError(400, 'BAD_REQUEST', 'invalid media object');
    }
    const get = await this.backend.signGet(object);
    return {
      object,
      url: get.url,
      expires_at: get.expires_at,
    };
  }
}

// ───────────────────────────── GCS backend ─────────────────────────────

export interface GcsFileLike {
  getSignedUrl(cfg: Record<string, unknown>): Promise<[string]>;
  exists(): Promise<[boolean]>;
  save(data: Buffer, opts: Record<string, unknown>): Promise<void>;
}

export interface GcsBucketLike {
  file(name: string): GcsFileLike;
}

export class GcsMedia implements MediaBackend {
  readonly kind = 'gcs' as const;
  private bucketPromise: Promise<GcsBucketLike> | null = null;

  constructor(
    private readonly bucketName: string,
    private readonly ttl: MediaTtl,
    bucket?: GcsBucketLike,
  ) {
    if (bucket) this.bucketPromise = Promise.resolve(bucket);
  }

  private bucket(): Promise<GcsBucketLike> {
    this.bucketPromise ??= import('@google-cloud/storage').then(
      (m) => new m.Storage().bucket(this.bucketName) as unknown as GcsBucketLike,
    );
    this.bucketPromise.catch(() => {
      this.bucketPromise = null;
    });
    return this.bucketPromise;
  }

  async exists(object: string): Promise<boolean> {
    try {
      const [ok] = await (await this.bucket()).file(object).exists();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  async signPut(object: string, mime: string, maxBytes: number): Promise<SignedUrl> {
    const expiresMs = Date.now() + this.ttl.putTtlS * 1000;
    const range = `0,${maxBytes}`;
    const [url] = await (await this.bucket()).file(object).getSignedUrl({
      version: 'v4',
      action: 'write',
      expires: expiresMs,
      contentType: mime,
      extensionHeaders: { 'x-goog-content-length-range': range },
    });
    return {
      url,
      expires_at: Math.floor(expiresMs / 1000),
      headers: { 'Content-Type': mime, 'x-goog-content-length-range': range },
    };
  }

  async signGet(object: string): Promise<SignedUrl> {
    const expiresMs = Date.now() + this.ttl.getTtlS * 1000;
    const [url] = await (await this.bucket()).file(object).getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: expiresMs,
    });
    return { url, expires_at: Math.floor(expiresMs / 1000) };
  }

  async put(object: string, data: Buffer, mime: string): Promise<void> {
    await (await this.bucket()).file(object).save(data, { contentType: mime, resumable: false });
  }
}

// ───────────────────────────── Local disk backend (dev/E2E) ─────────────────────────────

export class LocalDiskMedia implements MediaBackend {
  readonly kind = 'local' as const;
  private readonly key: Buffer;

  constructor(
    readonly dir: string,
    secret: string,
    private readonly origin: () => string,
    private readonly ttl: MediaTtl,
  ) {
    this.key = createHmac('sha256', secret).update('sf-local-media-v1').digest();
  }

  private sig(method: 'PUT' | 'GET', object: string, exp: number, max: number, mime: string): string {
    return createHmac('sha256', this.key).update(`${method}\n${object}\n${exp}\n${max}\n${mime}`).digest('hex');
  }

  private url(method: 'PUT' | 'GET', object: string, ttlS: number, max = 0, mime = ''): SignedUrl {
    const exp = Math.floor(Date.now() / 1000) + ttlS;
    const q = new URLSearchParams({ exp: String(exp) });
    if (method === 'PUT') {
      q.set('max', String(max));
      q.set('mime', mime);
    }
    q.set('sig', this.sig(method, object, exp, max, mime));
    return { url: `${this.origin()}/local-media/${object}?${q.toString()}`, expires_at: exp };
  }

  async exists(object: string): Promise<boolean> {
    const file = await this.resolve(object, false);
    if (!file) return false;
    try {
      const st = await fsp.stat(file);
      return st.isFile();
    } catch {
      return false;
    }
  }

  async signPut(object: string, mime: string, maxBytes: number): Promise<SignedUrl> {
    const range = `0,${maxBytes}`;
    return {
      ...this.url('PUT', object, this.ttl.putTtlS, maxBytes, mime),
      headers: { 'Content-Type': mime, 'x-goog-content-length-range': range },
    };
  }

  async signGet(object: string): Promise<SignedUrl> {
    return this.url('GET', object, this.ttl.getTtlS);
  }

  verify(method: 'PUT' | 'GET', object: string, q: URLSearchParams): { ok: true; max: number; mime: string } | { ok: false } {
    const exp = Number(q.get('exp'));
    const sig = q.get('sig') ?? '';
    const max = method === 'PUT' ? Number(q.get('max')) : 0;
    const mime = method === 'PUT' ? (q.get('mime') ?? '') : '';
    if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) return { ok: false };
    if (method === 'PUT' && (!Number.isInteger(max) || max <= 0)) return { ok: false };
    if (!/^[0-9a-f]{64}$/.test(sig)) return { ok: false };
    const expected = Buffer.from(this.sig(method, object, exp, max, mime), 'hex');
    if (!timingSafeEqual(Buffer.from(sig, 'hex'), expected)) return { ok: false };
    return { ok: true, max, mime };
  }

  async resolve(object: string, forWrite: boolean): Promise<string | null> {
    if (!OBJECT_RE.test(object)) return null;
    await fsp.mkdir(this.dir, { recursive: true });
    const root = await fsp.realpath(this.dir);
    const target = path.resolve(root, object);
    if (!target.startsWith(root + path.sep)) return null;
    const parent = path.dirname(target);
    if (forWrite) await fsp.mkdir(parent, { recursive: true });
    let realParent: string;
    try {
      realParent = await fsp.realpath(parent);
    } catch {
      return null;
    }
    if (realParent !== root && !realParent.startsWith(root + path.sep)) return null;
    if (!forWrite) {
      try {
        const real = await fsp.realpath(target);
        if (!real.startsWith(root + path.sep)) return null;
        return real;
      } catch {
        return null;
      }
    }
    return path.join(realParent, path.basename(target));
  }

  async put(object: string, data: Buffer, mime: string): Promise<void> {
    const file = await this.resolve(object, true);
    if (!file) throw new MediaError(400, 'BAD_REQUEST', 'invalid object');
    await writeAtomic(file, data);
    await fsp.writeFile(`${file}.mime`, mime);
  }
}

async function writeAtomic(file: string, data: Buffer): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

function objectFromPath(pathname: string): string | null {
  const prefix = '/local-media/';
  if (!pathname.startsWith(prefix)) return null;
  const rawSegment = pathname.slice(prefix.length);
  if (/%2e|%2f|%5c|\\|\0/i.test(rawSegment)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').some((s) => s === '..' || s === '.')) {
    return null;
  }
  return OBJECT_RE.test(decoded) ? decoded : null;
}

export function localMediaHandler(media: LocalDiskMedia) {
  return async (c: Context): Promise<Response> => {
    const url = new URL(c.req.url);
    const rawPath = c.req.raw.url.replace(/^[a-z]+:\/\/[^/]+/i, '').split('?')[0];
    const object = objectFromPath(rawPath);
    if (!object) return c.json({ error: 'BAD_OBJECT' }, 400);
    const method = c.req.method === 'PUT' ? 'PUT' : 'GET';
    if (c.req.method !== 'PUT' && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      return c.json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    }
    const v = media.verify(method, object, url.searchParams);
    if (!v.ok) return c.json({ error: 'FORBIDDEN' }, 403);
    const file = await media.resolve(object, method === 'PUT');
    if (!file) return c.json({ error: method === 'PUT' ? 'BAD_OBJECT' : 'NOT_FOUND' }, method === 'PUT' ? 400 : 404);

    if (method === 'PUT') {
      const declared = Number(c.req.header('content-length') ?? NaN);
      if (Number.isFinite(declared) && declared > v.max) return c.json({ error: 'TOO_LARGE' }, 413);
      const body = c.req.raw.body;
      const chunks: Buffer[] = [];
      let total = 0;
      if (body) {
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > v.max) {
            await reader.cancel().catch(() => undefined);
            return c.json({ error: 'TOO_LARGE' }, 413);
          }
          chunks.push(Buffer.from(value));
        }
      }
      await writeAtomic(file, Buffer.concat(chunks));
      await fsp.writeFile(`${file}.mime`, v.mime || c.req.header('content-type') || mimeForObject(object));
      return c.body(null, 200);
    }

    let mime = mimeForObject(object);
    try {
      mime = (await fsp.readFile(`${file}.mime`, 'utf8')).trim() || mime;
    } catch {
      /* default */
    }
    if (!MIME_RE.test(mime)) mime = 'application/octet-stream';
    const data = await fsp.readFile(file);
    return new Response(c.req.method === 'HEAD' ? null : data, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(data.length),
        'Cache-Control': 'private, max-age=900',
      },
    });
  };
}
