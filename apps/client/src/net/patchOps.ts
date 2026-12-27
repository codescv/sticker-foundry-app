import {
  ALLOWLISTED_PATCH_POINTERS,
  CAPTION_ANIMS,
  PATCH_BOUNDS,
  type CaptionAnim,
} from '@sticker-foundry/protocol';
import type {
  FineTuneRecipe,
  ForkRequestBody,
  Rfc6902PatchOp,
  SlotCandidate,
} from './types';

export { ALLOWLISTED_PATCH_POINTERS };

export const RECIPE_BOUNDS = {
  EXTRA_SCALE_MIN: PATCH_BOUNDS.EXTRA_SCALE_MIN,
  EXTRA_SCALE_MAX: PATCH_BOUNDS.EXTRA_SCALE_MAX,
  OFFSET_MIN: PATCH_BOUNDS.OFFSET_480_MIN,
  OFFSET_MAX: PATCH_BOUNDS.OFFSET_480_MAX,
  CAPTION_MAX_LEN: PATCH_BOUNDS.CAPTION_TEXT_MAX_CHARS,
  CAPTION_Y_MIN: PATCH_BOUNDS.CAPTION_Y_480_MIN,
  CAPTION_Y_MAX: PATCH_BOUNDS.CAPTION_Y_480_MAX,
  CAPTION_SIZE_MIN: PATCH_BOUNDS.CAPTION_SIZE_SCALE_MIN,
  CAPTION_SIZE_MAX: PATCH_BOUNDS.CAPTION_SIZE_SCALE_MAX,
  VALID_ANIMS: CAPTION_ANIMS,
} as const;

export const DEFAULT_RECIPE: FineTuneRecipe = {
  extra_scale: 1.0,
  offset_480: [0, 0],
  caption_enabled: true,
  caption_text: '',
  caption_y_480: 416,
  caption_size_scale: 1.0,
  caption_anim: 'pop_stagger',
};

