import { validateMobilePatchBody, type MobilePatchBody } from '@sticker-foundry/protocol';

export type GuardPatchResult =
  | { ok: true; body: MobilePatchBody }
  | { ok: false; status: 400; code: 'FORBIDDEN_STAGE' | 'INVALID_PATCH_OP'; message: string };

/**
 * Enforce strict mobile fork/preview policy before forwarding to Studio:
 * - `entry_stage` MUST be omitted or strictly `'assemble'` (`400 FORBIDDEN_STAGE` otherwise)
 * - `patch_ops` strictly within the 7 allowlisted pointers and hard numeric/string bounds
 * - Strips all unvalidated keys
 */
export function guardMobilePatchBody(kind: 'fork' | 'preview', rawBody: unknown): GuardPatchResult {
  const res = validateMobilePatchBody(rawBody ?? {}, { allowLabel: kind === 'fork' });
  if (!res.ok) {
    return { ok: false, status: 400, code: res.code, message: res.message };
  }
  return { ok: true, body: res.data };
}
