import type { StickerSlot } from './types';

/**
 * Decoupled Slot Identity vs On-Sticker Text helpers:
 * - Slot Name (`meaning_word`): identifies the slot in lists, board, PK, and release metadata.
 * - On-Sticker Text (`caption`): text rendered directly onto the sticker artwork (may differ
 *   from Slot Name, or be empty `""` for textless pure-motion stickers).
 */
export function getSlotName(slot?: Pick<StickerSlot, 'meaning_word' | 'caption' | 'canon_key' | 'ordinal' | 'ord' | 'id'> | null): string {
  if (!slot) return '';
  const meaning = (slot.meaning_word ?? '').trim();
  if (meaning) return meaning;
  const caption = (slot.caption ?? '').trim();
  if (caption) return caption;
  const canon = (slot.canon_key ?? '').trim();
  if (canon) return canon;
  const ord = slot.ordinal ?? slot.ord;
  return ord !== undefined ? `#${String(ord).padStart(2, '0')}` : slot.id || '';
}

export function getSlotCaption(slot?: Pick<StickerSlot, 'caption'> | null): string {
  return (slot?.caption ?? '').trim();
}

export function isTextlessSlot(slot?: Pick<StickerSlot, 'caption'> | null): boolean {
  return getSlotCaption(slot).length === 0;
}

export function hasDistinctCaption(
  slot?: Pick<StickerSlot, 'meaning_word' | 'caption' | 'canon_key' | 'ordinal' | 'ord' | 'id'> | null,
): boolean {
  if (!slot) return false;
  const caption = getSlotCaption(slot);
  if (!caption) return false;
  return caption !== getSlotName(slot);
}