export function clampNum(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

export function sanitizeCaptionText(raw: string): string {
  return raw.replace(/[\r\n\0]+/g, ' ').slice(0, RECIPE_BOUNDS.CAPTION_MAX_LEN);
}

export function normalizeRecipe(
  raw?: SlotCandidate['recipe'],
  fallbackCaption = '',
): FineTuneRecipe {
  const extraScale = clampNum(
    Number(raw?.layout?.extra_scale ?? DEFAULT_RECIPE.extra_scale),
    RECIPE_BOUNDS.EXTRA_SCALE_MIN,
    RECIPE_BOUNDS.EXTRA_SCALE_MAX,
  );
  const rawOff = raw?.layout?.offset_480;
  const offX = Math.round(
    clampNum(Number(rawOff?.[0] ?? 0), RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX),
  );
  const offY = Math.round(
    clampNum(Number(rawOff?.[1] ?? 0), RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX),
  );
  const text = sanitizeCaptionText(
    typeof raw?.caption?.text === 'string' ? raw.caption.text : fallbackCaption,
  );
  const enabled =
    typeof raw?.caption?.enabled === 'boolean'
      ? raw.caption.enabled
      : text.trim().length > 0
        ? DEFAULT_RECIPE.caption_enabled
        : false;
  const y480 = Math.round(
    clampNum(
      Number(raw?.caption?.y_480 ?? DEFAULT_RECIPE.caption_y_480),
      RECIPE_BOUNDS.CAPTION_Y_MIN,
      RECIPE_BOUNDS.CAPTION_Y_MAX,
    ),
  );
  const sizeScale = clampNum(
    Number(raw?.caption?.size_scale ?? DEFAULT_RECIPE.caption_size_scale),
    RECIPE_BOUNDS.CAPTION_SIZE_MIN,
    RECIPE_BOUNDS.CAPTION_SIZE_MAX,
  );
  const animRaw = raw?.caption?.anim;
  const anim: CaptionAnim = (RECIPE_BOUNDS.VALID_ANIMS as readonly string[]).includes(String(animRaw))
    ? (animRaw as CaptionAnim)
    : DEFAULT_RECIPE.caption_anim;

  return {
    extra_scale: Math.round(extraScale * 1000) / 1000,
    offset_480: [offX, offY],
    caption_enabled: enabled,
    caption_text: text,
    caption_y_480: y480,
    caption_size_scale: Math.round(sizeScale * 1000) / 1000,
    caption_anim: anim,
  };
}

/**
 * Emits minimal RFC 6902 patch ops strictly within the 7 allowlisted mobile pointers
 * and hard server bounds from `@sticker-foundry/protocol`.
 */
export function buildCanvasPatchOps(
  base: FineTuneRecipe,
  draft: FineTuneRecipe,
): Rfc6902PatchOp[] {
  const ops: Rfc6902PatchOp[] = [];

  const nextScale =
    Math.round(
      clampNum(draft.extra_scale, RECIPE_BOUNDS.EXTRA_SCALE_MIN, RECIPE_BOUNDS.EXTRA_SCALE_MAX) *
        1000,
    ) / 1000;
  if (Math.abs(nextScale - base.extra_scale) > 0.0005) {
    ops.push({ op: 'replace', path: '/layout/extra_scale', value: nextScale });
  }

  const nextX = Math.round(
    clampNum(draft.offset_480[0], RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX),
  );
  const nextY = Math.round(
    clampNum(draft.offset_480[1], RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX),
  );
  if (nextX !== base.offset_480[0] || nextY !== base.offset_480[1]) {
    ops.push({ op: 'replace', path: '/layout/offset_480', value: [nextX, nextY] });
  }

  if (draft.caption_enabled !== base.caption_enabled) {
    ops.push({ op: 'replace', path: '/caption/enabled', value: Boolean(draft.caption_enabled) });
  }

  const nextText = sanitizeCaptionText(draft.caption_text);
  if (nextText !== base.caption_text) {
    ops.push({ op: 'replace', path: '/caption/text', value: nextText });
  }

  const nextCapY = Math.round(
    clampNum(draft.caption_y_480, RECIPE_BOUNDS.CAPTION_Y_MIN, RECIPE_BOUNDS.CAPTION_Y_MAX),
  );
  if (nextCapY !== base.caption_y_480) {
    ops.push({ op: 'replace', path: '/caption/y_480', value: nextCapY });
  }

  const nextSize =
    Math.round(
      clampNum(
        draft.caption_size_scale,
        RECIPE_BOUNDS.CAPTION_SIZE_MIN,
        RECIPE_BOUNDS.CAPTION_SIZE_MAX,
      ) * 1000,
    ) / 1000;
  if (Math.abs(nextSize - base.caption_size_scale) > 0.0005) {
    ops.push({ op: 'replace', path: '/caption/size_scale', value: nextSize });
  }

  if (
    draft.caption_anim !== base.caption_anim &&
    (RECIPE_BOUNDS.VALID_ANIMS as readonly string[]).includes(draft.caption_anim)
  ) {
    ops.push({ op: 'replace', path: '/caption/anim', value: draft.caption_anim });
  }

  return ops;
}

export function isCaptionDirty(base: FineTuneRecipe, draft: FineTuneRecipe): boolean {
  return (
    base.caption_enabled !== draft.caption_enabled ||
    base.caption_text !== sanitizeCaptionText(draft.caption_text) ||
    base.caption_y_480 !== Math.round(draft.caption_y_480) ||
    Math.abs(base.caption_size_scale - draft.caption_size_scale) > 0.001 ||
    base.caption_anim !== draft.caption_anim
  );
}

export function buildForkPayload(
  base: FineTuneRecipe,
  draft: FineTuneRecipe,
  label?: string,
): ForkRequestBody {
  const safeLabel = label ? label.replace(/[\r\n\0]+/g, ' ').trim().slice(0, PATCH_BOUNDS.FORK_LABEL_MAX_CHARS) : undefined;
  return {
    entry_stage: 'assemble',
    ...(safeLabel ? { label: safeLabel } : {}),
    patch_ops: buildCanvasPatchOps(base, draft),
  };
}
