import type { BatchSummary, SlotCandidate, StickerSlot } from './types';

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
