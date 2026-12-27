import { DEFECT_CHIPS, REFINE_CHIPS } from '@sticker-foundry/protocol';
import type { I18nKey } from './index';

type TranslateFn = (key: I18nKey, vars?: Record<string, string | number>) => string;

const DEFECT_KEY_MAP = new Map<string, I18nKey>(
  DEFECT_CHIPS.map((code) => [code, `defect_${code}` as I18nKey]),
);

const REFINE_KEY_MAP = new Map<string, I18nKey>(
  REFINE_CHIPS.map((code) => [code, `refine_${code}` as I18nKey]),
);

/**
 * Resolves any protocol defect or refine chip code to a localized display label.
 * Never returns raw internal snake_case enum strings; unknown codes fall back to `s3ChipFallback`.
 */
export function formatChipLabel(code: string | null | undefined, t: TranslateFn): string {
  if (!code) return t('s3ChipFallback');
  const trimmed = code.trim();
  const defectKey = DEFECT_KEY_MAP.get(trimmed);
  if (defectKey) return t(defectKey);
  const refineKey = REFINE_KEY_MAP.get(trimmed);
  if (refineKey) return t(refineKey);
  return t('s3ChipFallback');
}

export function getChipI18nKey(code: string): I18nKey | null {
  return DEFECT_KEY_MAP.get(code) ?? REFINE_KEY_MAP.get(code) ?? null;
}
