import { useEffect, useMemo, useRef, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { ModalPortal } from '../components/ModalPortal';
import { errorText } from '../i18n/errors';
import { downloadAndExportZip, type ExportMode } from '../native/fileExport';
import { hapticSuccess, hapticTap } from '../native/haptics';
import {
  computeMetaValidationOk,
  countReadyArtRoles,
  getAlbumSlotIds,
  getAssignedSlotAlbumMap,
  normalizeCopywriteResult,
  pickUnassignedSlots,
  type CopywriteSuggestions,
} from '../net/albumHelpers';
import { ApiError } from '../net/api';
import { hasReadyStickerAsset } from '../net/batchProgress';
import { getSlotCaption, getSlotName } from '../net/slotLabels';
import type { AlbumArtItem, AlbumMeta, StickerSlot } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

interface ArtRoleMeta {
  role: string;
  aliases?: string[];
  labelKey: 's6ArtBanner' | 's6ArtCover' | 's6ArtIcon' | 's6ArtTip' | 's6ArtThanks' | 's6ArtAvatar';
  dim: string;
}

const ART_ROLE_DEFAULTS: ArtRoleMeta[] = [
  { role: 'banner', aliases: ['banner_jpg'], labelKey: 's6ArtBanner', dim: '750x400' },
  { role: 'cover', labelKey: 's6ArtCover', dim: '240x240' },
  { role: 'icon', labelKey: 's6ArtIcon', dim: '50x50' },
  { role: 'reward_guide', aliases: ['tip'], labelKey: 's6ArtTip', dim: '750x560' },
  { role: 'reward_thanks', aliases: ['thanks'], labelKey: 's6ArtThanks', dim: '750x750' },
  { role: 'avatar', labelKey: 's6ArtAvatar', dim: '200x200' },
];

const TERMINAL_JOB_STATES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'blocked_safety']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractStaleRev(err: unknown): number | undefined {
  if (!(err instanceof ApiError) || err.code.toUpperCase() !== 'STALE_REVISION') return undefined;
  const details = (err.body as { error?: { details?: { rev?: unknown } } } | undefined)?.error?.details;
  return typeof details?.rev === 'number' && Number.isFinite(details.rev) ? details.rev : undefined;
}

async function runWithRevRetry<T>(
  initialRev: number | undefined,
  fn: (rev: number | undefined) => Promise<T>,
): Promise<T> {
  try {
    return await fn(initialRev);
  } catch (err) {
    const freshRev = extractStaleRev(err);
    if (freshRev !== undefined && freshRev !== initialRev) {
      return await fn(freshRev);
    }
    throw err;
  }
}

function getSlotThumb(slot: StickerSlot): string | undefined {
  const champ = slot.champion ?? slot.latest_candidate;
  return (
    slot.gif240_url ||
    slot.thumb240_url ||
    champ?.gif240_url ||
    champ?.thumb240_url ||
    champ?.thumb_url ||
    undefined
  );
}

