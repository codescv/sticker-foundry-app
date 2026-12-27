import type { SlotComment, StickerSlot } from './types';

export type BatchCommentsDisabledReason =
  | null
  | 'no_slots'
  | 'need_feedback'
  | 'need_apply_all_for_global'
  | 'need_global_for_all';

export interface BatchCommentsPlan {
  trimmedGlobalComment: string;
  hasGlobalComment: boolean;
  commentedSlotIds: string[];
  allSlotIds: string[];
  targetSlotIds: string[];
  commentIds: string[];
  uncommentedTargetCount: number;
  canSubmit: boolean;
  disabledReason: BatchCommentsDisabledReason;
}

/**
 * Resolves the target slots, open comment IDs, and submission readiness for the
 * Board top-right batch revision modal, combining optional global comment text
 * and the "Modify all stickers (including uncommented)" toggle.
 */
export function resolveBatchCommentsPlan(input: {
  slots: ReadonlyArray<Pick<StickerSlot, 'id' | 'ordinal' | 'ord'>>;
  comments: ReadonlyArray<Pick<SlotComment, 'id' | 'slot_id'>>;
  globalComment: string;
  applyAll: boolean;
}): BatchCommentsPlan {
  const trimmedGlobalComment = input.globalComment.trim();
  const hasGlobalComment = trimmedGlobalComment.length > 0;

  const commentedSet = new Set<string>();
  const commentIds: string[] = [];
  const seenCommentIds = new Set<string>();
  for (const c of input.comments) {
    if (c.slot_id) commentedSet.add(c.slot_id);
    if (c.id && !seenCommentIds.has(c.id)) {
      seenCommentIds.add(c.id);
      commentIds.push(c.id);
    }
  }

  const orderedSlotIds: string[] = [];
  const seenSlotIds = new Set<string>();
  for (const s of input.slots) {
    if (s.id && !seenSlotIds.has(s.id)) {
      seenSlotIds.add(s.id);
      orderedSlotIds.push(s.id);
    }
  }
  for (const sid of commentedSet) {
    if (!seenSlotIds.has(sid)) {
      seenSlotIds.add(sid);
      orderedSlotIds.push(sid);
    }
  }

  const commentedSlotIds = orderedSlotIds.filter((sid) => commentedSet.has(sid));
  const allSlotIds = orderedSlotIds;
  const targetSlotIds = input.applyAll ? allSlotIds : commentedSlotIds;
  const uncommentedTargetCount = targetSlotIds.filter((sid) => !commentedSet.has(sid)).length;

  let disabledReason: BatchCommentsDisabledReason = null;
  if (allSlotIds.length === 0) {
    disabledReason = 'no_slots';
  } else if (targetSlotIds.length === 0) {
    disabledReason = hasGlobalComment ? 'need_apply_all_for_global' : 'need_feedback';
  } else if (input.applyAll && uncommentedTargetCount > 0 && !hasGlobalComment) {
    disabledReason = 'need_global_for_all';
  } else if (commentIds.length === 0 && !hasGlobalComment) {
    disabledReason = 'need_feedback';
  }

  return {
    trimmedGlobalComment,
    hasGlobalComment,
    commentedSlotIds,
    allSlotIds,
    targetSlotIds,
    commentIds,
    uncommentedTargetCount,
    canSubmit: disabledReason === null,
    disabledReason,
  };
}
