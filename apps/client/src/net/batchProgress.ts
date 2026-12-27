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

export const BOARD_STAGE_ORDER = ['keyframe', 'video', 'matte', 'qa'] as const;

/**
 * Board progress banner tracks sticker generation/QA batches only,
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
 * Avoids falsely sticking on index 3 ('qa') when Studio omits `batch.stage`.
 */
export function resolveBatchStageIndex(
  batch: Pick<BatchSummary, 'stage' | 'state' | 'job_counts'>,
  slots: Array<Pick<StickerSlot, 'status' | 'state' | 'stage'>>,
): number {
  if (isBatchCompleted(batch)) return BOARD_STAGE_ORDER.length;
  if (batch.stage) {
    const idx = BOARD_STAGE_ORDER.indexOf(batch.stage as (typeof BOARD_STAGE_ORDER)[number]);
    if (idx >= 0) return idx;
  }
  let earliest: number = BOARD_STAGE_ORDER.length;
  for (const s of slots) {
    const st = (s.status || s.state || '').trim().toLowerCase();
    if (st !== 'queued' && st !== 'running' && st !== 'building') continue;
    const stage = (s.stage || '').trim().toLowerCase();
    if (stage.includes('kf') || stage.includes('keyframe')) earliest = Math.min(earliest, 0);
    else if (stage.includes('vid') || stage.includes('motion')) earliest = Math.min(earliest, 1);
    else if (stage.includes('mat') || stage.includes('chroma')) earliest = Math.min(earliest, 2);
    else if (stage.includes('qa') || stage.includes('assemble') || stage.includes('derive')) {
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