export function ExportZipScreen() {
  const t = useT();
  const showToast = useUiStore((s) => s.showToast);

  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const slots = useStudioStore((s) => s.slots);
  const albums = useStudioStore((s) => s.albums);
  const activeAlbumId = useStudioStore((s) => s.activeAlbumId);
  const albumValidation = useStudioStore((s) => s.albumValidation);
  const albumArt = useStudioStore((s) => s.albumArt);
  const designerProfile = useStudioStore((s) => s.designerProfile);
  const exportsList = useStudioStore((s) => s.exports);
  const threads = useStudioStore((s) => s.threads);
  const refreshAlbumData = useStudioStore((s) => s.refreshAlbumData);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const refreshThreads = useStudioStore((s) => s.refreshThreads);

  const activeAlbum = albums.find((a) => a.id === activeAlbumId) ?? albums[0] ?? null;
  const activeCapacity: 16 | 24 = Number(activeAlbum?.capacity) === 16 ? 16 : 24;
  const activeSlotIds = useMemo(() => getAlbumSlotIds(activeAlbum), [activeAlbum]);

  // Create Album modal state (auto-picks unassigned stickers by selected capacity)
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createCap, setCreateCap] = useState<16 | 24>(24);
  const [createPickedIds, setCreatePickedIds] = useState<string[]>([]);
  const [creatingAlbum, setCreatingAlbum] = useState(false);

  // Manage Album Stickers modal state
  const [slotsModalOpen, setSlotsModalOpen] = useState(false);
  const [draftSlotIds, setDraftSlotIds] = useState<string[]>([]);
  const [draftSlotsCap, setDraftSlotsCap] = useState<16 | 24>(24);
  const [savingSlots, setSavingSlots] = useState(false);

  // One-click Generate WeChat Guide Art + Copy state
  const [generatingPack, setGeneratingPack] = useState(false);
  const [genPackElapsedSec, setGenPackElapsedSec] = useState(0);
  const [copySuggestions, setCopySuggestions] = useState<CopywriteSuggestions | null>(null);

  // Editable WeChat Copy & Album Info state
  const [copyExpanded, setCopyExpanded] = useState(true);
  const [editTitle, setEditTitle] = useState('');
  const [editCapacity, setEditCapacity] = useState<16 | 24>(24);
  const [editPackName, setEditPackName] = useState('');
  const [editOneLine, setEditOneLine] = useState('');
  const [editDetailIntro, setEditDetailIntro] = useState('');
  const [editRewardPrompt, setEditRewardPrompt] = useState('');
  const [editForeignNote, setEditForeignNote] = useState('');
  const [editDesignerName, setEditDesignerName] = useState('');
  const [editDesignerBio, setEditDesignerBio] = useState('');
  const [savingCopy, setSavingCopy] = useState(false);

  // Export & Guide Art modal state
  const [exportingMode, setExportingMode] = useState<ExportMode | null>(null);
  const exportLockRef = useRef(false);
  const [renderingRole, setRenderingRole] = useState<string | null>(null);
  const [previewArtMeta, setPreviewArtMeta] = useState<ArtRoleMeta | null>(null);
  const [artFeedback, setArtFeedback] = useState('');
  const [submittingArtFeedback, setSubmittingArtFeedback] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!generatingPack) {
      setGenPackElapsedSec(0);
      return;
    }
    const started = Date.now();
    setGenPackElapsedSec(0);
    const id = setInterval(() => {
      setGenPackElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, [generatingPack]);

  // Hydrate editable copy fields whenever active album or designer profile changes
  useEffect(() => {
    if (!activeAlbum) return;
    const meta = activeAlbum.meta ?? {};
    setEditTitle(activeAlbum.title || activeAlbum.name || '');
    setEditCapacity(Number(activeAlbum.capacity) === 16 ? 16 : 24);
    setEditPackName(typeof meta.pack_name === 'string' ? meta.pack_name : '');
    setEditOneLine(typeof meta.one_line_intro === 'string' ? meta.one_line_intro : activeAlbum.subtitle || '');
    setEditDetailIntro(typeof meta.detail_intro === 'string' ? meta.detail_intro : activeAlbum.description || '');
    setEditRewardPrompt(typeof meta.reward_prompt === 'string' ? meta.reward_prompt : '');
    setEditForeignNote(typeof meta.foreign_note === 'string' ? meta.foreign_note : '');
    setEditDesignerName(
      designerProfile?.name || (typeof meta.designer_name === 'string' ? meta.designer_name : ''),
    );
    setEditDesignerBio(
      designerProfile?.bio || (typeof meta.designer_bio === 'string' ? meta.designer_bio : ''),
    );
    setCopySuggestions(null);
  }, [activeAlbum?.id, activeAlbum?.rev, designerProfile?.name, designerProfile?.bio]);

  const latestExport =
    (activeAlbum
      ? exportsList.find(
          (e) =>
            e.state === 'ready' &&
            (e.album_id === activeAlbum.id || e.album_ids?.includes(activeAlbum.id)),
        ) ??
        exportsList.find(
          (e) => e.album_id === activeAlbum.id || e.album_ids?.includes(activeAlbum.id),
        )
      : null) ?? null;

  const artByRole = useMemo(() => {
    const map = new Map<string, AlbumArtItem>();
    for (const item of albumArt) {
      map.set(item.role, item);
    }
    return map;
  }, [albumArt]);

  const resolveArt = (role: string, aliases?: string[]): AlbumArtItem | undefined => {
    const direct = artByRole.get(role);
    if (direct) return direct;
    for (const a of aliases ?? []) {
      const hit = artByRole.get(a);
      if (hit) return hit;
    }
    return undefined;
  };

  const readyArtCount = useMemo(() => countReadyArtRoles(albumArt), [albumArt]);

  const checkRows = useMemo(() => {
    if (albumValidation?.checks?.length) {
      return albumValidation.checks.map((c) => ({
        ok: Boolean(c.ok),
        label: c.label,
        note: c.ok ? 'OK' : 'CHECK',
      }));
    }
    const slotCountOk = activeSlotIds.length === activeCapacity;
    const slotById = new Map(slots.map((s) => [s.id, s]));
    const slotsReadyOk =
      activeSlotIds.length > 0 &&
      activeSlotIds.every((id) => {
        const slot = slotById.get(id);
        return slot ? hasReadyStickerAsset(slot) : true;
      });
    const stickersOk = slotCountOk && slotsReadyOk;
    const artOk = readyArtCount >= 6;
    const metaOk = computeMetaValidationOk(activeAlbum, albumValidation);

    return [
      {
        ok: stickersOk,
        label: t('s6CheckGifs'),
        note: `${activeSlotIds.length}/${activeCapacity}`,
      },
      {
        ok: artOk,
        label: t('s6CheckArt', { ready: readyArtCount }),
        note: `${readyArtCount}/6`,
      },
      {
        ok: metaOk,
        label: t('s6CheckMeta'),
        note: metaOk ? 'OK' : 'CHECK',
      },
    ];
  }, [albumValidation, activeAlbum, activeSlotIds, activeCapacity, readyArtCount, slots, t]);

  const passCount = checkRows.filter((r) => r.ok).length;

  const artThreadsForAlbum = threads.filter(
    (th) => th.scope === 'art' && (!activeAlbum || th.album_id === activeAlbum.id),
  );

  // Slots not assigned to any existing album (used by Create Album modal)
  const allAssignedMap = useMemo(() => getAssignedSlotAlbumMap(albums), [albums]);
  const unassignedSlots = useMemo(
    () => slots.filter((s) => !allAssignedMap.has(s.id)),
    [slots, allAssignedMap],
  );
  const otherAlbumsAssignedMap = useMemo(
    () => getAssignedSlotAlbumMap(albums, activeAlbum?.id),
    [albums, activeAlbum?.id],
  );

  const openCreateAlbumModal = () => {
    void hapticTap();
    const nextOrdinal = albums.length + 1;
    const defaultCap: 16 | 24 = unassignedSlots.length > 0 && unassignedSlots.length <= 16 ? 16 : 24;
    setCreateTitle(`第${nextOrdinal}弹`);
    setCreateCap(defaultCap);
    setCreatePickedIds(pickUnassignedSlots(slots, albums, defaultCap));
    setCreateModalOpen(true);
  };

  const handleChangeCreateCap = (cap: 16 | 24) => {
    void hapticTap();
    setCreateCap(cap);
    setCreatePickedIds(pickUnassignedSlots(slots, albums, cap));
  };

  const toggleCreatePickedSlot = (slotId: string) => {
    void hapticTap();
    setCreatePickedIds((prev) => {
      if (prev.includes(slotId)) return prev.filter((id) => id !== slotId);
      if (prev.length >= createCap) {
        showToast(t('s6SlotsCapReached', { cap: createCap }), 'amber');
        return prev;
      }
      return [...prev, slotId];
    });
  };

  const handleConfirmCreateAlbum = async () => {
    if (!activeProjectId || creatingAlbum) return;
    const title = createTitle.trim() || `第${albums.length + 1}弹`;
    setCreatingAlbum(true);
    try {
      const api = getRuntime().api;
      const created = await api.createAlbum(activeProjectId, {
        title,
        capacity: createCap,
        meta: {},
      });
      if (created?.id && createPickedIds.length > 0) {
        await api.updateAlbumItems(created.id, {
          rev: created.rev ?? 1,
          items: createPickedIds.map((slot_id, idx) => ({ position: idx + 1, slot_id })),
        });
      }
      void hapticSuccess();
      showToast(t('s6AlbumCreatedToast', { title, count: createPickedIds.length }), 'mint');
      setCreateModalOpen(false);
      await refreshProjectData(activeProjectId);
      if (created?.id) {
        await refreshAlbumData(created.id);
      }
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setCreatingAlbum(false);
    }
  };

  const openManageSlotsModal = () => {
    if (!activeAlbum) return;
    void hapticTap();
    setDraftSlotIds(activeSlotIds);
    setDraftSlotsCap(activeCapacity);
    setSlotsModalOpen(true);
  };

  const toggleDraftSlot = (slotId: string) => {
    void hapticTap();
    setDraftSlotIds((prev) => {
      if (prev.includes(slotId)) return prev.filter((id) => id !== slotId);
      if (prev.length >= draftSlotsCap) {
        showToast(t('s6SlotsCapReached', { cap: draftSlotsCap }), 'amber');
        return prev;
      }
      return [...prev, slotId];
    });
  };

  const moveDraftSlot = (slotId: string, delta: -1 | 1) => {
    void hapticTap();
    setDraftSlotIds((prev) => {
      const idx = prev.indexOf(slotId);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleAutoFillDraftSlots = () => {
    void hapticTap();
    const remaining = Math.max(0, draftSlotsCap - draftSlotIds.length);
    if (remaining === 0) return;
    const extras = pickUnassignedSlots(slots, albums, remaining, draftSlotIds);
    if (extras.length > 0) {
      setDraftSlotIds((prev) => [...prev, ...extras]);
    }
  };

  const handleSaveAlbumSlots = async () => {
    if (!activeAlbum || !activeProjectId || savingSlots) return;
    setSavingSlots(true);
    try {
      const api = getRuntime().api;
      let rev = activeAlbum.rev;
      if (draftSlotsCap > activeCapacity) {
        const patched = await runWithRevRetry(rev, (r) =>
          api.patchAlbum(activeAlbum.id, { rev: r, capacity: draftSlotsCap }),
        );
        rev = patched?.rev ?? (rev !== undefined ? rev + 1 : undefined);
      }
      const updated = await runWithRevRetry(rev, (r) =>
        api.updateAlbumItems(activeAlbum.id, {
          rev: r,
          items: draftSlotIds.map((slot_id, idx) => ({ position: idx + 1, slot_id })),
        }),
      );
      rev = updated?.rev ?? (rev !== undefined ? rev + 1 : undefined);
      if (draftSlotsCap < activeCapacity) {
        await runWithRevRetry(rev, (r) =>
          api.patchAlbum(activeAlbum.id, { rev: r, capacity: draftSlotsCap }),
        );
      }
      void hapticSuccess();
      showToast(t('s6SlotsSavedToast', { count: draftSlotIds.length }), 'mint');
      setSlotsModalOpen(false);
      await refreshProjectData(activeProjectId);
      await refreshAlbumData(activeAlbum.id);
    } catch (err) {
      if (err instanceof ApiError && err.code.toUpperCase() === 'STALE_REVISION') {
        void refreshProjectData(activeProjectId);
      }
      showToast(errorText(err, t), 'danger');
    } finally {
      setSavingSlots(false);
    }
  };

  const pollJobUntilDone = async (jobId: string, timeoutMs: number) => {
    const api = getRuntime().api;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && mountedRef.current) {
      const job = await api.getJob(jobId).catch(() => null);
      if (job && TERMINAL_JOB_STATES.has(job.state)) {
        return job;
      }
      await sleep(1000);
    }
    return null;
  };

  const handleGenerateWechatPack = async () => {
    if (!activeAlbum || !activeProjectId || generatingPack) return;
    void hapticTap();
    setGeneratingPack(true);
    try {
      const api = getRuntime().api;
      // Trigger all 6 WeChat guide artworks + AI WeChat copywriting + foreign-note audit in parallel
      const [artKick, copyKick, foreignRes] = await Promise.all([
        api.renderAlbumArt(activeAlbum.id, 'all'),
        api.copywriteAlbum(activeAlbum.id),
        api.generateForeignNote(activeAlbum.id, false).catch(() => null),
      ]);

      const [artJob, copyJob] = await Promise.all([
        artKick?.job_id ? pollJobUntilDone(artKick.job_id, 60_000) : Promise.resolve(null),
        copyKick?.job_id ? pollJobUntilDone(copyKick.job_id, 180_000) : Promise.resolve(null),
      ]);

      if (!mountedRef.current) return;
      if (artJob?.state === 'failed') {
        throw new Error(artJob.error_message || 'Static art generation failed');
      }

      const foreignDraft =
        typeof foreignRes?.foreign_note === 'string' ? foreignRes.foreign_note.trim() : '';

      const copySucceeded = copyJob?.state === 'succeeded';
      const suggestions = copySucceeded ? normalizeCopywriteResult(copyJob?.result) : null;

      if (suggestions) {
        setCopySuggestions(suggestions);
        const nextPackName = suggestions.pack_name[0] || editPackName;
        const nextOneLine = suggestions.one_line_intro[0] || editOneLine;
        const nextDetail = suggestions.detail_intro[0] || editDetailIntro;
        const nextReward = suggestions.reward_prompt[0] || editRewardPrompt;
        const nextForeign = foreignDraft || editForeignNote;

        setEditPackName(nextPackName);
        setEditOneLine(nextOneLine);
        setEditDetailIntro(nextDetail);
        setEditRewardPrompt(nextReward);
        if (nextForeign) setEditForeignNote(nextForeign);
        setCopyExpanded(true);

        const nextMeta: AlbumMeta = {
          ...(activeAlbum.meta ?? {}),
          pack_name: nextPackName,
          one_line_intro: nextOneLine,
          detail_intro: nextDetail,
          reward_prompt: nextReward,
          foreign_note: nextForeign,
          ...(editDesignerName ? { designer_name: editDesignerName } : {}),
          ...(editDesignerBio ? { designer_bio: editDesignerBio } : {}),
        };
        await runWithRevRetry(activeAlbum.rev, (r) =>
          api.patchAlbum(activeAlbum.id, {
            rev: r,
            meta: nextMeta,
          }),
        ).catch(() => undefined);

        void hapticSuccess();
        showToast(t('s6WechatPackDoneToast'), 'mint');
      } else {
        if (foreignDraft && !editForeignNote) setEditForeignNote(foreignDraft);
        showToast(t('s6WechatArtDoneCopyTimeout'), 'amber');
      }

      await refreshProjectData(activeProjectId);
      await refreshAlbumData(activeAlbum.id);
    } catch (err) {
      if (mountedRef.current) {
        showToast(errorText(err, t), 'danger');
      }
    } finally {
      if (mountedRef.current) {
        setGeneratingPack(false);
      }
    }
  };

  const handleSaveCopyAndMeta = async () => {
    if (!activeAlbum || !activeProjectId || savingCopy) return;
    setSavingCopy(true);
    try {
      const api = getRuntime().api;
      const nextMeta: AlbumMeta = {
        ...(activeAlbum.meta ?? {}),
        pack_name: editPackName.trim(),
        one_line_intro: editOneLine.trim(),
        detail_intro: editDetailIntro.trim(),
        reward_prompt: editRewardPrompt.trim(),
        foreign_note: editForeignNote.trim(),
        designer_name: editDesignerName.trim(),
        designer_bio: editDesignerBio.trim(),
      };
      await runWithRevRetry(activeAlbum.rev, (r) =>
        api.patchAlbum(activeAlbum.id, {
          rev: r,
          title: editTitle.trim() || activeAlbum.title || '第1弹',
          capacity: editCapacity,
          meta: nextMeta,
        }),
      );
      if (editDesignerName.trim() || editDesignerBio.trim()) {
        await runWithRevRetry(designerProfile?.rev, (r) =>
          api.updateDesignerProfile(activeProjectId, {
            name: editDesignerName.trim(),
            bio: editDesignerBio.trim(),
            rev: r,
          }),
        ).catch(() => undefined);
      }
      void hapticSuccess();
      showToast(t('s6CopySavedToast'), 'mint');
      await refreshProjectData(activeProjectId);
      await refreshAlbumData(activeAlbum.id);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setSavingCopy(false);
    }
  };

  const openArtPreview = (meta: ArtRoleMeta) => {
    void hapticTap();
    setPreviewArtMeta(meta);
    setArtFeedback('');
  };

  const handleRerenderArt = async (role: string) => {
    if (!activeAlbum || renderingRole) return;
    void hapticTap();
    setRenderingRole(role);
    try {
      const res = await getRuntime().api.renderAlbumArt(activeAlbum.id, role);
      if (res?.job_id) {
        await pollJobUntilDone(res.job_id, 45_000);
      }
      showToast(t('s6ArtRerendered'), 'mint');
      await refreshAlbumData(activeAlbum.id);
      setPreviewArtMeta(null);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setRenderingRole(null);
    }
  };

  const handleSubmitArtFeedback = async () => {
    if (!activeProjectId || !activeAlbum || !previewArtMeta || submittingArtFeedback) return;
    const trimmed = artFeedback.trim();
    if (!trimmed) {
      showToast(t('s6ArtFeedbackNeedNote'), 'amber');
      return;
    }
    setSubmittingArtFeedback(true);
    try {
      await getRuntime().api.sendAgentEmail({
        project_id: activeProjectId,
        scope: 'art',
        album_id: activeAlbum.id,
        art_role: previewArtMeta.role,
        note: trimmed,
        include_current_asset: true,
      });
      void hapticSuccess();
      showToast(t('s6ArtFeedbackSubmitted'), 'mint');
      setArtFeedback('');
      setPreviewArtMeta(null);
      await refreshThreads(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setSubmittingArtFeedback(false);
    }
  };

  const pollExportUntilReady = async (exportId: string, timeoutMs = 90_000) => {
    const api = getRuntime().api;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && mountedRef.current) {
      const rec = await api.getExport(exportId).catch(() => null);
      if (rec) {
        if (rec.state === 'ready') return rec;
        if (rec.state === 'failed') {
          throw new ApiError(
            500,
            rec.error_code || 'EXPORT_FAILED',
            rec.error_message || 'Export packaging failed',
          );
        }
      }
      await sleep(700);
    }
    throw new ApiError(504, 'RPC_TIMEOUT', 'Export packaging timed out');
  };

  const handleExportZip = async (mode: ExportMode) => {
    if (!activeAlbum || !activeProjectId || exportingMode || exportLockRef.current) return;
    exportLockRef.current = true;
    setExportingMode(mode);
    try {
      const api = getRuntime().api;
      const created = await api.createExport(activeProjectId, activeAlbum.id);
      const targetExportId = created.export_id || created.id;
      if (!targetExportId) {
        throw new ApiError(500, 'EXPORT_FAILED', 'No export ID returned');
      }

      if (created.state !== 'ready') {
        await pollExportUntilReady(targetExportId, 90_000);
      }
      if (!mountedRef.current) return;

      void refreshProjectData(activeProjectId);

      const signed = await api.getSignedExportDownload(targetExportId);
      const res = await downloadAndExportZip({
        url: signed.download_url,
        fileName: signed.filename,
        expectedSha256: signed.sha256,
        mode,
      });

      if (res.ok) {
        void hapticSuccess();
        showToast(t('s6ExportReadyToast'), 'mint');
      }
    } catch (err) {
      const code =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? String((err as { code?: unknown }).code).toUpperCase()
          : '';
      if (mountedRef.current && code !== 'CANCELLED') {
        showToast(errorText(err, t), 'danger');
      }
    } finally {
      exportLockRef.current = false;
      if (mountedRef.current) {
        setExportingMode(null);
      }
    }
  };

  const formatBytes = (bytes?: number) => {
    if (!bytes) return '';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  };

  const previewArtItem = previewArtMeta ? resolveArt(previewArtMeta.role, previewArtMeta.aliases) : undefined;

  return (
    <div className="sf-scroll" data-testid="screen-export">
      {/* Header: New Album CTA (no Auto-Split button) */}
      <header className="app-header">
        <div className="app-title-group">
          <span className="app-title">{t('s6Title')}</span>
          <span className="app-sub">{t('s6Subtitle')}</span>
        </div>
        <button
          type="button"
          className="soft-pill white"
          disabled={!activeProjectId}
          onClick={openCreateAlbumModal}
          data-testid="create-album-btn"
        >
          <Icon name="plus" size={12} color="var(--persimmon)" strokeWidth={2.6} />
          <span>{t('s6CreateAlbumBtn')}</span>
        </button>
      </header>

      {/* Album Selector & Management Card */}
      {!activeAlbum ? (
        <section className="card" style={{ padding: 22, textAlign: 'center' }} data-testid="no-album-card">
          <Icon name="zip" size={28} color="var(--taupe-soft)" />
          <div style={{ fontWeight: 700, fontSize: 15, marginTop: 8 }}>{t('s6NoAlbumTitle')}</div>
          <div style={{ fontSize: 12, color: 'var(--taupe)', marginTop: 4 }}>{t('s6NoAlbumDesc')}</div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={{ marginTop: 12 }}
            onClick={openCreateAlbumModal}
          >
            <Icon name="plus" size={13} />
            <span>{t('s6CreateAlbumBtn')}</span>
          </button>
        </section>
      ) : (
        <>
          <section className="card" style={{ padding: '11px 12px' }} data-testid="album-manager-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div
                className="dot-mat"
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 13,
                  border: '1px solid #EAE0D2',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                {artByRole.get('cover')?.url ? (
                  <CachedStickerImg
                    src={artByRole.get('cover')?.url}
                    alt="Cover"
                    style={{ width: 36, height: 36, objectFit: 'contain' }}
                  />
                ) : (
                  <Icon name="zip" size={20} color="var(--persimmon)" />
                )}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <select
                  aria-label={t('s6Title')}
                  value={activeAlbum.id}
                  onChange={(e) => void refreshAlbumData(e.target.value)}
                  style={{
                    width: '100%',
                    border: 'none',
                    background: 'transparent',
                    fontSize: 15,
                    fontWeight: 700,
                    outline: 'none',
                  }}
                  data-testid="album-select"
                >
                  {albums.map((alb) => {
                    const cnt = getAlbumSlotIds(alb).length;
                    const cap = Number(alb.capacity) === 16 ? 16 : 24;
                    return (
                      <option key={alb.id} value={alb.id}>
                        {alb.title || alb.name || alb.id} ({cnt}/{cap})
                      </option>
                    );
                  })}
                </select>
                <div style={{ fontSize: 11, color: 'var(--taupe)', marginTop: 2 }}>
                  {t('s6AlbumCount', { count: activeSlotIds.length, cap: activeCapacity })}
                </div>
              </div>
            </div>

            <div style={{ marginTop: 10, display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ flex: 1, height: 36, fontSize: 12.5 }}
                onClick={openManageSlotsModal}
                data-testid="manage-album-slots-btn"
              >
                <Icon name="board" size={13} color="var(--persimmon)" />
                <span>{t('s6ManageSlotsBtn', { count: activeSlotIds.length, cap: activeCapacity })}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ flex: 1, height: 36, fontSize: 12.5 }}
                onClick={() => {
                  void hapticTap();
                  setCopyExpanded((v) => !v);
                }}
                data-testid="toggle-copy-editor-btn"
              >
                <Icon name="edit" size={13} color="var(--sky-deep)" />
                <span>{copyExpanded ? t('s6HideCopyBtn') : t('s6EditCopyBtn')}</span>
              </button>
            </div>
          </section>

          {/* One-Click Generate WeChat Guide Art + Copy */}
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn btn-ink"
              style={{ width: '100%', height: 44, fontSize: 13.5 }}
              disabled={generatingPack}
              onClick={() => void handleGenerateWechatPack()}
              data-testid="generate-wechat-pack-btn"
            >
              <Icon name={generatingPack ? 'spinner' : 'sparkle'} size={15} color="#F78A68" />
              <span>
                {generatingPack
                  ? t('s6GeneratingWechatPack', { sec: genPackElapsedSec })
                  : t('s6GenerateWechatPackBtn')}
              </span>
            </button>
          </div>

          {/* 6 WeChat Static Art Thumbnails (Tap to Enlarge, Edit via Feedback, or Re-render) */}
          <section style={{ marginTop: 12 }}>
            <div className="sec-row">
              <span className="sec-label">{t('s6ArtTitle', { ready: readyArtCount })}</span>
              <span className="sec-meta">{t('s6ArtHint')}</span>
            </div>

            <div className="art-row-1">
              {ART_ROLE_DEFAULTS.slice(0, 3).map((meta) => {
                const art = resolveArt(meta.role, meta.aliases);
                return (
                  <button
                    key={meta.role}
                    type="button"
                    className="art-tile"
                    onClick={() => openArtPreview(meta)}
                    data-testid={`art-tile-${meta.role}`}
                  >
                    <div className="art-preview dot-mat">
                      {art?.url ? (
                        <CachedStickerImg src={art.url} alt={t(meta.labelKey)} />
                      ) : (
                        <Icon name="image" size={18} color="var(--taupe-soft)" />
                      )}
                    </div>
                    <div className="sec-row" style={{ marginTop: 4, padding: '0 2px' }}>
                      <span style={{ fontSize: 10.5, fontWeight: 700 }}>{t(meta.labelKey)}</span>
                      <span className="num-font" style={{ fontSize: 9, color: 'var(--taupe-soft)' }}>
                        {art ? `${art.width}x${art.height}` : meta.dim}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="art-row-2">
              {ART_ROLE_DEFAULTS.slice(3, 6).map((meta) => {
                const art = resolveArt(meta.role, meta.aliases);
                return (
                  <button
                    key={meta.role}
                    type="button"
                    className="art-tile"
                    onClick={() => openArtPreview(meta)}
                    data-testid={`art-tile-${meta.role}`}
                  >
                    <div className="art-preview dot-mat" style={{ height: 52 }}>
                      {art?.url ? (
                        <CachedStickerImg src={art.url} alt={t(meta.labelKey)} />
                      ) : (
                        <Icon name="image" size={16} color="var(--taupe-soft)" />
                      )}
                    </div>
                    <div className="sec-row" style={{ marginTop: 4, padding: '0 2px' }}>
                      <span style={{ fontSize: 10.5, fontWeight: 700 }}>{t(meta.labelKey)}</span>
                      <span className="num-font" style={{ fontSize: 9, color: 'var(--taupe-soft)' }}>
                        {art ? `${art.width}x${art.height}` : meta.dim}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {artThreadsForAlbum.length > 0 && (
              <div className="card" style={{ marginTop: 8, padding: '8px 11px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {artThreadsForAlbum[0].status === 'replied' ? t('s6ArtRepliedTag') : t('s6ArtPendingTag')}
                  {artThreadsForAlbum[0].summary ? ` · ${artThreadsForAlbum[0].summary}` : ''}
                </span>
                <span className={artThreadsForAlbum[0].status === 'replied' ? 'safe-pill' : 'warn-pill'}>
                  {artThreadsForAlbum[0].art_role || 'art'}
                </span>
              </div>
            )}
          </section>

          {/* Editable WeChat Album Copy & Metadata Card */}
          {copyExpanded && (
            <section className="card" style={{ marginTop: 12, padding: '12px 13px' }} data-testid="album-copy-card">
              <div className="sec-row" style={{ marginBottom: 10 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700 }}>
                  <Icon name="edit" size={14} color="var(--persimmon)" />
                  <span>{t('s6CopyCardTitle')}</span>
                </span>
                <div className="seg-toggle">
                  {([16, 24] as const).map((cap) => (
                    <button
                      key={cap}
                      type="button"
                      className={`seg-opt${editCapacity === cap ? ' active' : ''}`}
                      onClick={() => setEditCapacity(cap)}
                      data-testid={`edit-album-cap-${cap}`}
                    >
                      {cap}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)' }}>
                    {t('s6AlbumTitleLabel')}
                  </span>
                  <input
                    type="text"
                    className="sf-input"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    placeholder={t('s6AlbumTitlePlaceholder')}
                    data-testid="copy-album-title-input"
                  />
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div className="sec-row">
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)' }}>
                      {t('s6CopyPackName')}
                    </span>
                    <span className="num-font" style={{ fontSize: 10.5, color: editPackName.length > 8 ? 'var(--danger)' : 'var(--taupe)' }}>
                      {editPackName.length}/8
                    </span>
                  </div>
                  <input
                    type="text"
                    className="sf-input"
                    maxLength={20}
                    value={editPackName}
                    onChange={(e) => setEditPackName(e.target.value)}
                    data-testid="copy-pack-name-input"
                  />
                  {copySuggestions && copySuggestions.pack_name.length > 1 && (
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 2 }}>
                      {copySuggestions.pack_name.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className="soft-pill white"
                          style={{ fontSize: 11 }}
                          onClick={() => setEditPackName(opt)}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  )}
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div className="sec-row">
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)' }}>
                      {t('s6CopyOneLine')}
                    </span>
                    <span className="num-font" style={{ fontSize: 10.5, color: editOneLine.length > 12 ? 'var(--danger)' : 'var(--taupe)' }}>
                      {editOneLine.length}/12
                    </span>
                  </div>
                  <input
                    type="text"
                    className="sf-input"
                    maxLength={30}
                    value={editOneLine}
                    onChange={(e) => setEditOneLine(e.target.value)}
                    data-testid="copy-one-line-input"
                  />
                  {copySuggestions && copySuggestions.one_line_intro.length > 1 && (
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 2 }}>
                      {copySuggestions.one_line_intro.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className="soft-pill white"
                          style={{ fontSize: 11 }}
                          onClick={() => setEditOneLine(opt)}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  )}
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div className="sec-row">
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)' }}>
                      {t('s6CopyDetail')}
                    </span>
                    <span className="num-font" style={{ fontSize: 10.5, color: editDetailIntro.length > 80 ? 'var(--danger)' : 'var(--taupe)' }}>
                      {editDetailIntro.length}/80
                    </span>
                  </div>
                  <textarea
                    rows={3}
                    className="sf-textarea"
                    style={{ minHeight: 74, fontSize: 13 }}
                    maxLength={160}
                    value={editDetailIntro}
                    onChange={(e) => setEditDetailIntro(e.target.value)}
                    data-testid="copy-detail-intro-input"
                  />
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div className="sec-row">
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)' }}>
                      {t('s6CopyReward')}
                    </span>
                    <span className="num-font" style={{ fontSize: 10.5, color: editRewardPrompt.length > 14 ? 'var(--danger)' : 'var(--taupe)' }}>
                      {editRewardPrompt.length}/14
                    </span>
                  </div>
                  <input
                    type="text"
                    className="sf-input"
                    maxLength={30}
                    value={editRewardPrompt}
                    onChange={(e) => setEditRewardPrompt(e.target.value)}
                    data-testid="copy-reward-prompt-input"
                  />
                  {copySuggestions && copySuggestions.reward_prompt.length > 1 && (
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 2 }}>
                      {copySuggestions.reward_prompt.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className="soft-pill white"
                          style={{ fontSize: 11 }}
                          onClick={() => setEditRewardPrompt(opt)}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  )}
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div className="sec-row">
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--ink-2)' }}>
                      {t('s6CopyForeignNote')}
                    </span>
                    <span className="num-font" style={{ fontSize: 10.5, color: editForeignNote.length > 300 ? 'var(--danger)' : 'var(--taupe)' }}>
                      {editForeignNote.length}/300
                    </span>
                  </div>
                  <textarea
                    rows={2}
                    className="sf-textarea"
                    style={{ minHeight: 54, fontSize: 12.5 }}
                    maxLength={320}
                    value={editForeignNote}
                    onChange={(e) => setEditForeignNote(e.target.value)}
                    data-testid="copy-foreign-note-input"
                  />
                </label>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--ink-2)' }}>
                      {t('s6CopyDesignerName')}
                    </span>
                    <input
                      type="text"
                      className="sf-input"
                      maxLength={20}
                      value={editDesignerName}
                      onChange={(e) => setEditDesignerName(e.target.value)}
                      data-testid="copy-designer-name-input"
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--ink-2)' }}>
                      {t('s6CopyDesignerBio')}
                    </span>
                    <input
                      type="text"
                      className="sf-input"
                      maxLength={60}
                      value={editDesignerBio}
                      onChange={(e) => setEditDesignerBio(e.target.value)}
                      data-testid="copy-designer-bio-input"
                    />
                  </label>
                </div>

                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ width: '100%', height: 40, marginTop: 4 }}
                  disabled={savingCopy}
                  onClick={() => void handleSaveCopyAndMeta()}
                  data-testid="save-album-copy-btn"
                >
                  <Icon name={savingCopy ? 'spinner' : 'check'} size={14} strokeWidth={2.5} />
                  <span>{savingCopy ? t('s6SavingCopy') : t('s6SaveCopyBtn')}</span>
                </button>
              </div>
            </section>
          )}

          {/* 3-Row Readiness Checklist */}
          <section className="card" style={{ marginTop: 12, padding: '12px 13px' }} data-testid="readiness-checklist">
            <div className="sec-row" style={{ marginBottom: 8 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700 }}>
                <Icon name="shield-check" size={14} color="var(--mint)" />
                <span>{t('s6ReadinessTitle')}</span>
              </span>
              <span className={passCount === checkRows.length ? 'safe-pill' : 'warn-pill'}>
                {passCount === checkRows.length
                  ? t('s6ReadinessAllPass', { pass: passCount, total: checkRows.length })
                  : t('s6ReadinessNeedFix', { pass: passCount, total: checkRows.length })}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {checkRows.map((row) => (
                <div
                  key={row.label}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 9,
                    padding: '7px 0',
                    borderTop: '1px solid #F3EDE4',
                  }}
                >
                  <span
                    style={{
                      width: 20,
                      height: 20,
                      borderRadius: '50%',
                      background: row.ok ? 'var(--mint)' : 'var(--amber)',
                      color: '#FFFFFF',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <Icon name={row.ok ? 'check' : 'alert'} size={11} strokeWidth={3} />
                  </span>
                  <span style={{ flex: 1, fontSize: 12.5, fontWeight: 600 }}>{row.label}</span>
                  <span className={row.ok ? 'safe-pill' : 'warn-pill'}>{row.note}</span>
                </div>
              ))}
            </div>
          </section>

          {/* ZIP Package Summary Card */}
          <section
            className="card"
            style={{ marginTop: 12, padding: '11px 12px', display: 'flex', alignItems: 'center', gap: 10, background: '#FFFDF9' }}
            data-testid="zip-summary-card"
          >
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 12,
                background: 'var(--persimmon-soft)',
                border: '1px solid var(--persimmon-ring)',
                color: 'var(--persimmon-deep)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <Icon name="zip" size={20} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="num-font" style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {latestExport?.filename || t('s6ZipTitle')}
              </div>
              <div style={{ fontSize: 11, color: 'var(--taupe)', marginTop: 2 }}>
                {latestExport ? `${latestExport.state.toUpperCase()}` : t('s6ZipNotBuilt')}
              </div>
            </div>
            {latestExport?.bytes && (
              <span className="soft-pill num-font">{formatBytes(latestExport.bytes)}</span>
            )}
          </section>

          {/* Export Share & Save Buttons */}
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: '100%', height: 46, fontSize: 14 }}
              disabled={exportingMode !== null}
              onClick={() => void handleExportZip('share')}
              data-testid="export-share-zip-btn"
            >
              <Icon name="share" size={16} />
              <span>{exportingMode === 'share' ? t('s6Exporting') : t('s6ExportShareBtn')}</span>
            </button>

            <button
              type="button"
              className="btn btn-secondary"
              style={{ width: '100%', height: 44, fontSize: 13.5 }}
              disabled={exportingMode !== null}
              onClick={() => void handleExportZip('save')}
              data-testid="export-save-zip-btn"
            >
              <Icon name="download" size={16} color="var(--persimmon)" />
              <span>{exportingMode === 'save' ? t('s6Exporting') : t('s6ExportSaveBtn')}</span>
            </button>

            <div style={{ textAlign: 'center', fontSize: 10.8, color: 'var(--taupe)', fontWeight: 600 }}>
              {t('s6ExportShareHint')}
            </div>
          </div>
        </>
      )}

      {/* Create Album Modal (Auto-selects unassigned stickers by selected capacity) */}
      {createModalOpen && (
        <ModalPortal>
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={t('s6CreateAlbumTitle')}
            onClick={() => {
              if (!creatingAlbum) setCreateModalOpen(false);
            }}
          >
            <div
              className="modal-sheet"
              style={{ maxHeight: '88dvh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
              onClick={(e) => e.stopPropagation()}
              data-testid="create-album-modal"
            >
              <div className="sec-row" style={{ marginBottom: 12, flexShrink: 0 }}>
                <span style={{ fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                  <Icon name="plus" size={16} color="var(--persimmon)" />
                  <span>{t('s6CreateAlbumTitle')}</span>
                </span>
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={t('close')}
                  disabled={creatingAlbum}
                  onClick={() => setCreateModalOpen(false)}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>

              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 11, paddingRight: 1 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
                  {t('s6AlbumTitleLabel')}
                </span>
                <input
                  type="text"
                  className="sf-input"
                  value={createTitle}
                  onChange={(e) => setCreateTitle(e.target.value)}
                  placeholder={t('s6AlbumTitlePlaceholder')}
                  data-testid="create-album-title-input"
                />
              </label>

              <div>
                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)', marginBottom: 6 }}>
                  {t('s6AlbumCapacityLabel')}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {([16, 24] as const).map((cap) => (
                    <button
                      key={cap}
                      type="button"
                      className={createCap === cap ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                      style={{ flex: 1, height: 38 }}
                      onClick={() => handleChangeCreateCap(cap)}
                      data-testid={`create-album-cap-${cap}`}
                    >
                      {cap === 16 ? t('s6Cap16') : t('s6Cap24')}
                    </button>
                  ))}
                </div>
              </div>

              <div
                className="info-pill"
                style={{ width: '100%', justifyContent: 'flex-start', padding: '7px 10px', whiteSpace: 'normal', lineHeight: 1.4 }}
                data-testid="create-album-autopick-summary"
              >
                <Icon name="sparkle" size={12} />
                <span>
                  {unassignedSlots.length > 0
                    ? t('s6CreateAutoPickSummary', {
                        selected: createPickedIds.length,
                        cap: createCap,
                        avail: unassignedSlots.length,
                      })
                    : t('s6CreateNoUnassigned')}
                </span>
              </div>

              {unassignedSlots.length > 0 && (
                <div
                  style={{
                    maxHeight: 230,
                    overflowY: 'auto',
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, 1fr)',
                    gap: 7,
                    padding: 2,
                  }}
                >
                  {unassignedSlots.map((slot, idx) => {
                    const pickedIdx = createPickedIds.indexOf(slot.id);
                    const picked = pickedIdx >= 0;
                    const thumb = getSlotThumb(slot);
                    return (
                      <button
                        key={slot.id}
                        type="button"
                        className="card"
                        style={{
                          padding: 6,
                          textAlign: 'center',
                          borderColor: picked ? 'var(--persimmon)' : undefined,
                          background: picked ? 'var(--persimmon-soft)' : undefined,
                        }}
                        onClick={() => toggleCreatePickedSlot(slot.id)}
                        data-testid={`create-pick-slot-${slot.id}`}
                      >
                        <div className="sec-row" style={{ marginBottom: 4 }}>
                          <span className="num-font" style={{ fontSize: 9.5, color: 'var(--taupe)' }}>
                            #{String(slot.ordinal ?? slot.ord ?? idx + 1).padStart(2, '0')}
                          </span>
                          {picked && (
                            <span
                              className="num-font"
                              style={{
                                fontSize: 9,
                                fontWeight: 700,
                                color: '#FFFFFF',
                                background: 'var(--persimmon)',
                                padding: '0 5px',
                                borderRadius: 999,
                              }}
                            >
                              {pickedIdx + 1}
                            </span>
                          )}
                        </div>
                        <div
                          className="dot-mat"
                          style={{
                            height: 52,
                            borderRadius: 9,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          {thumb ? (
                            <CachedStickerImg src={thumb} alt={getSlotName(slot)} style={{ width: 46, height: 46, objectFit: 'contain' }} />
                          ) : (
                            <Icon name="image" size={16} color="var(--taupe-soft)" />
                          )}
                        </div>
                        <div style={{ fontSize: 10.5, fontWeight: 600, marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {getSlotName(slot)}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              </div>

              <div style={{ display: 'flex', gap: 10, marginTop: 12, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ flex: 1 }}
                  disabled={creatingAlbum}
                  onClick={() => setCreateModalOpen(false)}
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ flex: 1.4 }}
                  disabled={creatingAlbum}
                  onClick={() => void handleConfirmCreateAlbum()}
                  data-testid="confirm-create-album-btn"
                >
                  <Icon name={creatingAlbum ? 'spinner' : 'check'} size={15} strokeWidth={2.5} />
                  <span>
                    {creatingAlbum
                      ? t('s6CreatingAlbum')
                      : t('s6CreateAlbumSubmit', { count: createPickedIds.length })}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Manage Album Stickers Modal (Pick, Auto-fill Unassigned, Reorder) */}
      {slotsModalOpen && activeAlbum && (
        <ModalPortal>
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={t('s6SlotsModalTitle')}
            onClick={() => {
              if (!savingSlots) setSlotsModalOpen(false);
            }}
          >
            <div
              className="modal-sheet"
              style={{ maxHeight: '88dvh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
              onClick={(e) => e.stopPropagation()}
              data-testid="album-slots-modal"
            >
            <div className="sec-row" style={{ marginBottom: 6 }}>
              <span style={{ fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <Icon name="board" size={16} color="var(--persimmon)" />
                <span>{t('s6SlotsModalTitle')}</span>
              </span>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                disabled={savingSlots}
                onClick={() => setSlotsModalOpen(false)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>

            <div className="sec-row" style={{ marginBottom: 10, gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11.5, color: 'var(--taupe)', fontWeight: 600 }}>
                {t('s6SlotsModalSub', { count: draftSlotIds.length, cap: draftSlotsCap })}
              </span>
              <div className="seg-toggle">
                {([16, 24] as const).map((cap) => (
                  <button
                    key={cap}
                    type="button"
                    className={`seg-opt${draftSlotsCap === cap ? ' active' : ''}`}
                    onClick={() => {
                      if (cap < draftSlotIds.length) {
                        setDraftSlotIds((prev) => prev.slice(0, cap));
                      }
                      setDraftSlotsCap(cap);
                    }}
                  >
                    {cap}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ flex: 1, height: 34, fontSize: 12 }}
                onClick={handleAutoFillDraftSlots}
                data-testid="auto-fill-unassigned-btn"
              >
                <Icon name="sparkle" size={12} color="var(--persimmon)" />
                <span>{t('s6AutoFillUnassigned')}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ height: 34, fontSize: 12 }}
                onClick={() => setDraftSlotIds([])}
                data-testid="clear-album-slots-btn"
              >
                <span>{t('s6ClearSelection')}</span>
              </button>
            </div>

            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 7, paddingRight: 2 }}>
              {slots.map((slot, idx) => {
                const posIdx = draftSlotIds.indexOf(slot.id);
                const selected = posIdx >= 0;
                const otherAlbum = otherAlbumsAssignedMap.get(slot.id);
                const thumb = getSlotThumb(slot);

                return (
                  <div
                    key={slot.id}
                    className="card"
                    style={{
                      padding: '7px 9px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 9,
                      borderColor: selected ? 'var(--persimmon)' : undefined,
                      background: selected ? '#FFF8F4' : undefined,
                    }}
                    data-testid={`album-slot-option-${slot.id}`}
                  >
                    <button
                      type="button"
                      className={`slot-check${selected ? ' checked' : ''}`}
                      aria-pressed={selected}
                      aria-label={getSlotName(slot)}
                      onClick={() => toggleDraftSlot(slot.id)}
                      data-testid={`album-slot-toggle-${slot.id}`}
                    >
                      {selected && <Icon name="check" size={12} strokeWidth={3} />}
                    </button>

                    <div
                      className="dot-mat"
                      style={{
                        width: 40,
                        height: 40,
                        borderRadius: 10,
                        border: '1px solid #EAE0D2',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      {thumb ? (
                        <CachedStickerImg src={thumb} alt={getSlotName(slot)} style={{ width: 34, height: 34, objectFit: 'contain' }} />
                      ) : (
                        <Icon name="image" size={15} color="var(--taupe-soft)" />
                      )}
                    </div>

                    <button
                      type="button"
                      style={{ flex: 1, minWidth: 0, textAlign: 'left' }}
                      onClick={() => toggleDraftSlot(slot.id)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                        <span className="num-font" style={{ fontSize: 10.5, color: 'var(--taupe)' }}>
                          #{String(slot.ordinal ?? slot.ord ?? idx + 1).padStart(2, '0')}
                        </span>
                        <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--ink)' }}>
                          {getSlotName(slot)}
                        </span>
                        {selected ? (
                          <span
                            className="num-font"
                            style={{
                              fontSize: 9.5,
                              fontWeight: 700,
                              color: 'var(--persimmon-deep)',
                              background: 'var(--persimmon-soft)',
                              border: '1px solid var(--persimmon-ring)',
                              padding: '0.5px 6px',
                              borderRadius: 999,
                            }}
                          >
                            {t('s6SlotSelectedTag', { pos: posIdx + 1 })}
                          </span>
                        ) : otherAlbum ? (
                          <span className="soft-pill" style={{ fontSize: 9.5 }}>
                            {t('s6SlotInOtherAlbumTag', { album: otherAlbum.title || otherAlbum.name || otherAlbum.id })}
                          </span>
                        ) : (
                          <span className="safe-pill" style={{ fontSize: 9.5 }}>
                            {t('s6SlotUnassignedTag')}
                          </span>
                        )}
                      </div>
                      {getSlotCaption(slot) && (
                        <div style={{ fontSize: 11, color: 'var(--taupe)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {getSlotCaption(slot)}
                        </div>
                      )}
                    </button>

                    {selected && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <button
                          type="button"
                          aria-label={t('s2MoveUp')}
                          disabled={posIdx === 0}
                          style={{ color: 'var(--taupe)', padding: 2, opacity: posIdx === 0 ? 0.35 : 1 }}
                          onClick={() => moveDraftSlot(slot.id, -1)}
                        >
                          <Icon name="arrow-up" size={12} />
                        </button>
                        <button
                          type="button"
                          aria-label={t('s2MoveDown')}
                          disabled={posIdx === draftSlotIds.length - 1}
                          style={{ color: 'var(--taupe)', padding: 2, opacity: posIdx === draftSlotIds.length - 1 ? 0.35 : 1 }}
                          onClick={() => moveDraftSlot(slot.id, 1)}
                        >
                          <Icon name="arrow-down" size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div style={{ display: 'flex', gap: 10, marginTop: 12, flexShrink: 0 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={savingSlots}
                onClick={() => setSlotsModalOpen(false)}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1.4 }}
                disabled={savingSlots}
                onClick={() => void handleSaveAlbumSlots()}
                data-testid="save-album-slots-btn"
              >
                <Icon name={savingSlots ? 'spinner' : 'check'} size={15} strokeWidth={2.5} />
                <span>{savingSlots ? t('s6SavingSlots') : t('save')}</span>
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Enlarged Guide Art Preview & Agent Feedback Modal */}
      {previewArtMeta && (
        <ModalPortal>
          <div
            className="modal-backdrop center"
            role="dialog"
            aria-modal="true"
            aria-label={t(previewArtMeta.labelKey)}
            onClick={() => {
              if (!submittingArtFeedback && !renderingRole) setPreviewArtMeta(null);
            }}
          >
          <div
            className="modal-sheet"
            style={{ maxWidth: 420, width: '92%' }}
            onClick={(e) => e.stopPropagation()}
            data-testid="art-preview-modal"
          >
            <div className="sec-row" style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 16, fontWeight: 700 }}>{t(previewArtMeta.labelKey)}</span>
                <span className="soft-pill num-font">
                  {previewArtItem ? `${previewArtItem.width}x${previewArtItem.height}` : previewArtMeta.dim}
                </span>
              </div>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                disabled={submittingArtFeedback || Boolean(renderingRole)}
                onClick={() => setPreviewArtMeta(null)}
                data-testid="art-preview-close-btn"
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div
              className="dot-mat"
              style={{
                borderRadius: 16,
                border: '1px solid #EAE1D3',
                minHeight: 168,
                maxHeight: 260,
                padding: 12,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
              }}
            >
              {previewArtItem?.url ? (
                <CachedStickerImg
                  src={previewArtItem.url}
                  alt={t(previewArtMeta.labelKey)}
                  style={{ maxWidth: '100%', maxHeight: 236, objectFit: 'contain' }}
                />
              ) : (
                <Icon name="image" size={36} color="var(--taupe-soft)" />
              )}
            </div>

            <div style={{ marginTop: 12 }}>
              <textarea
                className="sf-textarea"
                style={{ minHeight: 74, fontSize: 13 }}
                maxLength={2000}
                placeholder={t('s6ArtFeedbackPlaceholder')}
                value={artFeedback}
                onChange={(e) => setArtFeedback(e.target.value)}
                data-testid="art-feedback-input"
              />
            </div>

            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={submittingArtFeedback || !activeAlbum}
                onClick={() => void handleSubmitArtFeedback()}
                data-testid="art-feedback-submit-btn"
              >
                <Icon name="send" size={15} />
                <span>
                  {submittingArtFeedback ? t('s6ArtFeedbackSubmitting') : t('s6ArtFeedbackSubmitBtn')}
                </span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ width: '100%', height: 38 }}
                disabled={Boolean(renderingRole) || submittingArtFeedback || !activeAlbum}
                onClick={() => void handleRerenderArt(previewArtMeta.role)}
                data-testid="art-rerender-btn"
              >
                <Icon name="refresh" size={13} color="var(--taupe)" />
                <span>{renderingRole === previewArtMeta.role ? t('loading') : t('s6ArtResetDefaultBtn')}</span>
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
}
