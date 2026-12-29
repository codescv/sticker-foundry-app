import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { ModalPortal } from '../components/ModalPortal';
import { RefCropEditorModal } from '../components/RefCropEditorModal';
import { SwipeDismissBanner } from '../components/SwipeDismissBanner';
import { errorText } from '../i18n/errors';
import { pickImages } from '../native/camera';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { ApiError } from '../net/api';
import {
  buildMasterStudioPayloadFromProfile,
  buildProjectPatchFromProfile,
  deriveCharacterProfile,
  type CharacterProfileDraft,
} from '../net/characterProfile';
import { replaceReferencePhotoInProject, uploadReferencePhotoToProject } from '../net/mediaUpload';
import type { CharacterRef, MasterIdeationConcept, MasterRunDto } from '../net/types';
import { useAuthStore } from '../store/authStore';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

const ACTIVE_JOB_STATES = new Set(['waiting', 'queued', 'running', 'gated', 'needs_consent']);
const TERMINAL_JOB_STATES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'blocked_safety']);
const AI_THINK_TIMEOUT_MS = 180_000;
const REF_LONG_PRESS_MS = 450;
const REF_LONG_PRESS_MOVE_SLOP_PX = 10;

interface NormalizedThinkOption {
  id: string;
  title: string;
  description: string;
}

function normalizeConcepts(rawConcepts: unknown): NormalizedThinkOption[] {
  if (!Array.isArray(rawConcepts)) return [];
  const out: NormalizedThinkOption[] = [];
  rawConcepts.forEach((c, idx) => {
    if (typeof c === 'string') {
      const trimmed = c.trim();
      if (trimmed) out.push({ id: `ai_str_${idx}`, title: trimmed, description: '' });
    } else if (c && typeof c === 'object') {
      const obj = c as MasterIdeationConcept;
      const title = (obj.title || obj.description || '').trim();
      if (title) {
        out.push({
          id: obj.id || `ai_c_${idx}`,
          title,
          description: obj.title && obj.description ? obj.description.trim() : '',
        });
      }
    }
  });
  return out.slice(0, 3);
}

