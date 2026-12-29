import { create } from 'zustand';
import { appPrefs, PREF_KEYS } from '../native/preferences';
import type {
  AgentEmailThread,
  AlbumArtItem,
  AlbumSummary,
  AlbumValidation,
  BatchSummary,
  DesignerProfile,
  ExportRecord,
  MasterStudioState,
  ProjectSummary,
  SseEventMessage,
  StickerSlot,
} from '../net/types';
import { getRuntime } from './runtime';
import { useAuthStore } from './authStore';

interface StudioState {
  loading: boolean;
  projects: ProjectSummary[];
  activeProjectId: string | null;
  masterStudio: MasterStudioState | null;
  slots: StickerSlot[];
  batches: BatchSummary[];
  threads: AgentEmailThread[];
  albums: AlbumSummary[];
  activeAlbumId: string | null;
  albumValidation: AlbumValidation | null;
  albumArt: AlbumArtItem[];
  designerProfile: DesignerProfile | null;
  exports: ExportRecord[];
  dismissedNotices: string[];

  bootstrap: () => Promise<void>;
  selectProject: (pid: string) => Promise<void>;
  refreshProjectData: (pid?: string) => Promise<void>;
  refreshSlotsOnly: (pid?: string) => Promise<void>;
  refreshMasterOnly: (pid?: string) => Promise<void>;
  refreshAlbumData: (aid?: string) => Promise<void>;
  refreshThreads: (pid?: string) => Promise<void>;
  patchProjectLocal: (pid: string, patch: Partial<ProjectSummary>) => void;
  appendSlotLocal: (slot: StickerSlot) => void;
  patchSlotLocal: (slotId: string, patch: Partial<StickerSlot>) => void;
  removeSlotLocal: (slotId: string) => void;
  reorderSlotsLocal: (slotIds: string[]) => void;
  removeMasterRefLocal: (refId: string) => void;
  adjustSlotOpenCommentsLocal: (slotId: string, delta: number) => void;
  dismissNotice: (noticeKey: string) => void;
  handleSseEvent: (evt: SseEventMessage) => void;
  reset: () => void;
}

// Coalesced refresh timers prevent SSE event bursts from firing redundant RPC waves.
let slotsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let slotsRefreshNeedsThreads = false;
let masterRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let fullRefreshTimer: ReturnType<typeof setTimeout> | null = null;

function clearCoalescedTimers() {
  if (slotsRefreshTimer) {
    clearTimeout(slotsRefreshTimer);
    slotsRefreshTimer = null;
  }
  slotsRefreshNeedsThreads = false;
  if (masterRefreshTimer) {
    clearTimeout(masterRefreshTimer);
    masterRefreshTimer = null;
  }
  if (fullRefreshTimer) {
    clearTimeout(fullRefreshTimer);
    fullRefreshTimer = null;
  }
}

