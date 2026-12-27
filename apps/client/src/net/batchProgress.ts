import type { AgentEmailThread, BatchSummary, SlotCandidate, StickerSlot } from './types';

const TERMINAL_BATCH_STATES = new Set([
  'succeeded',
  'completed',
  'done',
  'partial',
  'failed',
  'cancelled',
]);

const ACTIVE_JOB_COUNT_KEYS = ['waiting', 'queued', 'running', 'gated', 'needs_consent'] as const;

const ACTIVE_JOB_STATES = new Set(['waiting', 'queued', 'running', 'gated', 'needs_consent']);

export type BoardSlotKind = 'ready' | 'gen' | 'failed' | 'draft';

export const BOARD_STAGE_ORDER = ['keyframe', 'video', 'matte', 'assemble'] as const;

export function hasReadyStickerAsset(slot: StickerSlot): boolean {
  const champ = slot.champion;
  const latest = slot.latest_candidate;
  return Boolean(
    champ?.gif240_url ||
      champ?.thumb240_url ||
      champ?.thumb_url ||
      champ?.gif480_url ||
      champ?.status === 'ready' ||
      (latest &&
        (latest.status === 'ready' ||
          latest.gif240_url ||
          latest.thumb240_url ||
          latest.thumb_url ||
          latest.gif480_url)) ||
      slot.gif240_url ||
      slot.thumb240_url ||
      slot.gif480_url ||
      slot.nocap_url,
  );
}

/**
 * Classifies a Board slot purely by generation lifecycle (without heuristic QA verdicts):
 * - `'gen'` when an active job, `'building'` candidate, or pending Agent task (without ready asset) is running.
 * - `'failed'` when generation failed without producing a ready asset.
 * - `'draft'` when untouched (`'idea'`/`'draft'`) with zero ready candidates.
 * - `'ready'` whenever a ready sticker asset exists.
 */
export function resolveBoardSlotStatus(
  slot: StickerSlot,
  pendingAgentSlotIds?: ReadonlySet<string> | null,
): BoardSlotKind {
  const activeJobState = (slot.active_job?.state || '').trim().toLowerCase();
  const slotStatus = (slot.status || '').trim().toLowerCase();
  const slotState = (slot.state || '').trim().toLowerCase();
  const latestStatus = (slot.latest_candidate?.status || slot.latest_candidate?.state || '')
    .trim()
    .toLowerCase();
  const champStatus = (slot.champion?.status || slot.champion?.state || '').trim().toLowerCase();
  const hasReady = hasReadyStickerAsset(slot);
  const agentPending = Boolean(pendingAgentSlotIds?.has(slot.id));

  if (
    ACTIVE_JOB_STATES.has(activeJobState) ||
    slotState === 'queued' ||
    slotState === 'running' ||
    slotState === 'building' ||
    slotStatus === 'queued' ||
    slotStatus === 'running' ||
    slotStatus === 'building' ||
    latestStatus === 'building' ||
    champStatus === 'building' ||
    (slotStatus === 'in_progress' && latestStatus !== 'failed' && !hasReady) ||
    (agentPending && !hasReady)
  ) {
    return 'gen';
  }

  if (!hasReady) {
    if (slotStatus === 'failed' || latestStatus === 'failed' || champStatus === 'failed') {
      return 'failed';
    }
    return 'draft';
  }

  return 'ready';
}

export function resolveSlotStageKey(
  slot: Pick<StickerSlot, 'stage' | 'active_job'>,
): 'keyframe' | 'video' | 'matte' | 'assemble' {
  const raw = (slot.active_job?.kind || slot.stage || '').trim().toLowerCase();
  if (raw.includes('vid') || raw.includes('motion') || raw === 'pad') return 'video';
  if (raw.includes('mat') || raw.includes('chroma') || raw === 'inspect' || raw === 'puppet') return 'matte';
  if (raw.includes('assemble') || raw.includes('derive') || raw.includes('audit') || raw.includes('qa')) {
    return 'assemble';
  }
  return 'keyframe';
}

export function resolveSlotProgressPct(
  slot: Pick<StickerSlot, 'progress' | 'stage' | 'active_job'>,
): number {
  const jobKind = (slot.active_job?.kind || slot.stage || '').trim().toLowerCase();
  const rawProg = slot.active_job?.progress ?? slot.progress;
  if (typeof rawProg === 'number' && Number.isFinite(rawProg) && rawProg > 0) {
    const normalized = rawProg <= 1 ? rawProg * 100 : rawProg;
    return Math.max(5, Math.min(99, Math.round(normalized)));
  }
  if (jobKind === 'kf_start') return 15;
  if (jobKind === 'kf_measure') return 28;
  if (jobKind === 'kf_end') return 38;
  if (jobKind === 'pad' || jobKind === 'video_i2v' || jobKind === 'video_v2v') return 58;
  if (jobKind === 'inspect' || jobKind === 'matte' || jobKind === 'puppet') return 78;
  if (jobKind === 'assemble' || jobKind === 'derive' || jobKind === 'audit') return 92;
  return 12;
}

