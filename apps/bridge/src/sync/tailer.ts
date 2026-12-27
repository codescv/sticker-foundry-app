import { LIMITS, type SseEventPayload, type SseReplayResPayload } from '@sticker-foundry/protocol';
import { reconcilePendingThreads } from '../bridgeRoutes';
import type { ThreadStore } from '../email/threads';
import type { MediaHydrator } from '../media/hydrator';
import type { LiveStudioProcess } from '../studio/procGuard';
import { checkRuntimeSkew } from '../studio/schemaGuard';
import type { StudioAdapter } from '../studio/types';

export interface TailerOptions {
  studio: StudioAdapter;
  threads: ThreadStore;
  hydrator?: MediaHydrator;
  emitSseEvent: (seq: number | undefined, payload: SseEventPayload) => void;
  onRunnerStatusChange?: (alive: boolean) => void;
  onSkew?: (reason: string) => void;
  /** Passive-mode runtime skew parameters (omitted in mock mode). */
  skewConfig?: {
    dataDir: string;
    studioDir: string;
    initialSchemaVersion: number;
    initialMainMjsMtimeMs: number;
    procScanFn?: (dataDir: string) => LiveStudioProcess;
  };
  runnerProbeFn?: () => boolean;
  eventsIntervalMs?: number;
  jobsIntervalMs?: number;
  repliesIntervalMs?: number;
  runnerIntervalMs?: number;
  skewIntervalMs?: number;
}

/**
 * Unified SQLite change tailer & runtime skew watchdog (§2.3):
 * - Events cursor (750ms) -> `sse.event` + `handleReplay(since)` up to 200 rows
 * - Active jobs progress diff (1000ms) -> `job.progress`
 * - Out-of-band Email-Agent replies (2000ms) -> `agent.thread_replied` + `slot.updated`/`refs.updated`
 * - Live runner status probe (3000ms) -> `bridge.runner_status`
 * - Runtime schema/mtime/studioDir skew watchdog (5000ms) -> triggers clean drain & exit code 75
 */
export class StudioTailer {
  private lastEventSeq = 0;
  private lastRunnerAlive: boolean | null = null;
  private readonly jobSnapshots = new Map<string, string>();
  private readonly timers: NodeJS.Timeout[] = [];
  private stopped = false;

  constructor(private readonly opts: TailerOptions) {}

  async start(): Promise<void> {
    const bounds = await this.opts.studio.getEventsBounds();
    this.lastEventSeq = bounds.max_seq;

    const evTimer = setInterval(() => {
      void this.pollEvents();
    }, this.opts.eventsIntervalMs ?? 750);
    evTimer.unref();
    this.timers.push(evTimer);

    const jobTimer = setInterval(() => {
      void this.pollJobs();
    }, this.opts.jobsIntervalMs ?? 1000);
    jobTimer.unref();
    this.timers.push(jobTimer);

    const replyTimer = setInterval(() => {
      void this.pollReplies();
    }, this.opts.repliesIntervalMs ?? 2000);
    replyTimer.unref();
    this.timers.push(replyTimer);

    if (this.opts.runnerProbeFn) {
      this.lastRunnerAlive = this.opts.runnerProbeFn();
      const runnerTimer = setInterval(() => {
        if (this.stopped) return;
        const alive = this.opts.runnerProbeFn!();
        if (alive !== this.lastRunnerAlive) {
          this.lastRunnerAlive = alive;
          this.opts.onRunnerStatusChange?.(alive);
        }
      }, this.opts.runnerIntervalMs ?? 3000);
      runnerTimer.unref();
      this.timers.push(runnerTimer);
    }

    if (this.opts.skewConfig) {
      const skewTimer = setInterval(() => {
        if (this.stopped) return;
        const res = checkRuntimeSkew(this.opts.skewConfig!);
        if (res.skewed) {
          this.stop();
          this.opts.onSkew?.(res.reason ?? 'unknown_skew');
        }
      }, this.opts.skewIntervalMs ?? 5000);
      skewTimer.unref();
      this.timers.push(skewTimer);
    }
  }

  async pollEvents(): Promise<void> {
    if (this.stopped) return;
    try {
      const rows = await this.opts.studio.queryEventsSince(this.lastEventSeq, LIMITS.SSE_REPLAY_MAX);
      for (const row of rows) {
        if (row.seq > this.lastEventSeq) this.lastEventSeq = row.seq;
        this.opts.emitSseEvent(row.seq, {
          event: row.type,
          project_id: row.project_id,
          ref_id: row.ref_id,
          data: row.payload,
        });
      }
    } catch {
      /* tolerate transient read error */
    }
  }