export const useStudioStore = create<StudioState>((set, get) => ({
  loading: false,
  projects: [],
  activeProjectId: null,
  masterStudio: null,
  slots: [],
  batches: [],
  threads: [],
  albums: [],
  activeAlbumId: null,
  albumValidation: null,
  albumArt: [],
  designerProfile: null,
  exports: [],
  dismissedNotices: [],

  async bootstrap() {
    const api = getRuntime().api;
    set({ loading: true });
    try {
      const [bridgeCfg, projects, savedPid, dismissedRaw] = await Promise.all([
        api.getBridgeConfig().catch(() => null),
        api.getProjects().catch(() => [] as ProjectSummary[]),
        appPrefs.get(PREF_KEYS.ACTIVE_PROJECT_ID),
        appPrefs.get(PREF_KEYS.DISMISSED_NOTICES),
      ]);

      let dismissedNotices: string[] = [];
      if (dismissedRaw) {
        try {
          const parsed = JSON.parse(dismissedRaw);
          if (Array.isArray(parsed)) {
            dismissedNotices = parsed.filter((x): x is string => typeof x === 'string').slice(-60);
          }
        } catch {
          dismissedNotices = [];
        }
      }

      if (bridgeCfg) {
        await useAuthStore.getState().applyBridgeConfig(bridgeCfg);
      }

      const activeProjectId =
        (savedPid && projects.some((p) => p.id === savedPid) ? savedPid : projects[0]?.id) ?? null;

      set({ projects, activeProjectId, dismissedNotices });

      if (activeProjectId) {
        await appPrefs.set(PREF_KEYS.ACTIVE_PROJECT_ID, activeProjectId);
        await get().refreshProjectData(activeProjectId);
      }
    } finally {
      set({ loading: false });
    }
  },

  async selectProject(pid) {
    clearCoalescedTimers();
    set({
      activeProjectId: pid,
      masterStudio: null,
      slots: [],
      batches: [],
      threads: [],
      albums: [],
      activeAlbumId: null,
      albumValidation: null,
      albumArt: [],
      designerProfile: null,
      exports: [],
    });
    await appPrefs.set(PREF_KEYS.ACTIVE_PROJECT_ID, pid);
    await get().refreshProjectData(pid);
  },

  async refreshProjectData(pidArg) {
    const pid = pidArg ?? get().activeProjectId;
    if (!pid) return;
    const api = getRuntime().api;

    const [projectDetail, masterStudio, slots, batches, threads, albums, exports, designerProfile] = await Promise.all([
      api.getProject(pid).catch(() => null),
      api.getMasterStudio(pid).catch(() => null),
      api.getSlots(pid).catch(() => [] as StickerSlot[]),
      api.getBatches(pid).catch(() => [] as BatchSummary[]),
      api.getAgentThreads(pid).catch(() => [] as AgentEmailThread[]),
      api.getAlbums(pid).catch(() => [] as AlbumSummary[]),
      api.getExports(pid).catch(() => [] as ExportRecord[]),
      api.getDesignerProfile(pid).catch(() => null),
    ]);

    if (get().activeProjectId && get().activeProjectId !== pid) return;

    const currentAlbumId = get().activeAlbumId;
    const activeAlbumId =
      (currentAlbumId && albums.some((a) => a.id === currentAlbumId)
        ? currentAlbumId
        : albums[0]?.id) ?? null;

    set((s) => ({
      projects: projectDetail
        ? s.projects.map((p) => (p.id === pid ? { ...p, ...projectDetail } : p))
        : s.projects,
      masterStudio,
      slots,
      batches,
      threads,
      albums,
      activeAlbumId,
      designerProfile,
      exports,
    }));

    if (activeAlbumId) {
      await get().refreshAlbumData(activeAlbumId);
    }
  },

  async refreshSlotsOnly(pidArg) {
    const pid = pidArg ?? get().activeProjectId;
    if (!pid) return;
    const slots = await getRuntime().api.getSlots(pid).catch(() => null);
    if (!slots || (get().activeProjectId && get().activeProjectId !== pid)) return;
    set({ slots });
  },

  async refreshMasterOnly(pidArg) {
    const pid = pidArg ?? get().activeProjectId;
    if (!pid) return;
    const api = getRuntime().api;
    const [projectDetail, masterStudio, threads] = await Promise.all([
      api.getProject(pid).catch(() => null),
      api.getMasterStudio(pid).catch(() => null),
      api.getAgentThreads(pid).catch(() => null),
    ]);
    if (get().activeProjectId && get().activeProjectId !== pid) return;
    set((s) => ({
      projects: projectDetail
        ? s.projects.map((p) => (p.id === pid ? { ...p, ...projectDetail } : p))
        : s.projects,
      masterStudio: masterStudio ?? s.masterStudio,
      threads: threads ?? s.threads,
    }));
  },

  async refreshAlbumData(aidArg) {
    const aid = aidArg ?? get().activeAlbumId;
    if (!aid) return;
    const pid = get().activeProjectId;
    const api = getRuntime().api;
    const [albumValidation, albumArt, albums] = await Promise.all([
      api.getAlbumValidation(aid).catch(() => null),
      api.getAlbumArt(aid).catch(() => [] as AlbumArtItem[]),
      pid ? api.getAlbums(pid).catch(() => null) : Promise.resolve(null),
    ]);
    set((s) => ({
      activeAlbumId: aid,
      albumValidation,
      albumArt,
      ...(albums ? { albums } : {}),
    }));
  },

  async refreshThreads(pidArg) {
    const pid = pidArg ?? get().activeProjectId;
    if (!pid) return;
    const threads = await getRuntime().api.getAgentThreads(pid).catch(() => null);
    if (!threads || (get().activeProjectId && get().activeProjectId !== pid)) return;
    set({ threads });
  },

  patchProjectLocal(pid, patch) {
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === pid
          ? {
              ...p,
              ...patch,
              settings: patch.settings ? { ...(p.settings ?? {}), ...patch.settings } : p.settings,
            }
          : p,
      ),
    }));
  },

  appendSlotLocal(slot) {
    set((s) => {
      if (s.slots.some((existing) => existing.id === slot.id)) {
        return { slots: s.slots.map((existing) => (existing.id === slot.id ? { ...existing, ...slot } : existing)) };
      }
      return { slots: [...s.slots, slot] };
    });
  },

  patchSlotLocal(slotId, patch) {
    set((s) => ({
      slots: s.slots.map((slot) =>
        slot.id === slotId
          ? {
              ...slot,
              ...patch,
              concept: patch.concept ? { ...slot.concept, ...patch.concept } : slot.concept,
            }
          : slot,
      ),
    }));
  },

  removeSlotLocal(slotId) {
    set((s) => ({
      slots: s.slots
        .filter((slot) => slot.id !== slotId)
        .map((slot, idx) => ({ ...slot, ordinal: idx + 1, ord: idx + 1 })),
    }));
  },

  reorderSlotsLocal(slotIds) {
    set((s) => {
      const byId = new Map(s.slots.map((slot) => [slot.id, slot]));
      const reordered: StickerSlot[] = [];
      for (const id of slotIds) {
        const hit = byId.get(id);
        if (hit) {
          reordered.push(hit);
          byId.delete(id);
        }
      }
      for (const rest of byId.values()) reordered.push(rest);
      return {
        slots: reordered.map((slot, idx) => ({ ...slot, ordinal: idx + 1, ord: idx + 1 })),
      };
    });
  },

  removeMasterRefLocal(refId) {
    set((s) => {
      if (!s.masterStudio) return s;
      const nextRefs = s.masterStudio.refs.filter((r) => r.id !== refId);
      const nextCands = s.masterStudio.candidates?.filter((c) => c.id !== refId);
      const lockedId =
        s.masterStudio.locked_master_id === refId ? null : s.masterStudio.locked_master_id;
      const lockedRefId =
        s.masterStudio.locked_ref_id === refId ? null : s.masterStudio.locked_ref_id;
      return {
        masterStudio: {
          ...s.masterStudio,
          refs: nextRefs,
          ...(nextCands !== undefined ? { candidates: nextCands } : {}),
          locked_master_id: lockedId,
          locked_ref_id: lockedRefId,
        },
      };
    });
  },

  adjustSlotOpenCommentsLocal(slotId, delta) {
    set((s) => ({
      slots: s.slots.map((slot) =>
        slot.id === slotId
          ? { ...slot, open_comments: Math.max(0, (slot.open_comments ?? 0) + delta) }
          : slot,
      ),
    }));
  },

  dismissNotice(noticeKey) {
    if (!noticeKey) return;
    set((s) => {
      if (s.dismissedNotices.includes(noticeKey)) return s;
      const next = [...s.dismissedNotices.slice(-59), noticeKey];
      void appPrefs.set(PREF_KEYS.DISMISSED_NOTICES, JSON.stringify(next));
      return { dismissedNotices: next };
    });
  },

  handleSseEvent(evt) {
    const activePid = get().activeProjectId;
    if (evt.project_id && activePid && evt.project_id !== activePid) return;

    const data = evt.data ?? {};
    switch (evt.event) {
      case 'job.progress': {
        const slotId = typeof data.slot_id === 'string' ? data.slot_id : undefined;
        const jobId = typeof data.job_id === 'string' ? data.job_id : undefined;
        const progress = typeof data.progress === 'number' ? data.progress : undefined;
        const state = typeof data.state === 'string' ? data.state : 'running';
        const stage = typeof data.stage === 'string' ? data.stage : typeof data.kind === 'string' ? data.kind : undefined;
        if (slotId && progress !== undefined) {
          set((s) => ({
            slots: s.slots.map((slot) =>
              slot.id === slotId
                ? {
                    ...slot,
                    progress,
                    ...(stage ? { stage } : {}),
                    state,
                    active_job: {
                      ...(slot.active_job ?? { id: jobId || 'active' }),
                      ...(jobId ? { id: jobId } : {}),
                      ...(stage ? { kind: stage } : {}),
                      state,
                      progress,
                    },
                  }
                : slot,
            ),
          }));
        }
        if (jobId && progress !== undefined && get().masterStudio?.runs?.length) {
          set((s) => {
            if (!s.masterStudio?.runs) return s;
            let changed = false;
            const nextRuns = s.masterStudio.runs.map((run) => {
              if (!run.jobs?.some((j) => j.id === jobId)) return run;
              changed = true;
              return {
                ...run,
                jobs: run.jobs.map((j) => (j.id === jobId ? { ...j, state, progress } : j)),
              };
            });
            return changed ? { masterStudio: { ...s.masterStudio, runs: nextRuns } } : s;
          });
        }
        break;
      }

      case 'slot.updated':
      case 'slot.deleted':
      case 'slot.promoted':
      case 'slot.pk_verdict':
      case 'slot.pk_undone':
      case 'comment.created':
      case 'comment.updated':
      case 'comment.deleted': {
        if (
          evt.event === 'slot.promoted' ||
          evt.event === 'slot.pk_verdict' ||
          evt.event === 'slot.pk_undone' ||
          evt.event === 'slot.deleted' ||
          (evt.event === 'slot.updated' &&
            (typeof data.deleted_candidate_id === 'string' ||
              typeof data.champion_id === 'string' ||
              typeof data.candidate_id === 'string'))
        ) {
          slotsRefreshNeedsThreads = true;
        }
        if (slotsRefreshTimer) clearTimeout(slotsRefreshTimer);
        slotsRefreshTimer = setTimeout(() => {
          const refreshThreadsToo = slotsRefreshNeedsThreads;
          slotsRefreshNeedsThreads = false;
          slotsRefreshTimer = null;
          void get().refreshSlotsOnly();
          if (refreshThreadsToo) {
            void get().refreshThreads();
          }
        }, 250);
        break;
      }

      case 'refs.updated':
      case 'master.studio_updated':
      case 'master.ideation_ready':
      case 'master.run_started':
      case 'master.locked': {
        if (masterRefreshTimer) clearTimeout(masterRefreshTimer);
        masterRefreshTimer = setTimeout(() => {
          masterRefreshTimer = null;
          void get().refreshMasterOnly();
        }, 200);
        break;
      }

      case 'album_art.updated': {
        void get().refreshAlbumData();
        void get().refreshThreads();
        break;
      }

      case 'agent.thread_replied': {
        void get().refreshThreads();
        const scope = typeof data.scope === 'string' ? data.scope : undefined;
        if (scope === 'master') {
          void get().refreshMasterOnly();
        } else if (scope === 'art') {
          void get().refreshAlbumData();
        } else {
          void get().refreshSlotsOnly();
        }
        break;
      }

      case 'job.succeeded':
      case 'job.failed':
      case 'batch.updated':
      case 'export.ready': {
        if (fullRefreshTimer) clearTimeout(fullRefreshTimer);
        fullRefreshTimer = setTimeout(() => {
          fullRefreshTimer = null;
          void get().refreshProjectData();
        }, 300);
        break;
      }

      default:
        break;
    }
  },

  reset() {
    clearCoalescedTimers();
    set({
      loading: false,
      projects: [],
      activeProjectId: null,
      masterStudio: null,
      slots: [],
      batches: [],
      threads: [],
      albums: [],
      activeAlbumId: null,
      albumValidation: null,
      albumArt: [],
      designerProfile: null,
      exports: [],
    });
  },
}));
