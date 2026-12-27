import type { AlbumArtItem, AlbumSummary, AlbumValidation, StickerSlot } from './types';

export interface CopywriteSuggestions {
  pack_name: string[];
  one_line_intro: string[];
  detail_intro: string[];
  reward_prompt: string[];
}

const REQUIRED_ART_ROLE_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ['banner', 'banner_jpg'],
  ['cover'],
  ['icon'],
  ['reward_guide', 'tip'],
  ['reward_thanks', 'thanks'],
  ['avatar'],
];

/**
 * Extracts ordered slot IDs from either real Studio `album.items` (sorted by `position`)
 * or legacy/mock `album.slot_ids`.
 */
export function getAlbumSlotIds(album?: Pick<AlbumSummary, 'items' | 'slot_ids'> | null): string[] {
  if (!album) return [];
  if (Array.isArray(album.items) && album.items.length > 0) {
    return [...album.items]
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((it) => it.slot_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  }
  if (Array.isArray(album.slot_ids)) {
    return album.slot_ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
  }
  return [];
}

/**
 * Builds a map of slotId -> AlbumSummary for every slot already assigned to an album,
 * optionally excluding one album (e.g. the album currently being edited).
 */
export function getAssignedSlotAlbumMap(
  albums: AlbumSummary[],
  excludeAlbumId?: string | null,
): Map<string, AlbumSummary> {
  const map = new Map<string, AlbumSummary>();
  for (const alb of albums) {
    if (excludeAlbumId && alb.id === excludeAlbumId) continue;
    for (const sid of getAlbumSlotIds(alb)) {
      if (!map.has(sid)) {
        map.set(sid, alb);
      }
    }
  }
  return map;
}

/**
 * Auto-selects up to `count` sticker slot IDs that are NOT in any existing album
 * (and not already in `existingIds`). Prefers slots that already have a champion generated,
 * preserving natural ordinal order within each tier.
 */
export function pickUnassignedSlots(
  slots: StickerSlot[],
  albums: AlbumSummary[],
  count: number,
  existingIds: Iterable<string> = [],
): string[] {
  const limit = Math.max(0, Math.floor(count));
  if (limit === 0) return [];
  const assigned = getAssignedSlotAlbumMap(albums);
  const excluded = new Set(existingIds);

  const readyPool: StickerSlot[] = [];
  const draftPool: StickerSlot[] = [];
  for (const slot of slots) {
    if (assigned.has(slot.id) || excluded.has(slot.id)) continue;
    const hasChamp = Boolean(slot.champion_id || slot.champion_candidate_id || slot.champion?.id);
    if (hasChamp) readyPool.push(slot);
    else draftPool.push(slot);
  }

  return [...readyPool, ...draftPool].slice(0, limit).map((s) => s.id);
}

function normalizeStringList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((s, idx, arr) => s.length > 0 && arr.indexOf(s) === idx);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [raw.trim()];
  }
  return [];
}

/**
 * Normalizes real Studio `copywrite` LLM job result JSON into clean string arrays per field.
 */
export function normalizeCopywriteResult(raw: unknown): CopywriteSuggestions {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    pack_name: normalizeStringList(obj.pack_name),
    one_line_intro: normalizeStringList(obj.one_line_intro),
    detail_intro: normalizeStringList(obj.detail_intro),
    reward_prompt: normalizeStringList(obj.reward_prompt),
  };
}

export function countReadyArtRoles(artList: AlbumArtItem[]): number {
  const roles = new Set(artList.filter((a) => Boolean(a.url || a.ready)).map((a) => a.role));
  let count = 0;
  for (const group of REQUIRED_ART_ROLE_GROUPS) {
    if (group.some((r) => roles.has(r))) count += 1;
  }
  return count;
}

export function computeMetaValidationOk(
  album?: AlbumSummary | null,
  validation?: AlbumValidation | null,
): boolean {
  if (validation?.field_results && typeof validation.field_results === 'object') {
    const coreFields = ['pack_name', 'one_line_intro', 'detail_intro', 'designer_name', 'designer_bio'];
    for (const f of coreFields) {
      const fr = validation.field_results[f];
      if (fr && Array.isArray(fr.errors) && fr.errors.length > 0) return false;
    }
    return true;
  }
  if (typeof validation?.meta_ok === 'boolean') return validation.meta_ok;
  const meta = album?.meta;
  return Boolean(meta?.pack_name?.trim() && meta?.one_line_intro?.trim());
}
