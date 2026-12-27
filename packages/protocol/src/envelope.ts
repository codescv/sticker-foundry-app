import { z, type ZodTypeAny } from 'zod';
import { LIMITS, PROTOCOL_VERSION } from './constants';

export const EnvelopeSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.string().min(1).max(64),
    id: z.string().min(1).max(64),
    ts: z.number().finite(),
    seq: z.number().int().nonnegative().optional(),
    reply_to: z.string().min(1).max(64).optional(),
    device_id: z.string().min(1).max(64).optional(),
    payload: z.record(z.unknown()).default({}),
  })
  .passthrough();

export type Envelope<P = Record<string, unknown>, T extends string = string> = {
  v: typeof PROTOCOL_VERSION;
  type: T;
  id: string;
  ts: number;
  seq?: number;
  reply_to?: string;
  device_id?: string;
  payload: P;
};

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** Monotonic-ish ULID (26 chars, Crockford Base32). */
export function ulid(now: number = Date.now()): string {
  let time = '';
  let t = Math.floor(now);
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rnd = randomBytes(16);
  let rand = '';
  for (let i = 0; i < 16; i++) rand += CROCKFORD[rnd[i] % 32];
  return time + rand;
}

/** Prefixed ULID identifiers (`req_...`, `evt_...`, `thr_...`). */
export function newId(prefix = 'evt'): string {
  return `${prefix}_${ulid()}`;
}

export function nowTs(): number {
  return Date.now() / 1000;
}

export interface MakeEnvelopeOpts {
  id?: string;
  seq?: number;
  reply_to?: string;
  device_id?: string;
  ts?: number;
}

export function makeEnvelope<P extends Record<string, unknown>, T extends string>(
  type: T,
  payload: P,
  opts: MakeEnvelopeOpts = {},
): Envelope<P, T> {
  const env: Envelope<P, T> = {
    v: PROTOCOL_VERSION,
    type,
    id: opts.id ?? newId(type.startsWith('rpc.req') || type.startsWith('auth.') ? 'req' : 'evt'),
    ts: opts.ts ?? nowTs(),
    payload,
  };
  if (opts.seq !== undefined) env.seq = opts.seq;
  if (opts.reply_to !== undefined) env.reply_to = opts.reply_to;
  if (opts.device_id !== undefined) env.device_id = opts.device_id;
  return env;
}

export type ParseEnvelopeResult =
  | { ok: true; envelope: Envelope }
  | { ok: false; error: string };

/** Parse a raw JSON string or object into a structurally validated WS envelope. */
export function parseEnvelope(raw: string | unknown, maxBytes: number = LIMITS.CLIENT_MAX_FRAME_BYTES): ParseEnvelopeResult {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > maxBytes || new TextEncoder().encode(raw).byteLength > maxBytes) {
      return { ok: false, error: 'frame too large' };
    }
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'invalid json' };
    }
  }
  const res = EnvelopeSchema.safeParse(data);
  if (!res.success) {
    return { ok: false, error: res.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  return { ok: true, envelope: res.data as Envelope };
}

export type ValidatePayloadResult<T> = { ok: true; data: T } | { ok: false; error: string };

export function validatePayload<S extends Record<string, ZodTypeAny>, K extends keyof S>(
  schemas: S,
  type: K,
  payload: unknown,
): ValidatePayloadResult<z.infer<S[K]>> | null {
  const schema = schemas[type];
  if (!schema) return null;
  const res = schema.safeParse(payload);
  if (!res.success) {
    return { ok: false, error: res.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  return { ok: true, data: res.data };
}