/**
 * Board progress banner tracks sticker generation batches only,
 * never Character tab master runs (`master`, `master_ideate`, `master_refine`).
 */
export function isBoardBatch(batch: Pick<BatchSummary, 'kind'>): boolean {
  const kind = (batch.kind || '').trim().toLowerCase();
  if (!kind) return true;
  return !kind.startsWith('master');
}

/**
 * Recognizes all terminal batch states from real Studio (`succeeded`, `partial`, `failed`, `cancelled`)
 * as well as legacy/mock aliases (`completed`, `done`) and zero-active job_counts.
 */
export function isBatchCompleted(batch: Pick<BatchSummary, 'state' | 'job_counts'>): boolean {
  const state = (batch.state || '').trim().toLowerCase();
  if (TERMINAL_BATCH_STATES.has(state)) return true;
  const jc = batch.job_counts;
  if (jc) {
    const total = Object.values(jc).reduce((acc, n) => acc + (Number.isFinite(n) ? n : 0), 0);
    if (total > 0) {
      const active = ACTIVE_JOB_COUNT_KEYS.reduce((acc, key) => acc + (jc[key] ?? 0), 0);
      if (active === 0) return true;
    }
  }
  return false;
}

/**
 * Returns 4 when batch is completed (all 4 stages done), otherwise 0..3 for active stage.
 * Avoids falsely sticking on index 3 ('assemble') when Studio omits `batch.stage`.
 */
export function resolveBatchStageIndex(
  batch: Pick<BatchSummary, 'stage' | 'state' | 'job_counts'>,
  slots: Array<Pick<StickerSlot, 'status' | 'state' | 'stage' | 'active_job'>>,
): number {
  if (isBatchCompleted(batch)) return BOARD_STAGE_ORDER.length;
  if (batch.stage) {
    const rawStage = batch.stage.trim().toLowerCase();
    const normalized =
      rawStage === 'qa' || rawStage === 'audit' || rawStage === 'derive' ? 'assemble' : rawStage;
    const idx = BOARD_STAGE_ORDER.indexOf(normalized as (typeof BOARD_STAGE_ORDER)[number]);
    if (idx >= 0) return idx;
  }
  let earliest: number = BOARD_STAGE_ORDER.length;
  for (const s of slots) {
    const st = (s.active_job?.state || s.state || s.status || '').trim().toLowerCase();
    if (st !== 'queued' && st !== 'running' && st !== 'building' && st !== 'in_progress' && st !== 'waiting') {
      continue;
    }
    const stage = (s.active_job?.kind || s.stage || '').trim().toLowerCase();
    if (stage.includes('kf') || stage.includes('keyframe')) earliest = Math.min(earliest, 0);
    else if (stage.includes('vid') || stage.includes('motion') || stage === 'pad') earliest = Math.min(earliest, 1);
    else if (stage.includes('mat') || stage.includes('chroma') || stage === 'inspect' || stage === 'puppet') {
      earliest = Math.min(earliest, 2);
    } else if (stage.includes('assemble') || stage.includes('derive') || stage.includes('audit') || stage.includes('qa')) {
      earliest = Math.min(earliest, 3);
    }
  }
  return earliest < BOARD_STAGE_ORDER.length ? earliest : 0;
}

/**
 * Returns true if the URL is directly fetchable by the mobile client (not a host-local `/api/media/...` path
 * left unhydrated by the bridge's `slots_list` policy).
 */
export function isHydratedMediaUrl(url?: string | null): url is string {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/api/media/')) return false;
  return true;
}

/**
 * Chooses the highest-resolution hydrated live animated GIF preview URL available for a sticker.
 * Skips unhydrated Studio-local `/api/media/...` paths so Fine-Tune immediately renders the
 * hydrated 240px animated GIF from RAM cache and upgrades to 480px GIF once `getCandidate` returns.
 */
export function resolveGifPreviewUrl(
  candidate?: Pick<SlotCandidate, 'gif480_url' | 'gif240_url' | 'thumb240_url' | 'thumb_url' | 'nocap_url'> | null,
  slot?: Pick<StickerSlot, 'gif480_url' | 'gif240_url' | 'thumb240_url' | 'nocap_url'> | null,
): string | undefined {
  const candidates = [
    candidate?.gif480_url,
    slot?.gif480_url,
    candidate?.gif240_url,
    slot?.gif240_url,
    candidate?.thumb240_url,
    candidate?.thumb_url,
    slot?.thumb240_url,
    candidate?.nocap_url,
    slot?.nocap_url,
  ];
  for (const url of candidates) {
    if (isHydratedMediaUrl(url)) return url;
  }
  return undefined;
}

/**
 * Returns the slot's explicitly adopted champion candidate ID (never falling back to an unadopted
 * `latest_candidate` or `awaiting_picks` entry).
 */
