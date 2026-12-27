import { describe, expect, it } from 'vitest';
import {
  AgentEmailReqSchema,
  CancelAgentThreadsReqSchema,
  CAS_OBJECT_RE,
  CLIENT_UPLOAD_OBJECT_RE,
  DEVICE_TOKEN_PREFIX,
  EXPORT_OBJECT_RE,
  OBJECT_RE,
  b64urlDecode,
  b64urlEncode,
  buildPairUri,
  decodeClaims,
  encodeClaims,
  makeEnvelope,
  parseEnvelope,
  parsePairUri,
  splitDeviceToken,
  validateMobilePatchBody,
} from './index';

describe('@sticker-foundry/protocol', () => {
  it('encodes, decodes, and splits sfdt1 device token claims with exp', () => {
    const claims = {
      device_id: 'dev_0123456789ABCDEFabcdef01',
      issued_at: 1_766_800_000,
      exp: 1_774_576_000,
      kind: 'pair' as const,
    };
    const body = encodeClaims(claims);
    expect(decodeClaims(body)).toEqual(claims);

    const token = `${DEVICE_TOKEN_PREFIX}.${b64urlEncode(new TextEncoder().encode(body))}.${b64urlEncode(new Uint8Array(32))}`;
    const split = splitDeviceToken(token);
    expect(split).not.toBeNull();
    expect(split?.claims).toEqual(claims);
    expect(b64urlDecode(split!.macB64).length).toBe(32);

    // Reject expired-at-issue (exp <= issued_at) and wrong prefixes/kinds
    expect(decodeClaims('dev_0123456789ABCDEFabcdef01|200|200|pair')).toBeNull();
    expect(decodeClaims('dev_0123456789ABCDEFabcdef01|200|300|google')).toBeNull();
    expect(splitDeviceToken(`other.${split!.bodyB64}.${split!.macB64}`)).toBeNull();
    expect(splitDeviceToken('a'.repeat(800))).toBeNull();
  });

  it('validates envelopes and rejects oversized frames', () => {
    const env = makeEnvelope('rpc.req', { method: 'GET', path: '/api/health' });
    const parsed = parseEnvelope(JSON.stringify(env));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.envelope.type).toBe('rpc.req');
      expect(parsed.envelope.v).toBe(1);
    }
    expect(parseEnvelope('{"v":1,"type":"ping","id":"x","ts":1}', 10).ok).toBe(false);
    expect(parseEnvelope('not json').ok).toBe(false);
  });

  it('enforces strict sfpair:// URI rules (HTTPS-only by default, no userinfo/paths)', () => {
    const uri = buildPairUri('https://relay.example.com', '123456');
    const ok = parsePairUri(uri);
    expect(ok).toEqual({
      ok: true,
      origin: 'https://relay.example.com',
      host: 'relay.example.com',
      code: '123456',
    });

    // HTTP rejected in prod mode, allowed only when allowHttp: true
    const httpUri = 'sfpair://pair?url=http%3A%2F%2F127.0.0.1%3A8080&code=654321';
    expect(parsePairUri(httpUri).ok).toBe(false);
    expect(parsePairUri(httpUri, { allowHttp: true })).toEqual({
      ok: true,
      origin: 'http://127.0.0.1:8080',
      host: '127.0.0.1:8080',
      code: '654321',
    });

    // Reject credentials, path, query, hash, non-6-digit code, wrong scheme
    expect(parsePairUri('sfpair://pair?url=https%3A%2F%2Fuser%3Apass%40relay.example.com&code=123456').ok).toBe(false);
    expect(parsePairUri('sfpair://pair?url=https%3A%2F%2Frelay.example.com%2Fsub&code=123456').ok).toBe(false);
    expect(parsePairUri('sfpair://pair?url=https%3A%2F%2Frelay.example.com%3Fx%3D1&code=123456').ok).toBe(false);
    expect(parsePairUri('sfpair://pair?url=https%3A%2F%2Frelay.example.com%23frag&code=123456').ok).toBe(false);
    expect(parsePairUri('sfpair://pair?url=https%3A%2F%2Frelay.example.com&code=12345').ok).toBe(false);
    expect(parsePairUri('https://pair?url=https%3A%2F%2Frelay.example.com&code=123456').ok).toBe(false);
  });

  it('enforces the 7 allowlisted patch pointers and hard bounds on mobile fork/preview', () => {
    const valid = validateMobilePatchBody(
      {
        entry_stage: 'assemble',
        label: 'Fine tune v2',
        patch_ops: [
          { op: 'replace', path: '/layout/extra_scale', value: 1.15 },
          { op: 'replace', path: '/layout/offset_480', value: [-20, 16] },
          { op: 'replace', path: '/caption/enabled', value: true },
          { op: 'replace', path: '/caption/text', value: 'Hi there!' },
          { op: 'replace', path: '/caption/y_480', value: 400 },
          { op: 'replace', path: '/caption/size_scale', value: 1.1 },
          { op: 'replace', path: '/caption/anim', value: 'bounce' },
        ],
      },
      { allowLabel: true },
    );
    expect(valid.ok).toBe(true);

    // Reject paid/non-assemble stages
    for (const stage of ['keyframe', 'video', 'matte', 'puppet', '']) {
      const r = validateMobilePatchBody({ entry_stage: stage });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('FORBIDDEN_STAGE');
    }

    // Reject disallowed ops, disallowed pointers, out-of-range bounds
    expect(validateMobilePatchBody({ patch_ops: [{ op: 'remove', path: '/caption/text', value: '' }] }).ok).toBe(false);
    expect(validateMobilePatchBody({ patch_ops: [{ op: 'replace', path: '/video/prompt', value: 'hack' }] }).ok).toBe(false);
    expect(validateMobilePatchBody({ patch_ops: [{ op: 'replace', path: '/layout/extra_scale', value: 2.0 }] }).ok).toBe(false);
    expect(validateMobilePatchBody({ patch_ops: [{ op: 'replace', path: '/layout/offset_480', value: [121, 0] }] }).ok).toBe(false);
    expect(validateMobilePatchBody({ patch_ops: [{ op: 'replace', path: '/caption/y_480', value: 100 }] }).ok).toBe(false);
    expect(validateMobilePatchBody({ patch_ops: [{ op: 'replace', path: '/caption/text', value: 'a\nb' }] }).ok).toBe(false);
    expect(validateMobilePatchBody({ patch_ops: [{ op: 'replace', path: '/caption/anim', value: 'explode' }] }).ok).toBe(false);
  });

  it('strictly separates client upload, CAS, and export object prefixes', () => {
    const upload = 'media/uploads/123e4567-e89b-12d3-a456-426614174000.png';
    const cas = `media/cas/proj_01/${'a'.repeat(64)}.gif`;
    const exp = `media/exports/${'b'.repeat(64)}.zip`;

    expect(CLIENT_UPLOAD_OBJECT_RE.test(upload)).toBe(true);
    expect(CLIENT_UPLOAD_OBJECT_RE.test(cas)).toBe(false);
    expect(CLIENT_UPLOAD_OBJECT_RE.test(exp)).toBe(false);

    expect(CAS_OBJECT_RE.test(cas)).toBe(true);
    expect(EXPORT_OBJECT_RE.test(exp)).toBe(true);

    expect(OBJECT_RE.test(upload)).toBe(true);
    expect(OBJECT_RE.test(cas)).toBe(true);
    expect(OBJECT_RE.test(exp)).toBe(true);
    expect(OBJECT_RE.test('media/uploads/../etc/passwd')).toBe(false);
  });

  it('validates batch_comments with apply_all, global note, and up to 200 slot_ids', () => {
    const manySlots = Array.from({ length: 80 }, (_, idx) => `slot_${String(idx + 1).padStart(3, '0')}`);
    const parsed = AgentEmailReqSchema.safeParse({
      project_id: 'proj_01',
      scope: 'batch_comments',
      slot_ids: manySlots,
      comment_ids: [],
      apply_all: true,
      note: 'Enlarge character by 10% across all stickers',
      include_current_asset: true,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.apply_all).toBe(true);
      expect(parsed.data.slot_ids).toHaveLength(80);
    }

    const cancelParsed = CancelAgentThreadsReqSchema.safeParse({
      project_id: 'proj_01',
      scope: 'slot',
      slot_ids: manySlots,
    });
    expect(cancelParsed.success).toBe(true);
  });
});
