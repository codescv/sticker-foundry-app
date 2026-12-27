/** Minimal redacted structured logger. Never pass tokens, HMAC keys, or pairing codes. */
export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

const REDACTED_KEYS = new Set([
  'token',
  'device_token',
  'engine_token',
  'authorization',
  'secret',
  'hmac',
  'code',
  'salt',
]);

function sanitizeFields(fields?: Record<string, unknown>): Record<string, unknown> {
  if (!fields) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (REDACTED_KEYS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = v.replace(/sfdt1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, 'sfdt1.[REDACTED]');
    } else {
      out[k] = v;
    }
  }
  return out;
}

function emit(severity: string, msg: string, fields?: Record<string, unknown>): void {
  const line = JSON.stringify({ severity, message: msg, ...sanitizeFields(fields) });
  if (severity === 'ERROR' || severity === 'WARNING') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

export const consoleLogger: Logger = {
  info: (m, f) => emit('INFO', m, f),
  warn: (m, f) => emit('WARNING', m, f),
  error: (m, f) => emit('ERROR', m, f),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