export function getAdoptedChampionId(
  slot?: Pick<StickerSlot, 'champion_id' | 'champion_candidate_id' | 'champion'> | null,
): string | null {
  if (!slot) return null;
  const raw = slot.champion_id || slot.champion_candidate_id || slot.champion?.id || null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

/**
 * Returns true ONLY when a replied slot Agent thread still represents an unadopted challenger
 * candidate waiting for user review/adoption.
 *
 * Returns false once the candidate has been adopted as champion (e.g. automatic first-time adoption
 * or manual Version PK adoption), superseded by a newer champion, decided in PK, rejected, or deleted.
 */
export function isPendingAdoptionThread(
  thread: Pick<AgentEmailThread, 'scope' | 'status' | 'slot_id' | 'new_candidate_id' | 'new_seq' | 'resolution'>,
  slot?: Pick<
    StickerSlot,
    'id' | 'champion_id' | 'champion_candidate_id' | 'champion' | 'latest_candidate' | 'candidate_count' | 'candidates'
  > | null,
): boolean {
  if (thread.scope !== 'slot' || thread.status !== 'replied') return false;
  if (!thread.slot_id || !thread.new_candidate_id) return false;
  if (!slot || slot.id !== thread.slot_id) return false;

  // Authoritative resolution computed by Bridge against live Studio DB (adopted / resolved / missing).
  if (thread.resolution && thread.resolution !== 'pending_adoption') {
    return false;
  }

  const adoptedId = getAdoptedChampionId(slot);
  if (adoptedId && thread.new_candidate_id === adoptedId) {
    return false;
  }

  // If the current adopted champion is already at or newer than the thread's candidate, never show "pending adoption".
  if (
    typeof slot.champion?.seq === 'number' &&
    typeof thread.new_seq === 'number' &&
    slot.champion.seq >= thread.new_seq
  ) {
    return false;
  }

  // If the full candidates list is present, verify the thread's candidate still exists and is neither champion nor rejected.
  if (Array.isArray(slot.candidates)) {
    const match = slot.candidates.find((c) => c.id === thread.new_candidate_id);
    if (!match) return false;
    if (match.is_champion) return false;
    const st = (match.status || match.state || '').trim().toLowerCase();
    if (st === 'rejected') return false;
  }

  // When candidate count is explicitly known and <= 1 with an adopted champion, the only candidate IS the champion.
  const hasExplicitCount = typeof slot.candidate_count === 'number' || Array.isArray(slot.candidates);
  const candCount = Math.max(slot.candidate_count ?? 0, slot.candidates?.length ?? 0);
  if (hasExplicitCount) {
    if (candCount <= 0) return false;
    if (candCount <= 1 && Boolean(adoptedId)) return false;
  }

  // If the highest remaining candidate seq is older than thread.new_seq, the delivered candidate was deleted.
  if (
    typeof slot.latest_candidate?.seq === 'number' &&
    typeof thread.new_seq === 'number' &&
    slot.latest_candidate.seq < thread.new_seq
  ) {
    return false;
  }

  if (slot.latest_candidate?.id === thread.new_candidate_id) {
    const latestSt = (slot.latest_candidate.status || slot.latest_candidate.state || '').trim().toLowerCase();
    if (latestSt === 'rejected') return false;
  }

  return true;
}

export interface SlotChallengerState {
  adoptedChampionId: string | null;
  pendingThread: AgentEmailThread | null;
  hasMultiVersions: boolean;
  showPkAction: boolean;
  versionCount: number;
}

/**
 * Resolves the Board card's Version PK / "pending adoption" CTA state for a slot.
 * Ensures already-adopted single-version slots hide the CTA completely, and already-adopted
 * multi-version slots display the neutral multi-version PK button rather than "v{seq} 待采纳".
 */
export function resolveSlotChallengerState(
  slot: Pick<
    StickerSlot,
    | 'id'
    | 'champion_id'
    | 'champion_candidate_id'
    | 'champion'
    | 'latest_candidate'
    | 'candidate_count'
    | 'candidates'
    | 'has_unread_challenger'
  >,
  threads: readonly AgentEmailThread[],
): SlotChallengerState {
  const adoptedChampionId = getAdoptedChampionId(slot);
  const pendingThread =
    threads.find((th) => th.slot_id === slot.id && isPendingAdoptionThread(th, slot)) ?? null;
  const hasExplicitCount = typeof slot.candidate_count === 'number' || Array.isArray(slot.candidates);
  const candCount = Math.max(slot.candidate_count ?? 0, slot.candidates?.length ?? 0);
  const hasMultiVersions = candCount > 1;
  const hasUnreadChallenger = Boolean(
    slot.has_unread_challenger && (!adoptedChampionId || !hasExplicitCount || candCount > 1),
  );
  const showPkAction = Boolean(pendingThread || hasUnreadChallenger || hasMultiVersions);
  const versionCount = Math.max(2, candCount || 2);
  return {
    adoptedChampionId,
    pendingThread,
    hasMultiVersions,
    showPkAction,
    versionCount,
  };
}
