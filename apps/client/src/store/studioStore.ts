import { create } from 'zustand';
import { appPrefs, PREF_KEYS } from '../native/preferences';
import type {
  AgentEmailThread,
  AlbumArtItem,
  AlbumSummary,
  AlbumValidation,
  BatchSummary,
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
  exports: ExportRecord[];

  bootstrap: () => Promise<void>;
  selectProject: (pid: string) => Promise<void>;
  refreshProjectData: (pid?: string) => Promise<void>;
  refreshAlbumData: (aid?: string) => Promise<void>;
  refreshThreads: (pid?: string) => Promise<void>;
  handleSseEvent: (evt: SseEventMessage) => void;
  reset: () => void;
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
  exports: [],

  async bootstrap() {
    const api = getRuntime().api;
    set({ loading: true });
    try {
      const [bridgeCfg, projects, savedPid] = await Promise.all([
        api.getBridgeConfig().catch(() => null),
        api.getProjects().catch(() => [] as ProjectSummary[]),
        appPrefs.get(PREF_KEYS.ACTIVE_PROJECT_ID),
      ]);

      if (bridgeCfg) {
        await useAuthStore.getState().applyBridgeConfig(bridgeCfg);
      }

      const activeProjectId =
        (savedPid && projects.some((p) => p.id === savedPid) ? savedPid : projects[0]?.id) ?? null;

      set({ projects, activeProjectId });

      if (activeProjectId) {
        await appPrefs.set(PREF_KEYS.ACTIVE_PROJECT_ID, activeProjectId);
        await get().refreshProjectData(activeProjectId);
      }
    } finally {
      set({ loading: false });
    }
  },

  async selectProject(pid) {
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
      exports: [],
    });
    await appPrefs.set(PREF_KEYS.ACTIVE_PROJECT_ID, pid);
    await get().refreshProjectData(pid);
  },

  async refreshProjectData(pidArg) {
    const pid = pidArg ?? get().activeProjectId;
    if (!pid) return;
    const api = getRuntime().api;

    const [masterStudio, slots, batches, threads, albums, exports] = await Promise.all([
      api.getMasterStudio(pid).catch(() => null),
      api.getSlots(pid).catch(() => [] as StickerSlot[]),
      api.getBatches(pid).catch(() => [] as BatchSummary[]),
      api.getAgentThreads(pid).catch(() => [] as AgentEmailThread[]),
      api.getAlbums(pid).catch(() => [] as AlbumSummary[]),
      api.getExports(pid).catch(() => [] as ExportRecord[]),
    ]);

    const currentAlbumId = get().activeAlbumId;
    const activeAlbumId =
      (currentAlbumId && albums.some((a) => a.id === currentAlbumId)
        ? currentAlbumId
        : albums[0]?.id) ?? null;

    set({
      masterStudio,
      slots,
      batches,
      threads,
      albums,
      activeAlbumId,
      exports,
    });

    if (activeAlbumId) {
      await get().refreshAlbumData(activeAlbumId);
    }
  },

  async refreshAlbumData(aidArg) {
    const aid = aidArg ?? get().activeAlbumId;
    if (!aid) return;
    const api = getRuntime().api;
    const [albumValidation, albumArt] = await Promise.all([
      api.getAlbumValidation(aid).catch(() => null),
      api.getAlbumArt(aid).catch(() => [] as AlbumArtItem[]),
    ]);
    set({ activeAlbumId: aid, albumValidation, albumArt });
  },

  async refreshThreads(pidArg) {
    const pid = pidArg ?? get().activeProjectId;
    if (!pid) return;
    const threads = await getRuntime().api.getAgentThreads(pid).catch(() => get().threads);
    set({ threads });
  },

  handleSseEvent(evt) {
    const activePid = get().activeProjectId;
    if (evt.project_id && activePid && evt.project_id !== activePid) return;

    const data = evt.data ?? {};
    switch (evt.event) {
      case 'job.progress': {
        const slotId = typeof data.slot_id === 'string' ? data.slot_id : undefined;
        const progress = typeof data.progress === 'number' ? data.progress : undefined;
        const stage = typeof data.stage === 'string' ? data.stage : typeof data.kind === 'string' ? data.kind : undefined;
        if (slotId && progress !== undefined) {
          set((s) => ({
            slots: s.slots.map((slot) =>
              slot.id === slotId
                ? {
                    ...slot,
                    progress,
                    ...(stage ? { stage } : {}),
                    state: typeof data.state === 'string' ? data.state : 'running',
                  }
                : slot,
            ),
          }));
        }
        break;
      }

      case 'job.succeeded':
      case 'job.failed':
      case 'batch.updated':
      case 'slot.updated':
      case 'refs.updated':
      case 'export.ready':
      case 'agent.thread_replied': {
        void get().refreshProjectData();
        break;
      }

      default:
        break;
    }
  },

  reset() {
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
      exports: [],
    });
  },
}));
