import type { StickerSlot } from './types';

export interface IdeatedSlotProposal {
  canon_key?: string;
  caption?: string;
  meaning_word?: string;
  action?: string;
  motion?: string;
  mood?: string;
  start_desc?: string;
  end_edit?: string;
  concept?: {
    motion?: string;
    mood?: string;
    start_desc?: string;
    end_edit?: string;
    [key: string]: unknown;
  };
}

/** Normalizes a slot title/caption for duplicate comparison (strips punctuation, whitespace, case). */
export function normalizeSlotKey(raw: string | null | undefined): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s!！?？。.,，、~～\-_'"“”‘’()（）[\]【】]+/g, '');
}

/**
 * Filters AI-generated slot proposals to guarantee zero duplicates against existing project slots
 * AND within the returned batch, capping output to `maxCount`.
 */
export function dedupSlotProposals(
  proposals: readonly IdeatedSlotProposal[],
  existingSlots: readonly Pick<StickerSlot, 'meaning_word' | 'caption' | 'canon_key'>[],
  maxCount: number,
): Array<{
  canon_key?: string;
  caption: string;
  meaning_word: string;
  concept: {
    motion: string;
    mood?: string;
    start_desc?: string;
    end_edit?: string;
  };
}> {
  const seen = new Set<string>();
  for (const s of existingSlots) {
    const mw = normalizeSlotKey(s.meaning_word);
    const cap = normalizeSlotKey(s.caption);
    if (mw) seen.add(mw);
    if (cap) seen.add(cap);
  }

  const limit = Math.max(1, Math.min(24, Math.floor(maxCount) || 8));
  const out: Array<{
    canon_key?: string;
    caption: string;
    meaning_word: string;
    concept: {
      motion: string;
      mood?: string;
      start_desc?: string;
      end_edit?: string;
    };
  }> = [];

  for (const raw of proposals) {
    if (out.length >= limit) break;
    if (!raw || typeof raw !== 'object') continue;
    const rawCaption = String(raw.caption ?? '').trim();
    const rawName = String(raw.meaning_word ?? '').trim() || rawCaption;
    const nameKey = normalizeSlotKey(rawName);
    const capKey = normalizeSlotKey(rawCaption);
    if (!nameKey && !capKey) continue;
    if ((nameKey && seen.has(nameKey)) || (capKey && seen.has(capKey))) continue;
    if (nameKey) seen.add(nameKey);
    if (capKey) seen.add(capKey);

    const motion =
      String(raw.concept?.motion ?? raw.motion ?? raw.action ?? '').trim() || rawName || rawCaption;
    const mood = String(raw.concept?.mood ?? raw.mood ?? '').trim() || undefined;
    const startDesc = String(raw.concept?.start_desc ?? raw.start_desc ?? '').trim() || undefined;
    const endEdit = String(raw.concept?.end_edit ?? raw.end_edit ?? '').trim() || undefined;

    out.push({
      ...(raw.canon_key ? { canon_key: String(raw.canon_key).trim() } : {}),
      caption: rawCaption,
      meaning_word: rawName,
      concept: {
        motion,
        ...(mood ? { mood } : {}),
        ...(startDesc ? { start_desc: startDesc } : {}),
        ...(endEdit ? { end_edit: endEdit } : {}),
      },
    });
  }

  return out;
}