  async pollJobs(): Promise<void> {
    if (this.stopped) return;
    try {
      const active = await this.opts.studio.queryActiveJobs();
      const liveIds = new Set<string>();
      for (const job of active) {
        liveIds.add(job.id);
        const sig = `${job.state}:${job.progress.toFixed(3)}`;
        if (this.jobSnapshots.get(job.id) !== sig) {
          this.jobSnapshots.set(job.id, sig);
          this.opts.emitSseEvent(undefined, {
            event: 'job.progress',
            project_id: job.project_id,
            ref_id: job.id,
            data: {
              job_id: job.id,
              batch_id: job.batch_id,
              slot_id: job.slot_id,
              candidate_id: job.candidate_id,
              kind: job.kind,
              state: job.state,
              progress: job.progress,
            },
          });
        }
      }
      for (const k of this.jobSnapshots.keys()) {
        if (!liveIds.has(k)) this.jobSnapshots.delete(k);
      }
    } catch {
      /* ignore transient error */
    }
  }

  async pollReplies(): Promise<void> {
    if (this.stopped) return;
    try {
      const newlyReplied = await reconcilePendingThreads(this.opts.studio, this.opts.threads);
      for (const t of newlyReplied) {
        let previewUrl = t.preview_url ?? null;
        if (previewUrl && this.opts.hydrator) {
          previewUrl = await this.opts.hydrator.hydrateMediaUrl(previewUrl);
        }
        const resolution =
          t.scope === 'slot' && t.slot_id && t.new_candidate_id && this.opts.studio.resolveSlotThreadCandidateState
            ? await this.opts.studio.resolveSlotThreadCandidateState(t.project_id, t.slot_id, t.new_candidate_id)
            : undefined;
        this.opts.emitSseEvent(undefined, {
          event: 'agent.thread_replied',
          project_id: t.project_id,
          ref_id: t.id,
          data: { ...t, preview_url: previewUrl, ...(resolution ? { resolution } : {}) },
        });
        if (t.scope === 'slot' && t.slot_id) {
          this.opts.emitSseEvent(undefined, {
            event: 'slot.updated',
            project_id: t.project_id,
            ref_id: t.slot_id,
            data: { slot_id: t.slot_id, candidate_id: t.new_candidate_id },
          });
        } else if (t.scope === 'master') {
          this.opts.emitSseEvent(undefined, {
            event: 'refs.updated',
            project_id: t.project_id,
            ref_id: t.new_ref_id ?? t.target_ref_id,
            data: { project_id: t.project_id, ref_id: t.new_ref_id },
          });
        } else if (t.scope === 'art' && t.album_id) {
          this.opts.emitSseEvent(undefined, {
            event: 'album_art.updated',
            project_id: t.project_id,
            ref_id: t.album_id,
            data: { project_id: t.project_id, album_id: t.album_id, role: t.art_role },
          });
        }
      }
    } catch {
      /* ignore */
    }
  }

  /** Handle `sse.replay_req { since }` from a reconnecting client. */
  async handleReplay(since: number): Promise<SseReplayResPayload> {
    const bounds = await this.opts.studio.getEventsBounds();
    if (since > 0 && bounds.min_seq > 0 && since < bounds.min_seq - 1) {
      return {
        events: [],
        resync_required: true,
        reason: 'ring_trimmed',
        min_seq: bounds.min_seq,
        max_seq: bounds.max_seq,
      };
    }
    const rows = await this.opts.studio.queryEventsSince(since, LIMITS.SSE_REPLAY_MAX + 1);
    if (rows.length > LIMITS.SSE_REPLAY_MAX) {
      return {
        events: [],
        resync_required: true,
        reason: 'backlog_exceeded',
        min_seq: bounds.min_seq,
        max_seq: bounds.max_seq,
      };
    }
    return {
      events: rows.map((r) => ({
        seq: r.seq,
        ts: r.ts / 1000,
        payload: {
          event: r.type,
          project_id: r.project_id,
          ref_id: r.ref_id,
          data: r.payload,
        },
      })),
      resync_required: false,
      min_seq: bounds.min_seq,
      max_seq: bounds.max_seq,
    };
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers.length = 0;
  }
}
