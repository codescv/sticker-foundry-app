/**
 * Mobile WYSIWYG patch allowlist, hard bounds, defect/refine chips, and intent tags.
 * Enforced identically on client (authoring) and bridge (`patchGuard`).
 */

export const ALLOWLISTED_PATCH_POINTERS = [
  '/layout/extra_scale',
  '/layout/offset_480',
  '/caption/enabled',
  '/caption/text',
  '/caption/y_480',
  '/caption/size_scale',
  '/caption/anim',
] as const;
export type AllowlistedPatchPointer = (typeof ALLOWLISTED_PATCH_POINTERS)[number];

export const ALLOWLISTED_PATCH_POINTER_SET: ReadonlySet<string> = new Set(ALLOWLISTED_PATCH_POINTERS);

export const CAPTION_ANIMS = ['pop_stagger', 'static', 'bounce'] as const;
export type CaptionAnim = (typeof CAPTION_ANIMS)[number];

export const PATCH_BOUNDS = Object.freeze({
  EXTRA_SCALE_MIN: 0.6,
  EXTRA_SCALE_MAX: 1.5,
  OFFSET_480_MIN: -120,
  OFFSET_480_MAX: 120,
  CAPTION_TEXT_MAX_CHARS: 40,
  CAPTION_Y_480_MIN: 240,
  CAPTION_Y_480_MAX: 470,
  CAPTION_SIZE_SCALE_MIN: 0.5,
  CAPTION_SIZE_SCALE_MAX: 1.8,
  MAX_PATCH_OPS: 16,
  FORK_LABEL_MAX_CHARS: 80,
});

export interface MobilePatchOp {
  op: 'replace' | 'add';
  path: AllowlistedPatchPointer;
  value: unknown;
}

export interface MobilePatchBody {
  entry_stage: 'assemble';
  label?: string;
  patch_ops?: MobilePatchOp[];
}

export type PatchValidationResult =
  | { ok: true; data: MobilePatchBody }
  | { ok: false; code: 'FORBIDDEN_STAGE' | 'INVALID_PATCH_OP'; message: string };

const CTRL_LINE_RE = /[\r\n\0]/;

export function validatePatchOp(raw: unknown): { ok: true; op: MobilePatchOp } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'patch op must be an object' };
  }
  const obj = raw as Record<string, unknown>;
  const op = obj.op;
  const ptr = obj.path;
  const val = obj.value;

  if (op !== 'replace' && op !== 'add') {
    return { ok: false, message: `disallowed patch op: ${String(op)}` };
  }
  if (typeof ptr !== 'string' || !ALLOWLISTED_PATCH_POINTER_SET.has(ptr)) {
    return { ok: false, message: `disallowed patch pointer: ${String(ptr)}` };
  }

  switch (ptr as AllowlistedPatchPointer) {
    case '/layout/extra_scale': {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < PATCH_BOUNDS.EXTRA_SCALE_MIN || val > PATCH_BOUNDS.EXTRA_SCALE_MAX) {
        return { ok: false, message: `/layout/extra_scale must be in [${PATCH_BOUNDS.EXTRA_SCALE_MIN}, ${PATCH_BOUNDS.EXTRA_SCALE_MAX}]` };
      }
      return { ok: true, op: { op, path: ptr as AllowlistedPatchPointer, value: val } };
    }
    case '/layout/offset_480': {
      if (
        !Array.isArray(val) ||
        val.length !== 2 ||
        !Number.isInteger(val[0]) ||
        !Number.isInteger(val[1]) ||
        val[0] < PATCH_BOUNDS.OFFSET_480_MIN ||
        val[0] > PATCH_BOUNDS.OFFSET_480_MAX ||
        val[1] < PATCH_BOUNDS.OFFSET_480_MIN ||
        val[1] > PATCH_BOUNDS.OFFSET_480_MAX
      ) {
        return {
          ok: false,
          message: `/layout/offset_480 must be [int, int] within [${PATCH_BOUNDS.OFFSET_480_MIN}, ${PATCH_BOUNDS.OFFSET_480_MAX}]`,
        };
      }
      return { ok: true, op: { op, path: ptr as AllowlistedPatchPointer, value: [val[0], val[1]] } };
    }
    case '/caption/enabled': {
      if (typeof val !== 'boolean') {
        return { ok: false, message: '/caption/enabled must be boolean' };
      }
      return { ok: true, op: { op, path: ptr as AllowlistedPatchPointer, value: val } };
    }
    case '/caption/text': {
      if (typeof val !== 'string' || val.length > PATCH_BOUNDS.CAPTION_TEXT_MAX_CHARS || CTRL_LINE_RE.test(val)) {
        return {
          ok: false,
          message: `/caption/text must be a single-line string <= ${PATCH_BOUNDS.CAPTION_TEXT_MAX_CHARS} chars without CR/LF/NUL`,
        };
      }
      return { ok: true, op: { op, path: ptr as AllowlistedPatchPointer, value: val } };
    }
    case '/caption/y_480': {
      if (typeof val !== 'number' || !Number.isInteger(val) || val < PATCH_BOUNDS.CAPTION_Y_480_MIN || val > PATCH_BOUNDS.CAPTION_Y_480_MAX) {
        return { ok: false, message: `/caption/y_480 must be an integer in [${PATCH_BOUNDS.CAPTION_Y_480_MIN}, ${PATCH_BOUNDS.CAPTION_Y_480_MAX}]` };
      }
      return { ok: true, op: { op, path: ptr as AllowlistedPatchPointer, value: val } };
    }
    case '/caption/size_scale': {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < PATCH_BOUNDS.CAPTION_SIZE_SCALE_MIN || val > PATCH_BOUNDS.CAPTION_SIZE_SCALE_MAX) {
        return {
          ok: false,
          message: `/caption/size_scale must be in [${PATCH_BOUNDS.CAPTION_SIZE_SCALE_MIN}, ${PATCH_BOUNDS.CAPTION_SIZE_SCALE_MAX}]`,
        };
      }
      return { ok: true, op: { op, path: ptr as AllowlistedPatchPointer, value: val } };
    }
    case '/caption/anim': {
      if (typeof val !== 'string' || !(CAPTION_ANIMS as readonly string[]).includes(val)) {
        return { ok: false, message: `/caption/anim must be one of ${CAPTION_ANIMS.join(', ')}` };
      }
      return { ok: true, op: { op, path: ptr as AllowlistedPatchPointer, value: val } };
    }
  }
}

