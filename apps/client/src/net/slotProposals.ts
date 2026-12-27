import type { StickerSlot } from './types';

export interface IdeatedSlotProposal {
  canon_key?: string;
  group_label?: string;
  caption?: string;
  meaning_word?: string;
  alt_meaning_word?: string;
  action?: string;
  motion?: string;
  mood?: string;
  start_desc?: string;
  end_edit?: string;
  concept?: {
    intent?: string;
    emotion?: string;
    action?: string;
    motion?: string;
    mood?: string;
    start_desc?: string;
    end_edit?: string;
    props?: string[];
    key_hint?: string;
    mode_hint?: string;
    scale_mode?: string;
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
  group_label?: string;
  caption: string;
  meaning_word: string;
  alt_meaning_word?: string;
  concept: {
    intent?: string;
    emotion?: string;
    action?: string;
    motion: string;
    mood?: string;
    start_desc: string;
    end_edit: string;
    props?: string[];
    key_hint?: string;
    mode_hint?: string;
    scale_mode?: string;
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
    group_label?: string;
    caption: string;
    meaning_word: string;
    alt_meaning_word?: string;
    concept: {
      intent?: string;
      emotion?: string;
      action?: string;
      motion: string;
      mood?: string;
      start_desc: string;
      end_edit: string;
      props?: string[];
      key_hint?: string;
      mode_hint?: string;
      scale_mode?: string;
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
      String(raw.concept?.motion ?? raw.motion ?? raw.action ?? raw.concept?.action ?? '').trim() ||
      rawName ||
      rawCaption;
    const mood = String(raw.concept?.mood ?? raw.mood ?? '').trim() || undefined;
    const intent = String(raw.concept?.intent ?? '').trim() || undefined;
    const emotion = String(raw.concept?.emotion ?? '').trim() || undefined;
    const action = String(raw.concept?.action ?? raw.action ?? '').trim() || undefined;
    const startDesc = String(raw.concept?.start_desc ?? raw.start_desc ?? '').trim() || motion;
    const endEdit = String(raw.concept?.end_edit ?? raw.end_edit ?? '').trim() || motion;
    const props = Array.isArray(raw.concept?.props)
      ? raw.concept.props.map((p) => String(p).trim()).filter(Boolean)
      : undefined;
    const keyHint = String(raw.concept?.key_hint ?? '').trim() || undefined;
    const modeHint = String(raw.concept?.mode_hint ?? '').trim() || undefined;
    const scaleMode = String(raw.concept?.scale_mode ?? '').trim() || undefined;
    const groupLabel = String(raw.group_label ?? '').trim() || undefined;
    const altMeaning = String(raw.alt_meaning_word ?? '').trim() || undefined;

    out.push({
      ...(raw.canon_key ? { canon_key: String(raw.canon_key).trim() } : {}),
      ...(groupLabel ? { group_label: groupLabel } : {}),
      caption: rawCaption,
      meaning_word: rawName,
      ...(altMeaning ? { alt_meaning_word: altMeaning } : {}),
      concept: {
        ...(intent ? { intent } : {}),
        ...(emotion ? { emotion } : {}),
        ...(action ? { action } : {}),
        motion,
        ...(mood ? { mood } : {}),
        start_desc: startDesc,
        end_edit: endEdit,
        ...(props && props.length ? { props } : {}),
        ...(keyHint ? { key_hint: keyHint } : {}),
        ...(modeHint ? { mode_hint: modeHint } : {}),
        ...(scaleMode ? { scale_mode: scaleMode } : {}),
      },
    });
  }

  return out;
}