function summarizeRun(run: MasterRunDto): { done: number; total: number; active: boolean; pct: number } {
  const jobs = run.jobs ?? [];
  if (jobs.length === 0) {
    const done = run.state === 'succeeded' || run.state === 'done' ? 1 : 0;
    const active = Boolean(run.state && ACTIVE_JOB_STATES.has(run.state));
    const pct = typeof run.progress === 'number' ? Math.round(run.progress * (run.progress <= 1 ? 100 : 1)) : done * 100;
    return { done, total: 1, active, pct };
  }
  let done = 0;
  let active = false;
  let sumProg = 0;
  for (const j of jobs) {
    if (j.state === 'succeeded') {
      done += 1;
      sumProg += 1;
    } else if (ACTIVE_JOB_STATES.has(j.state)) {
      active = true;
      const p = typeof j.progress === 'number' ? (j.progress > 1 ? j.progress / 100 : j.progress) : 0.25;
      sumProg += Math.max(0.08, Math.min(0.98, p));
    } else if (j.state === 'failed' || j.state === 'cancelled') {
      done += 1;
      sumProg += 1;
    }
  }
  const total = jobs.length;
  const pct = Math.min(100, Math.round((sumProg / total) * 100));
  return { done, total, active, pct };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function CharacterDesignScreen() {
  const t = useT();
  const pushSubScreen = useUiStore((s) => s.pushSubScreen);
  const setProjectModalOpen = useUiStore((s) => s.setProjectModalOpen);
  const showToast = useUiStore((s) => s.showToast);

  const relayOrigin = useAuthStore((s) => s.relayOrigin);
  const deviceToken = useAuthStore((s) => s.deviceToken);
  const connectionState = useAuthStore((s) => s.connectionState);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const masterStudio = useStudioStore((s) => s.masterStudio);
  const threads = useStudioStore((s) => s.threads);
  const dismissedNotices = useStudioStore((s) => s.dismissedNotices);
  const refreshMasterOnly = useStudioStore((s) => s.refreshMasterOnly);
  const refreshThreads = useStudioStore((s) => s.refreshThreads);
  const patchProjectLocal = useStudioStore((s) => s.patchProjectLocal);
  const removeMasterRefLocal = useStudioStore((s) => s.removeMasterRefLocal);
  const dismissNotice = useStudioStore((s) => s.dismissNotice);

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const refs = masterStudio?.refs ?? [];
  const candidates =
    masterStudio?.candidates && masterStudio.candidates.length > 0
      ? masterStudio.candidates
      : refs.filter((r) => r.role === 'master' || r.role === 'master_alt' || (r.kind && r.kind !== 'ref'));
  const uploadedRefs =
    masterStudio?.candidates && masterStudio.candidates.length > 0
      ? refs
      : refs.filter((r) => r.role === 'style_ref' || r.kind === 'ref');

  const lockedMasterId = masterStudio?.locked_master_id ?? masterStudio?.locked_ref_id;
  const lockedMaster =
    candidates.find((r) => r.id === lockedMasterId || Boolean(r.locked) || r.is_master) ??
    candidates[0] ??
    null;

  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [requirement, setRequirement] = useState('');
  const [thinkingAi, setThinkingAi] = useState(false);
  const [thinkElapsedSec, setThinkElapsedSec] = useState(0);
  const [thinkOptions, setThinkOptions] = useState<NormalizedThinkOption[]>([]);
  const [thinkModalOpen, setThinkModalOpen] = useState(false);
  const [submittingMode, setSubmittingMode] = useState<'modify' | 'regenerate' | null>(null);
  const [cancellingMasterTask, setCancellingMasterTask] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [locking, setLocking] = useState(false);
  const [pressingRefId, setPressingRefId] = useState<string | null>(null);
  const [refActionTarget, setRefActionTarget] = useState<CharacterRef | null>(null);
  const [previewRefTarget, setPreviewRefTarget] = useState<CharacterRef | null>(null);
  const [editingRefTarget, setEditingRefTarget] = useState<CharacterRef | null>(null);
  const [savingRefEdit, setSavingRefEdit] = useState(false);
  const [confirmDeleteRef, setConfirmDeleteRef] = useState<CharacterRef | null>(null);
  const [deletingRefId, setDeletingRefId] = useState<string | null>(null);
  const [confirmDeleteCandidate, setConfirmDeleteCandidate] = useState<CharacterRef | null>(null);
  const [deletingCandidateId, setDeletingCandidateId] = useState<string | null>(null);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileDraft, setProfileDraft] = useState<CharacterProfileDraft>({
    characterName: '',
    appearance: '',
    styleRules: '',
    traits: '',
    avoid: '',
    edgeRim: 'dark_ink',
  });
  const submitLockRef = useRef(false);
  const refEditLockRef = useRef(false);
  const requirementRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressStartRef = useRef<{ pointerId: number; refId: string; x: number; y: number } | null>(null);
  const suppressNextRefClickRef = useRef<{ refId: string; until: number } | null>(null);
  const lastLongPressRef = useRef<{ refId: string; at: number } | null>(null);
  const refActionOpenedAtRef = useRef<number>(0);
  const refActionBackdropDownRef = useRef<boolean>(false);

  const maxRefs = masterStudio?.limits?.max_refs ?? 12;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setSelectedCandidateId(null);
    setRequirement('');
    setThinkOptions([]);
    setThinkModalOpen(false);
    setRefActionTarget(null);
    setPreviewRefTarget(null);
    setEditingRefTarget(null);
    setConfirmDeleteRef(null);
    setConfirmDeleteCandidate(null);
    setProfileModalOpen(false);
  }, [activeProjectId]);

  useEffect(() => {
    if (!thinkingAi) {
      setThinkElapsedSec(0);
      return;
    }
    const started = Date.now();
    setThinkElapsedSec(0);
    const id = setInterval(() => {
      setThinkElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, [thinkingAi]);

  const heroCandidate =
    candidates.find((c) => c.id === selectedCandidateId) ?? lockedMaster;
  const altCandidates = candidates.filter((c) => c.id !== heroCandidate?.id);
  const isHeroLocked = Boolean(
    heroCandidate &&
      (heroCandidate.id === lockedMasterId ||
        Boolean(heroCandidate.locked) ||
        heroCandidate.is_master),
  );

  const characterProfile = useMemo(
    () => deriveCharacterProfile(activeProject, masterStudio, lockedMaster),
    [activeProject, masterStudio, lockedMaster],
  );

  const handleOpenProfileModal = () => {
    void hapticTap();
    setProfileDraft({
      characterName: characterProfile.characterName,
      appearance: characterProfile.appearance,
      styleRules: characterProfile.styleRules,
      traits: characterProfile.traits,
      avoid: characterProfile.avoid,
      edgeRim: characterProfile.edgeRim,
    });
    setProfileModalOpen(true);
  };

  const handleSaveCharacterProfile = async () => {
    if (!activeProjectId || savingProfile) return;
    setSavingProfile(true);
    try {
      const api = getRuntime().api;
      const projectPatch = buildProjectPatchFromProfile(profileDraft, activeProject?.settings);
      const updatedProject = await api.patchProject(activeProjectId, projectPatch);
      patchProjectLocal(activeProjectId, {
        ...updatedProject,
        character_name: updatedProject?.character_name ?? projectPatch.character_name,
        character_bible: updatedProject?.character_bible ?? projectPatch.character_bible,
        prompt_rules: updatedProject?.prompt_rules ?? projectPatch.prompt_rules,
        settings: updatedProject?.settings ?? projectPatch.settings,
      });

      const currentStudio = masterStudio ?? (await api.getMasterStudio(activeProjectId).catch(() => null));
      const studioPayload = buildMasterStudioPayloadFromProfile(profileDraft, currentStudio);
      try {
        await api.updateMasterStudio(activeProjectId, studioPayload);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'STALE_REVISION') {
          const freshStudio = await api.getMasterStudio(activeProjectId).catch(() => null);
          const retryPayload = buildMasterStudioPayloadFromProfile(profileDraft, freshStudio);
          await api.updateMasterStudio(activeProjectId, retryPayload);
        } else {
          throw err;
        }
      }

      await refreshMasterOnly(activeProjectId);
      setProfileModalOpen(false);
      void hapticSuccess();
      showToast(t('s1ProfileSavedToast'), 'mint');
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setSavingProfile(false);
    }
  };

  // Only show extracted palette when real project/master palette data exists.
  const realPalette = useMemo(() => {
    if (masterStudio?.palette && masterStudio.palette.length > 0) return masterStudio.palette;
    if (activeProject?.palette && activeProject.palette.length > 0) return activeProject.palette;
    const hexes = masterStudio?.ideation?.art_style?.palette_hex;
    if (Array.isArray(hexes) && hexes.length > 0) {
      return hexes.slice(0, 4).map((hex) => ({ name: hex, hex }));
    }
    return [];
  }, [masterStudio?.palette, activeProject?.palette, masterStudio?.ideation?.art_style?.palette_hex]);

  // Character-tab live progress: image generation/refine runs only (exclude text-only `ideate` runs)
  const masterRuns = masterStudio?.runs ?? [];
  const generationRuns = useMemo(
    () => masterRuns.filter((r) => r.kind !== 'ideate'),
    [masterRuns],
  );
  const activeIdeateRun = useMemo(
    () => masterRuns.find((r) => r.kind === 'ideate' && summarizeRun(r).active) ?? null,
    [masterRuns],
  );
  const activeRun = useMemo(() => {
    const running = generationRuns.find((r) => summarizeRun(r).active);
    return running ?? generationRuns[0] ?? null;
  }, [generationRuns]);
  const activeRunSummary = activeRun ? summarizeRun(activeRun) : null;

  const masterThreads = useMemo(
    () => threads.filter((th) => th.scope === 'master' && th.status !== 'cancelled'),
    [threads],
  );
  const pendingMasterThreads = masterThreads.filter((th) => th.status === 'pending');
  const latestMasterThread = masterThreads[0] ?? null;

  const isStatusRunning = Boolean(
    submittingMode ||
      activeRunSummary?.active ||
      pendingMasterThreads.length > 0,
  );
  const masterNoticeKey = useMemo(() => {
    const parts: string[] = [];
    if (activeRun) parts.push(`run:${activeRun.id}:${activeRunSummary?.active ? 'a' : 'd'}`);
    if (latestMasterThread) parts.push(`thr:${latestMasterThread.id}:${latestMasterThread.status}`);
    return parts.length > 0 ? `master:${activeProjectId || ''}:${parts.join('|')}` : '';
  }, [activeProjectId, activeRun, activeRunSummary?.active, latestMasterThread]);

  const hasStatusContent = Boolean(
    isStatusRunning ||
      (activeRunSummary && generationRuns.length > 0) ||
      masterThreads.length > 0,
  );
  const showProgressCard = Boolean(
    hasStatusContent && (isStatusRunning || !masterNoticeKey || !dismissedNotices.includes(masterNoticeKey)),
  );

  const handleDismissProgress = () => {
    if (isStatusRunning) return;
    if (masterNoticeKey) dismissNotice(masterNoticeKey);
    if (activeProjectId && activeRun && !activeRunSummary?.active) {
      void getRuntime().api.dismissMasterRun(activeProjectId, activeRun.id).catch(() => undefined);
    }
  };

  const handleCancelMasterTask = async () => {
    if (!activeProjectId || cancellingMasterTask) return;
    setCancellingMasterTask(true);
    try {
      const api = getRuntime().api;
      if (activeRunSummary?.active && activeRun?.batch_id) {
        await api.cancelBatch(activeRun.batch_id);
      }
      if (pendingMasterThreads.length > 0) {
        await api.cancelAgentThreads({ project_id: activeProjectId, scope: 'master' });
      }
      void hapticSuccess();
      showToast(t('s1CancelTaskDone'), 'mint');
      await refreshMasterOnly(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setCancellingMasterTask(false);
    }
  };

  const handleUploadRef = async () => {
    if (!activeProjectId || uploading) return;
    try {
      const files = await pickImages(1, { source: 'gallery' });
      const file = files[0];
      if (!file) return;
      setUploading(true);
      await uploadReferencePhotoToProject({
        relayOrigin,
        deviceToken,
        api: getRuntime().api,
        projectId: activeProjectId,
        file,
      });
      void hapticSuccess();
      showToast(t('s1RefUploaded'), 'mint');
      await refreshMasterOnly(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setUploading(false);
    }
  };

  const handleAiAutoThink = async () => {
    if (!activeProjectId || thinkingAi) return;
    void hapticTap();
    setThinkingAi(true);
    try {
      const api = getRuntime().api;
      let currentMaster = await api.getMasterStudio(activeProjectId).catch(() => masterStudio);
      const prevIdeationRev = currentMaster?.ideation_rev ?? 0;

      let options: NormalizedThinkOption[] = [];
      let targetJobId: string | undefined;
      let targetRunId: string | undefined;
      let startRev = prevIdeationRev;

      // Re-attach cleanly if an ideation run is already active in Studio.
      const existingIdeate = (currentMaster?.runs ?? []).find(
        (r) => r.kind === 'ideate' && summarizeRun(r).active,
      );

      if (existingIdeate) {
        targetRunId = existingIdeate.id;
        targetJobId =
          existingIdeate.jobs?.find((j) => ACTIVE_JOB_STATES.has(j.state))?.id ??
          existingIdeate.jobs?.[0]?.id;
      } else {
        // Give Studio context from the requirement textarea or project name so ideation always has input.
        const seedExtra = requirement.trim() || currentMaster?.brief?.extra || activeProject?.name || '';
        if (seedExtra) {
          try {
            await api.updateMasterStudio(activeProjectId, {
              brief_rev: currentMaster?.brief_rev ?? 0,
              ideation_rev: prevIdeationRev,
              brief: {
                ...(currentMaster?.brief ?? {}),
                extra: seedExtra,
              },
            });
            currentMaster = await api.getMasterStudio(activeProjectId);
          } catch {
            currentMaster = await api.getMasterStudio(activeProjectId).catch(() => currentMaster);
          }
        }

        startRev = currentMaster?.ideation_rev ?? prevIdeationRev;
        try {
          const res = await api.ideateMasterStyles(activeProjectId, {
            brief_rev: currentMaster?.brief_rev ?? 0,
            ideation_rev: startRev,
            count: 3,
            mode: 'fresh',
          });
          options = normalizeConcepts(res?.concepts);
          targetJobId = res?.job_id;
          targetRunId = res?.run_id;
        } catch (err) {
          if (err instanceof ApiError && err.code.toUpperCase() === 'RUN_ACTIVE') {
            const latest = await api.getMasterStudio(activeProjectId).catch(() => null);
            const active = (latest?.runs ?? []).find((r) => r.kind === 'ideate' && summarizeRun(r).active);
            if (active) {
              targetRunId = active.id;
              targetJobId =
                active.jobs?.find((j) => ACTIVE_JOB_STATES.has(j.state))?.id ??
                active.jobs?.[0]?.id;
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      }

      // Real Studio queues an async `brainstorm` job (202 { job_id }) and writes to masterStudio.ideation.
      if (options.length === 0 && (targetJobId || targetRunId)) {
        const deadline = Date.now() + AI_THINK_TIMEOUT_MS;
        while (Date.now() < deadline && mountedRef.current) {
          await sleep(1200);
          if (!mountedRef.current) return;
          const job = targetJobId ? await api.getJob(targetJobId).catch(() => null) : null;
          if (job?.state === 'failed' || job?.state === 'cancelled' || job?.state === 'blocked_safety') {
            throw new Error(job.error_message || 'Ideation failed');
          }
          const latest = await api.getMasterStudio(activeProjectId).catch(() => null);
          const fromStudio = normalizeConcepts(latest?.ideation?.concepts);
          const fromJob = normalizeConcepts((job?.result as { concepts?: unknown } | null)?.concepts);
          if ((latest?.ideation_rev ?? 0) > startRev && fromStudio.length > 0) {
            options = fromStudio;
            break;
          }
          if (job && TERMINAL_JOB_STATES.has(job.state)) {
            if (fromJob.length > 0) {
              options = fromJob;
            } else {
              const refreshed = await api.getMasterStudio(activeProjectId).catch(() => latest);
              options = normalizeConcepts(refreshed?.ideation?.concepts);
            }
            break;
          }
          if (!targetJobId && targetRunId && latest) {
            const run = (latest.runs ?? []).find((r) => r.id === targetRunId);
            if (!run || !summarizeRun(run).active) {
              if ((latest.ideation_rev ?? 0) > startRev && fromStudio.length > 0) {
                options = fromStudio;
              }
              break;
            }
          }
        }
      }

      if (!mountedRef.current) return;
      await refreshMasterOnly(activeProjectId);

      // Never fall back to stale cached concepts from a prior run if the job is still running/timed out.
      if (options.length === 0) {
        showToast(t('s1AiThinkTimeout'), 'amber');
        return;
      }

      if (targetRunId) {
        void api.dismissMasterRun(activeProjectId, targetRunId).catch(() => undefined);
      }

      void hapticSuccess();
      setThinkOptions(options);
      setThinkModalOpen(true);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.code.toUpperCase() === 'STALE_REVISION') {
        await refreshMasterOnly(activeProjectId);
      }
      showToast(errorText(err, t), 'danger');
    } finally {
      if (mountedRef.current) {
        setThinkingAi(false);
      }
    }
  };

  const handlePickThinkOption = (opt: NormalizedThinkOption) => {
    void hapticTap();
    const filled = opt.description ? `${opt.title}：${opt.description}` : opt.title;
    setRequirement(filled);
    setThinkModalOpen(false);
    showToast(t('s1AiThinkApplied'), 'mint');
  };

  const handleSubmitMaster = async (mode: 'modify' | 'regenerate') => {
    if (!activeProjectId || submittingMode || submitLockRef.current) return;
    const reqText = requirement.trim();
    if (mode === 'modify') {
      if (!heroCandidate) return;
      if (!reqText) {
        showToast(t('s1ModifyNeedNote'), 'amber');
        requirementRef.current?.focus();
        return;
      }
    }

    submitLockRef.current = true;
    setSubmittingMode(mode);
    try {
      await getRuntime().api.sendAgentEmail({
        project_id: activeProjectId,
        scope: 'master',
        ...(mode === 'modify' && heroCandidate ? { target_ref_id: heroCandidate.id } : {}),
        note: reqText || t('s1RefsHint'),
        include_current_asset: true,
      });

      void hapticSuccess();
      setRequirement('');
      showToast(
        mode === 'modify' ? t('s1ModifySubmittedToast') : t('s1GenerateSubmittedToast'),
        'mint',
      );
      await refreshThreads(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      submitLockRef.current = false;
      setSubmittingMode(null);
    }
  };

  const handleLockHero = async () => {
    if (!heroCandidate || locking) return;
    setLocking(true);
    try {
      await getRuntime().api.lockRef(heroCandidate.id);
      void hapticSuccess();
      showToast(t('s1MasterLockedToast'), 'mint');
      await refreshMasterOnly(activeProjectId ?? undefined);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setLocking(false);
    }
  };

  const cancelRefLongPress = (pointerId?: number) => {
    const st = longPressStartRef.current;
    if (pointerId !== undefined && st && st.pointerId !== pointerId) return;
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
    setPressingRefId(null);
  };

  const openRefActionSheet = (ref: CharacterRef, now: number) => {
    refActionOpenedAtRef.current = now;
    refActionBackdropDownRef.current = false;
    void hapticTap();
    setRefActionTarget(ref);
  };

  const handleRefPointerDown = (ref: CharacterRef) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    cancelRefLongPress();
    suppressNextRefClickRef.current = null;
    longPressStartRef.current = { pointerId: e.pointerId, refId: ref.id, x: e.clientX, y: e.clientY };
    setPressingRefId(ref.id);
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      longPressStartRef.current = null;
      const now = Date.now();
      lastLongPressRef.current = { refId: ref.id, at: now };
      suppressNextRefClickRef.current = { refId: ref.id, until: now + 800 };
      setPressingRefId(null);
      openRefActionSheet(ref, now);
    }, REF_LONG_PRESS_MS);
  };

  const handleRefPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const st = longPressStartRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    if (Math.hypot(e.clientX - st.x, e.clientY - st.y) > REF_LONG_PRESS_MOVE_SLOP_PX) {
      cancelRefLongPress(e.pointerId);
    }
  };

  const handleRefPointerEnd = (e: ReactPointerEvent<HTMLButtonElement>) => {
    cancelRefLongPress(e.pointerId);
  };

  const handleRefClick = (ref: CharacterRef) => () => {
    const sup = suppressNextRefClickRef.current;
    if (sup && sup.refId === ref.id && Date.now() <= sup.until) {
      suppressNextRefClickRef.current = null;
      return;
    }
    suppressNextRefClickRef.current = null;
    void hapticTap();
    setPreviewRefTarget(ref);
  };

  const handleRefContextMenu = (ref: CharacterRef) => (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    cancelRefLongPress();
    const now = Date.now();
    // Avoid double haptic / re-open when Android WebView fires contextmenu ~50ms after our 450ms timer.
    if (
      refActionTarget !== null ||
      (lastLongPressRef.current &&
        lastLongPressRef.current.refId === ref.id &&
        now - lastLongPressRef.current.at < 1000)
    ) {
      return;
    }
    if (e.button !== 2) {
      suppressNextRefClickRef.current = { refId: ref.id, until: now + 800 };
    }
    openRefActionSheet(ref, now);
  };

  const handleConfirmDeleteRef = async () => {
    if (!activeProjectId || !confirmDeleteRef || deletingRefId) return;
    const target = confirmDeleteRef;
    setDeletingRefId(target.id);
    try {
      await getRuntime().api.deleteProjectRef(activeProjectId, target.id);
      removeMasterRefLocal(target.id);
      setConfirmDeleteRef(null);
      void hapticSuccess();
      showToast(t('s1RefDeletedToast'), 'mint');
      await refreshMasterOnly(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setDeletingRefId(null);
    }
  };

  const handleSaveRefEdit = async (result: {
    label: string;
    note: string;
    croppedFile: File | null;
    cropChanged: boolean;
  }) => {
    if (!activeProjectId || !editingRefTarget || savingRefEdit || refEditLockRef.current) return;
    const target = editingRefTarget;
    const prevLabel = (target.label || '').trim();
    const prevNote = (target.note || '').trim();
    const effectiveLabel = result.label || prevLabel;
    const metaChanged = effectiveLabel !== prevLabel || result.note !== prevNote;

    if (!result.cropChanged && !metaChanged) {
      setEditingRefTarget(null);
      return;
    }

    refEditLockRef.current = true;
    setSavingRefEdit(true);
    try {
      if (result.cropChanged && result.croppedFile) {
        const currentIds = uploadedRefs.map((r) => r.id);
        await replaceReferencePhotoInProject({
          relayOrigin,
          deviceToken,
          api: getRuntime().api,
          projectId: activeProjectId,
          existingRef: target,
          currentRefIds: currentIds,
          file: result.croppedFile,
          label: effectiveLabel || target.label,
          note: result.note,
        });
        void hapticSuccess();
        showToast(t('s1RefCroppedToast'), 'mint');
      } else {
        await getRuntime().api.patchProjectRef(activeProjectId, target.id, {
          ...(effectiveLabel ? { label: effectiveLabel } : {}),
          note: result.note,
        });
        void hapticSuccess();
        showToast(t('s1RefEditedToast'), 'mint');
      }
      setEditingRefTarget(null);
      await refreshMasterOnly(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
      if (result.cropChanged) {
        void refreshMasterOnly(activeProjectId);
      }
    } finally {
      refEditLockRef.current = false;
      setSavingRefEdit(false);
    }
  };

  const handleConfirmDeleteCandidate = async () => {
    if (!activeProjectId || !confirmDeleteCandidate || deletingCandidateId) return;
    const target = confirmDeleteCandidate;
    setDeletingCandidateId(target.id);
    try {
      await getRuntime().api.deleteProjectRef(activeProjectId, target.id);
      removeMasterRefLocal(target.id);
      if (selectedCandidateId === target.id) {
        setSelectedCandidateId(null);
      }
      setConfirmDeleteCandidate(null);
      void hapticSuccess();
      showToast(t('s1CandidateDeletedToast'), 'mint');
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setDeletingCandidateId(null);
    }
  };

  return (
    <div className="sf-scroll" data-testid="screen-character">
      {/* Header: Project switcher + Settings only (no top-right agent button) */}
      <header className="app-header">
        <button
          type="button"
          className="app-title-group"
          style={{ textAlign: 'left' }}
          onClick={() => setProjectModalOpen(true)}
          data-testid="project-switcher-trigger"
        >
          <div className="app-title-row">
            <span className="app-title">{activeProject?.name || t('noProject')}</span>
            <span className={`online-dot${connectionState === 'online' ? '' : ' warn'}`} />
            <Icon name="chevron-down" size={16} color="var(--taupe)" strokeWidth={2.4} />
          </div>
          <span className="app-sub">{t('s1Subtitle')}</span>
        </button>

        <div className="header-actions">
          <button
            type="button"
            className="icon-btn"
            aria-label={t('settings')}
            data-testid="header-settings-btn"
            onClick={() => pushSubScreen({ type: 'settings' })}
          >
            <Icon name="settings" size={17} />
          </button>
        </div>
      </header>

      {/* Swipe-Dismissible Generation Status Notice */}
      {showProgressCard && (
        <SwipeDismissBanner
          canDismiss={!isStatusRunning}
          onDismiss={handleDismissProgress}
          dismissLabel={t('dismissNotice')}
          swipeHint={t('swipeToDismissHint')}
          style={{ marginBottom: 12 }}
          testId="master-progress-card"
          dismissBtnTestId="dismiss-master-progress-btn"
        >
          <div className="sec-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 700 }}>
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background: isStatusRunning ? 'var(--persimmon)' : 'var(--mint)',
                }}
              />
              <span>{t('s1ProgressTitle')}</span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {activeRunSummary && (
                <span className={activeRunSummary.active ? 'warn-pill' : 'safe-pill'}>
                  {activeRunSummary.active
                    ? t('s1ProgressRunning', { done: activeRunSummary.done, total: activeRunSummary.total })
                    : t('s1ProgressDone', { done: activeRunSummary.done, total: activeRunSummary.total })}
                </span>
              )}
              {isStatusRunning && !submittingMode && (
                <button
                  type="button"
                  className="btn btn-danger-soft btn-sm"
                  style={{ height: 26, padding: '0 8px', fontSize: 11, borderRadius: 8 }}
                  disabled={cancellingMasterTask}
                  onClick={() => {
                    void hapticTap();
                    void handleCancelMasterTask();
                  }}
                  data-testid="cancel-master-task-btn"
                >
                  {cancellingMasterTask ? t('s3CancellingTask') : t('s3CancelTaskBtn')}
                </button>
              )}
            </div>
          </div>

          {(activeRunSummary || submittingMode) && (
            <div className="progress-track" style={{ marginTop: 8 }}>
              <div
                className="progress-fill"
                style={{
                  width: `${
                    submittingMode
                      ? 35
                      : activeRunSummary
                        ? Math.max(8, activeRunSummary.pct)
                        : 100
                  }%`,
                }}
              />
            </div>
          )}

          {pendingMasterThreads.length > 0 ? (
            <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--persimmon-deep)', fontWeight: 600 }}>
              <Icon name="spinner" size={12} />
              <span>{t('s1ProgressAgentPending')}</span>
            </div>
          ) : latestMasterThread?.status === 'replied' ? (
            <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--mint-deep)', fontWeight: 600 }}>
              <Icon name="check" size={12} strokeWidth={2.8} />
              <span>
                {t('s1ProgressAgentReplied', {
                  label: latestMasterThread.new_label || latestMasterThread.summary || 'v2',
                })}
              </span>
            </div>
          ) : null}
        </SwipeDismissBanner>
      )}

      {/* 1. Reference Photo Upload Strip */}
      <section className="card s1-ref-card" data-testid="master-refs-section">
        <div className="sec-row">
          <span className="sec-label">
            {t('s1RefsTitle')} · <span className="num-font">{uploadedRefs.length}/{maxRefs}</span>
          </span>
          <span className="sec-meta">
            {uploadedRefs.length > 0 ? t('s1RefsLongPressHint') : t('s1RefsHint')}
          </span>
        </div>

        <div className="s1-ref-strip">
          <button
            type="button"
            className="s1-upload-tile"
            disabled={uploading || !activeProjectId}
            onClick={() => void handleUploadRef()}
            data-testid="upload-ref-btn"
          >
            <Icon name="plus" size={16} strokeWidth={2.3} />
            <span>{uploading ? '...' : t('s1UploadTile')}</span>
          </button>

          {uploadedRefs.map((ref, idx) => (
            <button
              key={ref.id}
              type="button"
              className={`s1-ref-thumb${pressingRefId === ref.id ? ' pressing' : ''}`}
              aria-label={ref.label || `${t('s1RefsTitle')} #${idx + 1}`}
              data-testid={`ref-thumb-${ref.id}`}
              onPointerDown={handleRefPointerDown(ref)}
              onPointerMove={handleRefPointerMove}
              onPointerUp={handleRefPointerEnd}
              onPointerCancel={handleRefPointerEnd}
              onPointerLeave={handleRefPointerEnd}
              onClick={handleRefClick(ref)}
              onContextMenu={handleRefContextMenu(ref)}
            >
              <CachedStickerImg src={ref.thumb_url || ref.url} alt={ref.label || `Ref ${idx + 1}`} />
              <span className="mini-tag">{ref.label || `#${idx + 1}`}</span>
            </button>
          ))}

          {realPalette.length > 0 && (
            <div className="s1-palette-box">
              <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--taupe)' }}>
                {t('s1PaletteTitle')}
              </div>
              <div className="s1-palette-dots">
                {realPalette.slice(0, 3).map((swatch, idx) => (
                  <span key={`${swatch.hex}-${idx}`} className="s1-pal-item">
                    <span className="s1-pal-dot" style={{ background: swatch.hex }} />
                    <span>{swatch.name || swatch.hex}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 2. Requirement Input + 3 Action Buttons (AI自动想 / 修改当前 / 重新生成) */}
      <section className="card" style={{ marginTop: 12, padding: '12px 13px' }} data-testid="master-requirement-card">
        <div className="sec-row" style={{ marginBottom: 7 }}>
          <span className="sec-label">
            <Icon name="sparkle" size={13} color="var(--persimmon)" />
            <span>{t('s1RequirementTitle')}</span>
          </span>
        </div>
        <textarea
          ref={requirementRef}
          className="sf-textarea"
          style={{ minHeight: 74, fontSize: 13, padding: '9px 11px' }}
          maxLength={2000}
          placeholder={t('s1RequirementPlaceholder')}
          value={requirement}
          onChange={(e) => setRequirement(e.target.value)}
          data-testid="master-requirement-input"
        />
        <div style={{ marginTop: 10, display: 'flex', gap: 7, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-ink btn-sm"
            style={{ flex: '1 1 auto', height: 40, fontSize: 12.5, padding: '0 10px' }}
            disabled={thinkingAi || !activeProjectId}
            onClick={() => void handleAiAutoThink()}
            data-testid="ai-auto-think-btn"
          >
            <Icon name={thinkingAi ? 'spinner' : 'sparkle'} size={13} color="#F78A68" />
            <span>{thinkingAi ? t('s1AiThinkLoading') : t('s1AiThinkBtn')}</span>
          </button>

          {heroCandidate && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ flex: '1 1 auto', height: 40, fontSize: 12.5, padding: '0 10px' }}
              disabled={Boolean(submittingMode) || !activeProjectId}
              onClick={() => void handleSubmitMaster('modify')}
              data-testid="modify-current-master-btn"
            >
              <Icon name={submittingMode === 'modify' ? 'spinner' : 'edit'} size={13} color="var(--persimmon)" />
              <span>{submittingMode === 'modify' ? t('s1Generating') : t('s1ModifyCurrentBtn')}</span>
            </button>
          )}

          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={{ flex: '1 1 auto', height: 40, fontSize: 12.5, padding: '0 10px' }}
            disabled={Boolean(submittingMode) || !activeProjectId}
            onClick={() => void handleSubmitMaster('regenerate')}
            data-testid="regenerate-master-btn"
          >
            <Icon name={submittingMode === 'regenerate' ? 'spinner' : 'refresh'} size={13} />
            <span>{submittingMode === 'regenerate' ? t('s1Generating') : t('s1RegenerateBtn')}</span>
          </button>
        </div>

        {(thinkingAi || activeIdeateRun) && (
          <div
            className="info-pill"
            style={{
              marginTop: 9,
              width: '100%',
              justifyContent: 'flex-start',
              padding: '6px 10px',
              whiteSpace: 'normal',
              lineHeight: 1.4,
            }}
            data-testid="ai-think-running-hint"
          >
            <Icon name="spinner" size={12} />
            <span>
              {thinkingAi
                ? t('s1AiThinkRunningHint', { sec: thinkElapsedSec })
                : t('s1AiThinkBgRunningHint')}
            </span>
          </div>
        )}
      </section>

      {/* 3. Master Selection (Hero Card + Secondary Candidates) */}
      <section className="s1-hero-card" data-testid="master-hero-card">
        {heroCandidate ? (
          <>
            <div className="s1-hero-stage dot-mat">
              <span className="lock-badge" style={!isHeroLocked ? { background: 'var(--amber)' } : undefined}>
                <Icon name="lock" size={12} strokeWidth={2.4} />
                <span>{isHeroLocked ? t('s1MasterLocked') : t('s1MasterUnlocked')}</span>
              </span>
              <span className="ver-badge num-font">v{heroCandidate.epoch ?? heroCandidate.version ?? 1}</span>
              <CachedStickerImg
                src={heroCandidate.url || heroCandidate.thumb_url}
                alt={heroCandidate.label || 'Master'}
              />
              <span
                style={{
                  position: 'absolute',
                  bottom: 8,
                  right: 10,
                  fontSize: 9.5,
                  fontWeight: 600,
                  color: 'var(--taupe)',
                  background: 'rgba(255,255,255,0.82)',
                  padding: '2px 7px',
                  borderRadius: 6,
                  border: '1px solid #E8DFD3',
                }}
              >
                {t('s1MasterCornerNote')}
              </span>
            </div>

            <div className="sec-row" style={{ padding: '10px 6px 2px', gap: 8 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 14.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {heroCandidate.label || activeProject?.name}
                </div>
                {heroCandidate.style && (
                  <div style={{ fontSize: 11.5, color: 'var(--taupe)', marginTop: 2 }}>
                    {heroCandidate.style}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {isHeroLocked ? (
                  <span
                    style={{
                      padding: '5px 10px',
                      borderRadius: 999,
                      background: 'var(--persimmon-soft)',
                      border: '1px solid var(--persimmon-ring)',
                      color: 'var(--persimmon-deep)',
                      fontSize: 11,
                      fontWeight: 700,
                    }}
                  >
                    {t('s1MasterUsing')}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-mint btn-sm"
                    disabled={locking}
                    onClick={() => void handleLockHero()}
                    data-testid="lock-master-btn"
                  >
                    <Icon name="lock" size={12} />
                    <span>{t('s1MasterLockBtn')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={t('delete')}
                  data-testid={`delete-candidate-btn-${heroCandidate.id}`}
                  onClick={() => {
                    void hapticTap();
                    setConfirmDeleteCandidate(heroCandidate);
                  }}
                >
                  <Icon name="trash" size={14} color="var(--danger)" />
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="dot-mat" style={{ borderRadius: 17, padding: 28, textAlign: 'center' }}>
            <Icon name="character" size={34} color="var(--taupe-soft)" />
            <div style={{ fontWeight: 700, marginTop: 10 }}>{t('s1MasterEmptyTitle')}</div>
            <div style={{ fontSize: 12, color: 'var(--taupe)', marginTop: 4 }}>{t('s1MasterEmptyDesc')}</div>
          </div>
        )}
      </section>

      {/* 4. Saved Character Profile Card (Display + Edit/Fine-Tune) */}
      <section
        className="card"
        style={{ marginTop: 12, padding: '12px 13px' }}
        data-testid="character-profile-card"
      >
        <div className="sec-row" style={{ marginBottom: 8 }}>
          <span className="sec-label">
            <Icon name="character" size={13} color="var(--persimmon)" />
            <span>{t('s1ProfileTitle')}</span>
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              className={characterProfile.edgeRim === 'soft_auto' ? 'safe-pill' : 'soft-pill'}
              style={{ fontSize: 10.5 }}
              data-testid="character-profile-rim-pill"
            >
              {characterProfile.edgeRim === 'soft_auto' ? t('s1ProfileRimSoft') : t('s1ProfileRimDark')}
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ height: 30, padding: '0 10px', fontSize: 11.5 }}
              disabled={!activeProjectId}
              onClick={handleOpenProfileModal}
              data-testid="edit-character-profile-btn"
            >
              <Icon name="edit" size={12} color="var(--persimmon)" />
              <span>{t('s1ProfileEditBtn')}</span>
            </button>
          </div>
        </div>

        {characterProfile.hasSavedProfile ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 7, fontSize: 12.5 }}>
            {characterProfile.characterName && (
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--taupe)', flexShrink: 0 }}>
                  {t('s1ProfileNameLabel')}
                </span>
                <span style={{ fontWeight: 700, color: 'var(--ink)' }} data-testid="character-profile-name">
                  {characterProfile.characterName}
                </span>
              </div>
            )}
            {characterProfile.appearance && (
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--taupe)', marginBottom: 2 }}>
                  {t('s1ProfileAppearanceLabel')}
                </div>
                <div
                  style={{ color: 'var(--ink-2)', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}
                  data-testid="character-profile-appearance"
                >
                  {characterProfile.appearance}
                </div>
              </div>
            )}
            {characterProfile.styleRules && (
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--taupe)', marginBottom: 2 }}>
                  {t('s1ProfileStyleLabel')}
                </div>
                <div
                  style={{ color: 'var(--ink-2)', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}
                  data-testid="character-profile-style"
                >
                  {characterProfile.styleRules}
                </div>
              </div>
            )}
            {characterProfile.traits && (
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--taupe)', marginBottom: 2 }}>
                  {t('s1ProfileTraitsLabel')}
                </div>
                <div style={{ color: 'var(--ink-2)', lineHeight: 1.45 }} data-testid="character-profile-traits">
                  {characterProfile.traits}
                </div>
              </div>
            )}
            {characterProfile.avoid && (
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--taupe)', marginBottom: 2 }}>
                  {t('s1ProfileAvoidLabel')}
                </div>
                <div style={{ color: 'var(--amber-deep)', lineHeight: 1.45 }} data-testid="character-profile-avoid">
                  {characterProfile.avoid}
                </div>
              </div>
            )}
          </div>
        ) : (
          <p
            style={{ fontSize: 12, color: 'var(--taupe)', lineHeight: 1.55 }}
            data-testid="character-profile-empty"
          >
            {t('s1ProfileEmptyHint')}
          </p>
        )}
      </section>

      {altCandidates.length > 0 && (
        <section style={{ marginTop: 12 }}>
          <div className="sec-label" style={{ marginBottom: 6 }}>
            {t('s1AltsTitle')}
          </div>
          <div className="s1-alts">
            {altCandidates.map((alt, idx) => (
              <div
                key={alt.id}
                className={`card s1-alt-card${selectedCandidateId === alt.id ? ' selected' : ''}`}
                data-testid={`master-alt-${alt.id}`}
                style={{ position: 'relative' }}
              >
                <button
                  type="button"
                  style={{ width: '100%', textAlign: 'left' }}
                  onClick={() => {
                    void hapticTap();
                    setSelectedCandidateId(alt.id);
                  }}
                >
                  <div className="s1-alt-stage dot-mat">
                    <span
                      className="num-font"
                      style={{
                        position: 'absolute',
                        top: 7,
                        left: 7,
                        fontSize: 9.5,
                        color: 'var(--taupe)',
                        background: 'rgba(255,255,255,0.88)',
                        padding: '1px 6px',
                        borderRadius: 6,
                      }}
                    >
                      {String.fromCharCode(66 + idx)}
                    </span>
                    <CachedStickerImg
                      src={alt.thumb_url || alt.url}
                      alt={alt.label || `Candidate ${idx + 2}`}
                      className="sticker-img"
                    />
                  </div>
                  <div className="sec-row" style={{ padding: '7px 4px 1px' }}>
                    <span style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {alt.label || `v${alt.version ?? idx + 2}`}
                    </span>
                    <span style={{ fontSize: 10, color: 'var(--taupe)' }}>{alt.style || ''}</span>
                  </div>
                </button>
                <button
                  type="button"
                  aria-label={t('delete')}
                  data-testid={`delete-candidate-btn-${alt.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void hapticTap();
                    setConfirmDeleteCandidate(alt);
                  }}
                  style={{
                    position: 'absolute',
                    top: 12,
                    right: 12,
                    width: 24,
                    height: 24,
                    borderRadius: 8,
                    background: 'rgba(255,255,255,0.92)',
                    border: '1px solid #E8DFD3',
                    color: 'var(--danger)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    zIndex: 4,
                  }}
                >
                  <Icon name="trash" size={12} />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Character Profile Edit / Fine-Tune Modal */}
      {profileModalOpen && (
        <ModalPortal>
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('s1ProfileModalTitle')}
          onClick={() => {
            if (!savingProfile) setProfileModalOpen(false);
          }}
        >
          <div
            className="modal-sheet"
            style={{ maxHeight: '86vh', overflowY: 'auto' }}
            onClick={(e) => e.stopPropagation()}
            data-testid="character-profile-modal"
          >
            <div className="sec-row" style={{ marginBottom: 6 }}>
              <span style={{ fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <Icon name="character" size={16} color="var(--persimmon)" />
                <span>{t('s1ProfileModalTitle')}</span>
              </span>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                disabled={savingProfile}
                onClick={() => setProfileModalOpen(false)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
            <p style={{ fontSize: 12, color: 'var(--taupe)', marginBottom: 12, lineHeight: 1.45 }}>
              {t('s1ProfileModalHint')}
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)', marginBottom: 5 }}>
                  {t('s1ProfileNameLabel')}
                </div>
                <input
                  type="text"
                  className="sf-input"
                  maxLength={60}
                  placeholder={t('s1ProfileNamePlaceholder')}
                  value={profileDraft.characterName}
                  onChange={(e) => setProfileDraft((d) => ({ ...d, characterName: e.target.value }))}
                  data-testid="character-name-input"
                />
              </div>

              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)', marginBottom: 5 }}>
                  {t('s1ProfileAppearanceLabel')}
                </div>
                <textarea
                  className="sf-textarea"
                  style={{ minHeight: 78, fontSize: 13 }}
                  maxLength={600}
                  placeholder={t('s1ProfileAppearancePlaceholder')}
                  value={profileDraft.appearance}
                  onChange={(e) => setProfileDraft((d) => ({ ...d, appearance: e.target.value }))}
                  data-testid="character-appearance-input"
                />
              </div>

              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)', marginBottom: 5 }}>
                  {t('s1ProfileStyleLabel')}
                </div>
                <textarea
                  className="sf-textarea"
                  style={{ minHeight: 70, fontSize: 13 }}
                  maxLength={600}
                  placeholder={t('s1ProfileStylePlaceholder')}
                  value={profileDraft.styleRules}
                  onChange={(e) => setProfileDraft((d) => ({ ...d, styleRules: e.target.value }))}
                  data-testid="character-style-input"
                />
              </div>

              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)', marginBottom: 5 }}>
                  {t('s1ProfileTraitsLabel')}
                </div>
                <input
                  type="text"
                  className="sf-input"
                  maxLength={400}
                  placeholder={t('s1ProfileTraitsPlaceholder')}
                  value={profileDraft.traits}
                  onChange={(e) => setProfileDraft((d) => ({ ...d, traits: e.target.value }))}
                  data-testid="character-traits-input"
                />
              </div>

              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)', marginBottom: 5 }}>
                  {t('s1ProfileAvoidLabel')}
                </div>
                <input
                  type="text"
                  className="sf-input"
                  maxLength={400}
                  placeholder={t('s1ProfileAvoidPlaceholder')}
                  value={profileDraft.avoid}
                  onChange={(e) => setProfileDraft((d) => ({ ...d, avoid: e.target.value }))}
                  data-testid="character-avoid-input"
                />
              </div>

              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)', marginBottom: 5 }}>
                  {t('s1ProfileEdgeRimLabel')}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${profileDraft.edgeRim === 'soft_auto' ? 'btn-mint' : 'btn-secondary'}`}
                    style={{ flex: 1, height: 36, fontSize: 12 }}
                    onClick={() => {
                      void hapticTap();
                      setProfileDraft((d) => ({ ...d, edgeRim: 'soft_auto' }));
                    }}
                    data-testid="character-rim-soft-btn"
                  >
                    {t('s1ProfileRimSoft')}
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${profileDraft.edgeRim === 'dark_ink' ? 'btn-ink' : 'btn-secondary'}`}
                    style={{ flex: 1, height: 36, fontSize: 12 }}
                    onClick={() => {
                      void hapticTap();
                      setProfileDraft((d) => ({ ...d, edgeRim: 'dark_ink' }));
                    }}
                    data-testid="character-rim-dark-btn"
                  >
                    {t('s1ProfileRimDark')}
                  </button>
                </div>
                <div style={{ fontSize: 11, color: 'var(--taupe)', marginTop: 5, lineHeight: 1.4 }}>
                  {t('s1ProfileEdgeRimHint')}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={savingProfile}
                onClick={() => setProfileModalOpen(false)}
                data-testid="character-profile-cancel-btn"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1.3 }}
                disabled={savingProfile}
                onClick={() => void handleSaveCharacterProfile()}
                data-testid="character-profile-save-btn"
              >
                <Icon name={savingProfile ? 'spinner' : 'check'} size={15} />
                <span>{savingProfile ? t('s1ProfileSaving') : t('save')}</span>
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* AI Auto-Think 3-Option Picker Modal */}
      {thinkModalOpen && (
        <ModalPortal>
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('s1AiThinkModalTitle')}
          onClick={() => setThinkModalOpen(false)}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="ai-think-modal"
          >
            <div className="sec-row" style={{ marginBottom: 12 }}>
              <span style={{ fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <Icon name="sparkle" size={16} color="var(--persimmon)" />
                <span>{t('s1AiThinkModalTitle')}</span>
              </span>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                onClick={() => setThinkModalOpen(false)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
            <p style={{ fontSize: 12, color: 'var(--taupe)', marginBottom: 12 }}>
              {t('s1AiThinkModalHint')}
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
              {thinkOptions.map((opt, idx) => (
                <button
                  key={opt.id}
                  type="button"
                  className="card"
                  style={{
                    padding: '12px 13px',
                    textAlign: 'left',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                  data-testid={`ai-think-option-${idx}`}
                  onClick={() => handlePickThinkOption(opt)}
                >
                  <div className="sec-row">
                    <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--ink)' }}>
                      {opt.title}
                    </span>
                    <span className="soft-pill num-font" style={{ fontSize: 10 }}>
                      #{idx + 1}
                    </span>
                  </div>
                  {opt.description && (
                    <span style={{ fontSize: 12, color: 'var(--ink-2)', lineHeight: 1.5 }}>
                      {opt.description}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Reference Photo Long-Press Action Sheet (Edit / Delete) */}
      {refActionTarget && (
        <ModalPortal>
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('s1RefActionsTitle')}
          onPointerDown={(e) => {
            refActionBackdropDownRef.current = e.target === e.currentTarget;
          }}
          onClick={(e) => {
            const allowClose =
              e.target === e.currentTarget &&
              refActionBackdropDownRef.current &&
              Date.now() - refActionOpenedAtRef.current >= 350;
            refActionBackdropDownRef.current = false;
            if (allowClose) {
              setRefActionTarget(null);
            }
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="ref-action-sheet"
          >
            <div className="sec-row" style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                <div
                  className="dot-mat"
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: 12,
                    overflow: 'hidden',
                    border: '1px solid #EAE0D2',
                    flexShrink: 0,
                  }}
                >
                  <CachedStickerImg
                    src={refActionTarget.thumb_url || refActionTarget.url}
                    alt={refActionTarget.label || t('s1RefsTitle')}
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {refActionTarget.label || t('s1RefActionsTitle')}
                  </div>
                  {refActionTarget.note && (
                    <div style={{ fontSize: 11.5, color: 'var(--taupe)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {refActionTarget.note}
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                onClick={() => setRefActionTarget(null)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
              <button
                type="button"
                className="ref-action-row"
                data-testid="ref-action-edit-btn"
                onClick={() => {
                  const target = refActionTarget;
                  void hapticTap();
                  setRefActionTarget(null);
                  setEditingRefTarget(target);
                }}
              >
                <span className="ref-action-icon">
                  <Icon name="crop" size={17} />
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--ink)' }}>
                    {t('s1RefActionEdit')}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--taupe)', marginTop: 2 }}>
                    {t('s1RefActionEditDesc')}
                  </div>
                </div>
                <Icon name="chevron-right" size={16} color="var(--taupe-soft)" />
              </button>

              <button
                type="button"
                className="ref-action-row danger"
                data-testid="ref-action-delete-btn"
                onClick={() => {
                  const target = refActionTarget;
                  void hapticTap();
                  setRefActionTarget(null);
                  setConfirmDeleteRef(target);
                }}
              >
                <span className="ref-action-icon">
                  <Icon name="trash" size={17} />
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--danger)' }}>
                    {t('s1RefActionDelete')}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--ink-2)', marginTop: 2 }}>
                    {t('s1RefActionDeleteDesc')}
                  </div>
                </div>
                <Icon name="chevron-right" size={16} color="var(--danger)" />
              </button>
            </div>

            <button
              type="button"
              className="btn btn-secondary"
              style={{ width: '100%', marginTop: 12 }}
              onClick={() => setRefActionTarget(null)}
              data-testid="ref-action-cancel-btn"
            >
              {t('cancel')}
            </button>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Reference Photo Tap Preview Modal */}
      {previewRefTarget && (
        <ModalPortal>
        <div
          className="modal-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={t('s1RefPreviewTitle')}
          onClick={() => setPreviewRefTarget(null)}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="ref-preview-modal"
          >
            <div className="sec-row" style={{ marginBottom: 10 }}>
              <span style={{ fontSize: 15.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {previewRefTarget.label || t('s1RefPreviewTitle')}
              </span>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                onClick={() => setPreviewRefTarget(null)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>

            <div
              className="dot-mat"
              style={{
                borderRadius: 16,
                border: '1px solid #EAE0D2',
                minHeight: 200,
                maxHeight: '46vh',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
                padding: 10,
              }}
            >
              <CachedStickerImg
                src={previewRefTarget.url || previewRefTarget.thumb_url}
                alt={previewRefTarget.label || t('s1RefPreviewTitle')}
                style={{ maxWidth: '100%', maxHeight: '42vh', objectFit: 'contain', borderRadius: 10 }}
              />
            </div>

            {previewRefTarget.note && (
              <p style={{ fontSize: 12.5, color: 'var(--ink-2)', marginTop: 10, lineHeight: 1.5 }}>
                {previewRefTarget.note}
              </p>
            )}

            <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
              <button
                type="button"
                className="btn btn-danger-soft"
                style={{ flex: 1 }}
                data-testid="ref-preview-delete-btn"
                onClick={() => {
                  const target = previewRefTarget;
                  void hapticTap();
                  setPreviewRefTarget(null);
                  setConfirmDeleteRef(target);
                }}
              >
                <Icon name="trash" size={15} />
                <span>{t('delete')}</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1.3 }}
                data-testid="ref-preview-edit-btn"
                onClick={() => {
                  const target = previewRefTarget;
                  void hapticTap();
                  setPreviewRefTarget(null);
                  setEditingRefTarget(target);
                }}
              >
                <Icon name="crop" size={15} />
                <span>{t('s1RefActionEdit')}</span>
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Reference Photo Edit & Crop Modal */}
      {editingRefTarget && (
        <RefCropEditorModal
          refItem={editingRefTarget}
          saving={savingRefEdit}
          onClose={() => setEditingRefTarget(null)}
          onSave={handleSaveRefEdit}
        />
      )}

      {/* In-app Delete Reference Confirmation Modal */}
      {confirmDeleteRef && (
        <ModalPortal>
        <div
          className="modal-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={t('s1DeleteRefTitle')}
          onClick={() => {
            if (!deletingRefId) setConfirmDeleteRef(null);
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="confirm-delete-ref-modal"
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 13,
                  background: 'var(--danger-soft)',
                  border: '1px solid var(--danger-ring)',
                  color: 'var(--danger)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Icon name="trash" size={18} />
              </div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>{t('s1DeleteRefTitle')}</div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <div
                className="dot-mat"
                style={{
                  width: 54,
                  height: 54,
                  borderRadius: 12,
                  border: '1px solid #EAE0D2',
                  overflow: 'hidden',
                  flexShrink: 0,
                }}
              >
                <CachedStickerImg
                  src={confirmDeleteRef.thumb_url || confirmDeleteRef.url}
                  alt={confirmDeleteRef.label || t('s1RefsTitle')}
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              </div>
              <p style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5 }}>
                {t('s1DeleteRefBody', {
                  label: confirmDeleteRef.label || confirmDeleteRef.id,
                })}
              </p>
            </div>

            <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={Boolean(deletingRefId)}
                onClick={() => setConfirmDeleteRef(null)}
                data-testid="cancel-delete-ref-btn"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger-soft"
                style={{ flex: 1.2, fontWeight: 700 }}
                disabled={Boolean(deletingRefId)}
                onClick={() => void handleConfirmDeleteRef()}
                data-testid="confirm-delete-ref-btn"
              >
                <Icon name="trash" size={15} />
                <span>{deletingRefId ? t('s1DeletingRef') : t('delete')}</span>
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* In-app Delete Candidate Confirmation Modal */}
      {confirmDeleteCandidate && (
        <ModalPortal>
        <div
          className="modal-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={t('s1DeleteCandidateTitle')}
          onClick={() => {
            if (!deletingCandidateId) setConfirmDeleteCandidate(null);
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="confirm-delete-candidate-modal"
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 13,
                  background: 'var(--danger-soft)',
                  border: '1px solid var(--danger-ring)',
                  color: 'var(--danger)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Icon name="trash" size={18} />
              </div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>{t('s1DeleteCandidateTitle')}</div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <div
                className="dot-mat"
                style={{
                  width: 54,
                  height: 54,
                  borderRadius: 12,
                  border: '1px solid #EAE0D2',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <CachedStickerImg
                  src={confirmDeleteCandidate.thumb_url || confirmDeleteCandidate.url}
                  alt={confirmDeleteCandidate.label || 'Candidate'}
                  style={{ width: 46, height: 46, objectFit: 'contain' }}
                />
              </div>
              <p style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5 }}>
                {t('s1DeleteCandidateBody', {
                  label: confirmDeleteCandidate.label || confirmDeleteCandidate.id,
                })}
              </p>
            </div>

            {(confirmDeleteCandidate.id === lockedMasterId ||
              Boolean(confirmDeleteCandidate.locked) ||
              confirmDeleteCandidate.is_master) && (
              <div className="warn-pill" style={{ display: 'flex', marginBottom: 12, padding: '6px 10px', whiteSpace: 'normal' }}>
                <Icon name="alert" size={12} />
                <span>{t('s1DeleteLockedWarn')}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={Boolean(deletingCandidateId)}
                onClick={() => setConfirmDeleteCandidate(null)}
                data-testid="cancel-delete-candidate-btn"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger-soft"
                style={{ flex: 1.2, fontWeight: 700 }}
                disabled={Boolean(deletingCandidateId)}
                onClick={() => void handleConfirmDeleteCandidate()}
                data-testid="confirm-delete-candidate-btn"
              >
                <Icon name="trash" size={15} />
                <span>{deletingCandidateId ? t('s1DeletingCandidate') : t('delete')}</span>
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
}