/**
 * Validate a mobile `/fork` or `/preview` request payload against the 7-pointer allowlist
 * and hard `entry_stage === 'assemble'` lock.
 */
export function validateMobilePatchBody(raw: unknown, opts: { allowLabel?: boolean } = {}): PatchValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_PATCH_OP', message: 'body must be a JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.entry_stage !== undefined && obj.entry_stage !== 'assemble') {
    return {
      ok: false,
      code: 'FORBIDDEN_STAGE',
      message: `entry_stage "${String(obj.entry_stage)}" is forbidden from mobile; only "assemble" is allowed`,
    };
  }

  let cleanLabel: string | undefined;
  if (opts.allowLabel && obj.label !== undefined) {
    if (typeof obj.label !== 'string') {
      return { ok: false, code: 'INVALID_PATCH_OP', message: 'label must be a string' };
    }
    cleanLabel = obj.label.replace(/[\r\n\0]+/g, ' ').trim().slice(0, PATCH_BOUNDS.FORK_LABEL_MAX_CHARS);
  }

  let cleanOps: MobilePatchOp[] | undefined;
  if (obj.patch_ops !== undefined) {
    if (!Array.isArray(obj.patch_ops)) {
      return { ok: false, code: 'INVALID_PATCH_OP', message: 'patch_ops must be an array' };
    }
    if (obj.patch_ops.length > PATCH_BOUNDS.MAX_PATCH_OPS) {
      return { ok: false, code: 'INVALID_PATCH_OP', message: `patch_ops exceeds max length ${PATCH_BOUNDS.MAX_PATCH_OPS}` };
    }
    cleanOps = [];
    for (const item of obj.patch_ops) {
      const checked = validatePatchOp(item);
      if (!checked.ok) {
        return { ok: false, code: 'INVALID_PATCH_OP', message: checked.message };
      }
      cleanOps.push(checked.op);
    }
  }

  const out: MobilePatchBody = { entry_stage: 'assemble' };
  if (cleanLabel !== undefined) out.label = cleanLabel;
  if (cleanOps !== undefined) out.patch_ops = cleanOps;
  return { ok: true, data: out };
}

/** Allowlisted slot defect chips matching Studio's defect taxonomy. */
export const DEFECT_CHIPS = [
  'caption',
  'motion',
  'matte',
  'style',
  'caption_typo',
  'caption_size',
  'caption_pos',
  'too_fast',
  'too_slow',
  'loop_jump',
  'bad_frame',
  'motion_wrong',
  'morph_jitter',
  'use_puppet',
  'white_rim',
  'key_fringe',
  'crumbs',
  'pinholes',
  'bg_flicker',
  'v2v_clean_bg',
  'too_big_file',
  'too_small',
  'too_big',
  'off_center',
  'off_model',
  'pose_start',
  'pose_end',
  'prop_wrong',
  'edge_cut',
  'key_collision',
  'eyes_open',
  'face_pink',
  'caption_overlap',
  'head_crop',
] as const;
export type DefectChip = (typeof DEFECT_CHIPS)[number];

/** Allowlisted master studio refine chips. */
export const REFINE_CHIPS = [
  'cleaner_outline',
  'cuter',
  'simplify',
  'brighter_palette',
  'bolder_silhouette',
  'expressive_face',
  'fix_anatomy',
  'clean_chroma_edge',
  'dynamic_pose',
  'surprise_me',
] as const;
export type RefineChip = (typeof REFINE_CHIPS)[number];

/** Allowlisted high-level UI intent tags for Screen 05 Email Feedback. */
export const INTENT_TAGS = [
  'clean_edge',
  'fix_anatomy',
  'improve_motion',
  'fix_loop',
  'adjust_caption',
  'match_style',
  'redraw_keyframe',
  'refine_expression',
  'simplify_details',
  'brighter_palette',
  'fix_cropping',
  'reduce_file_size',
] as const;
export type IntentTag = (typeof INTENT_TAGS)[number];
