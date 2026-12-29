import { useCallback, useEffect, useRef, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { ModalPortal } from '../components/ModalPortal';
import { errorText } from '../i18n/errors';
import { hapticSuccess, hapticTap } from '../native/haptics';
import {
  getAdoptedChampionId,
  isBatchCompleted,
  isBoardBatch,
  resolveBoardSlotStatus,
  resolveGifPreviewUrl,
  resolveSlotProgressPct,
  resolveSlotStageKey,
} from '../net/batchProgress';
import {
  buildCanvasPatchOps,
  buildForkPayload,
  clampNum,
  DEFAULT_RECIPE,
  isCaptionDirty,
  normalizeRecipe,
  RECIPE_BOUNDS,
  sanitizeCaptionText,
} from '../net/patchOps';
import { getSlotName } from '../net/slotLabels';
import type { CaptionAnim, FineTuneRecipe, SlotCandidate, SlotComment } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

interface FineTuneScreenProps {
  slotId: string;
  candidateId?: string;
}

type BackdropMode = 'checker' | 'wechat_light' | 'wechat_dark';

interface ActivePointer {
  id: number;
  x: number;
  y: number;
}

const LOGICAL_SIZE = 480;
const BACKING_SIZE = 960;

export function FineTuneScreen({ slotId, candidateId: initialCandidateId }: FineTuneScreenProps) {
  const t = useT();
  const popSubScreen = useUiStore((s) => s.popSubScreen);
  const pushSubScreen = useUiStore((s) => s.pushSubScreen);
  const showToast = useUiStore((s) => s.showToast);

  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const slots = useStudioStore((s) => s.slots);
  const batches = useStudioStore((s) => s.batches);
  const threads = useStudioStore((s) => s.threads);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const refreshSlotsOnly = useStudioStore((s) => s.refreshSlotsOnly);
  const adjustSlotOpenCommentsLocal = useStudioStore((s) => s.adjustSlotOpenCommentsLocal);
  const slot = slots.find((s) => s.id === slotId);

  const [candidate, setCandidate] = useState<SlotCandidate | null>(
    slot?.champion ?? slot?.latest_candidate ?? null,
  );

  const [baseRecipe, setBaseRecipe] = useState<FineTuneRecipe>(() =>
    normalizeRecipe(candidate?.recipe, slot?.caption || ''),
  );
  const [draft, setDraft] = useState<FineTuneRecipe>(() =>
    normalizeRecipe(candidate?.recipe, slot?.caption || ''),
  );
  const [history, setHistory] = useState<FineTuneRecipe[]>([]);
  const [future, setFuture] = useState<FineTuneRecipe[]>([]);

  const [backdrop, setBackdrop] = useState<BackdropMode>('checker');
  const [showGuides, setShowGuides] = useState(true);
  const [saving, setSaving] = useState(false);
  const [startingGen, setStartingGen] = useState(false);
  const [cancellingGen, setCancellingGen] = useState(false);
  const saveLockRef = useRef(false);
  const [forkedCandidate, setForkedCandidate] = useState<{ id: string; seq: number } | null>(null);

  // Lightweight per-sticker comment modal right inside the sticker detail view
  const [commentModalOpen, setCommentModalOpen] = useState(false);
  const [commentText, setCommentText] = useState('');
  const [slotComments, setSlotComments] = useState<SlotComment[]>([]);
  const [loadingSlotComments, setLoadingSlotComments] = useState(false);
  const [savingComment, setSavingComment] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pointersRef = useRef<Map<number, ActivePointer>>(new Map());
  const gestureStartRef = useRef<{
    offset: [number, number];
    scale: number;
    cx: number;
    cy: number;
    dist: number;
  } | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const resolvedCandidateId =
    initialCandidateId ||
    candidate?.id ||
    slot?.champion_id ||
    slot?.champion_candidate_id ||
    slot?.champion?.id ||
    slot?.latest_candidate?.id;

  const hasPendingAgentThread = threads.some(
    (th) => th.scope === 'slot' && th.slot_id === slotId && th.status === 'pending',
  );
  const liveGifUrl = resolveGifPreviewUrl(candidate, slot);
  const slotBoardStatus = slot ? resolveBoardSlotStatus(slot, hasPendingAgentThread ? new Set([slotId]) : null) : 'draft';
  const isSlotGenerating = slotBoardStatus === 'gen';
  const genPct = slot ? resolveSlotProgressPct(slot) : 12;
  const genStageKey = slot ? resolveSlotStageKey(slot) : 'keyframe';
  const genStageLabel =
    genStageKey === 'video'
      ? t('s3StageVideo')
      : genStageKey === 'matte'
        ? t('s3StageMatte')
        : genStageKey === 'assemble'
          ? t('s3StageAssemble')
          : t('s3StageKeyframe');
  const openCommentsCount = slot?.open_comments ?? 0;

  const handleGenerateSingleSlot = async () => {
    if (!activeProjectId || !slot || startingGen) return;
    setStartingGen(true);
    try {
      await getRuntime().api.sendAgentEmail({
        project_id: activeProjectId,
        scope: 'batch_generate',
        slot_ids: [slot.id],
        include_current_asset: true,
      });
      void hapticSuccess();
      showToast(t('s2BatchDispatchedToast', { count: 1 }), 'mint');
      await refreshProjectData(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setStartingGen(false);
    }
  };

  const handleCancelSingleSlot = async () => {
    if (!activeProjectId || !slot || cancellingGen) return;
    setCancellingGen(true);
    try {
      const api = getRuntime().api;
      let didCancel = false;
      if (slot.active_job?.id) {
        await api.cancelJob(slot.active_job.id);
        didCancel = true;
      }
      if (hasPendingAgentThread) {
        await api.cancelAgentThreads({
          project_id: activeProjectId,
          scope: 'slot',
          slot_ids: [slot.id],
        });
        didCancel = true;
      }
      if (!didCancel) {
        const activeBatch = batches.find((b) => isBoardBatch(b) && !isBatchCompleted(b));
        if (activeBatch) {
          await api.cancelBatch(activeBatch.id);
        }
      }
      void hapticSuccess();
      showToast(t('s4CancelGenDone'), 'mint');
      await refreshProjectData(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setCancellingGen(false);
    }
  };

  const commitDraft = useCallback((next: FineTuneRecipe, recordHistory = true) => {
    setDraft((prev) => {
      if (recordHistory) {
        setHistory((h) => [...h.slice(-24), prev]);
        setFuture([]);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!resolvedCandidateId) return;
    void getRuntime()
      .api.getCandidate(resolvedCandidateId)
      .then((cand) => {
        if (cancelled || !cand) return;
        setCandidate(cand);
        const norm = normalizeRecipe(cand.recipe, slot?.caption || '');
        setBaseRecipe(norm);
        setDraft(norm);
        setHistory([]);
        setFuture([]);
      })
      .catch(() => undefined);

    if (typeof document !== 'undefined' && document.fonts?.load) {
      void document.fonts.load('400 48px LongZhuTi').catch(() => undefined);
      void document.fonts.load('400 48px ZCOOLKuaiLe').catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [resolvedCandidateId, slot?.caption]);

  const scaleRatio = draft.extra_scale / Math.max(0.1, baseRecipe.extra_scale);
  const dx = draft.offset_480[0] - baseRecipe.offset_480[0];
  const dy = draft.offset_480[1] - baseRecipe.offset_480[1];
  const capDirty = isCaptionDirty(baseRecipe, draft);
  const bandTop = candidate?.recipe?.caption?.band_top_480 ?? 388;
  const bottomClipPct = Math.max(0, Math.min(45, ((LOGICAL_SIZE - bandTop) / LOGICAL_SIZE) * 100));

  // Transparent Canvas Overlay: Guides + Live Caption Preview on top of the live animated 480px GIF
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const animateCaption = Boolean(
      capDirty && draft.caption_enabled && draft.caption_text.trim() && draft.caption_anim !== 'static',
    );
    const startMs = performance.now();
    const cycleMs = 2000;
    const frameCount = 20;
    let rafId = 0;

    const drawOverlay = (now: number) => {
      const curDraft = draftRef.current;
      const curScale = curDraft.extra_scale / Math.max(0.1, baseRecipe.extra_scale);
      const curDx = curDraft.offset_480[0] - baseRecipe.offset_480[0];
      const curDy = curDraft.offset_480[1] - baseRecipe.offset_480[1];
      const curCapDirty = isCaptionDirty(baseRecipe, curDraft);

      ctx.save();
      ctx.setTransform(BACKING_SIZE / LOGICAL_SIZE, 0, 0, BACKING_SIZE / LOGICAL_SIZE, 0, 0);
      ctx.clearRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);

      // 1. Live Caption Overlay (only when caption changed; otherwise baked GIF renders original caption)
      if (curCapDirty && curDraft.caption_enabled && curDraft.caption_text.trim()) {
        const text = curDraft.caption_text.trim();
        const chars = Array.from(text);
        const baseFont = chars.length <= 4 ? 77 : 69;
        const fontSize = Math.max(24, Math.round(baseFont * curDraft.caption_size_scale));
        const yPos = curDraft.caption_y_480;

        const capStyle = candidate?.recipe?.caption?.style;
        const primaryFontFile = capStyle?.fonts?.[0] ?? '';
        const fontFamily = primaryFontFile.startsWith('ZCOOLKuaiLe') ? 'ZCOOLKuaiLe' : 'LongZhuTi';
        const capFill = capStyle?.fill || '#DC3C22';
        const capStroke = capStyle?.stroke || '#FFFFFF';

        ctx.save();
        ctx.font = `400 ${fontSize}px '${fontFamily}', 'Noto Sans SC', sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.lineWidth = Math.max(7, Math.round(fontSize * 0.16));
        ctx.strokeStyle = capStroke;
        ctx.fillStyle = capFill;

        const phase = ((now - startMs) % cycleMs) / cycleMs;
        const frameIdx = Math.floor(phase * frameCount);

        if (curDraft.caption_anim === 'bounce') {
          const bounceY = Math.sin(phase * Math.PI * 2) * -8;
          ctx.strokeText(text, 240, yPos + bounceY);
          ctx.fillText(text, 240, yPos + bounceY);
        } else if (curDraft.caption_anim === 'pop_stagger' && frameIdx > 0 && chars.length > 1) {
          const widths = chars.map((ch) => ctx.measureText(ch).width);
          const totalW = widths.reduce((a, b) => a + b, 0);
          let cursorX = 240 - totalW / 2;
          for (let i = 0; i < chars.length; i++) {
            const cw = widths[i];
            const cx = cursorX + cw / 2;
            const charPhase = (phase * chars.length - i + chars.length) % chars.length;
            const popScale = charPhase < 0.8 ? 1 + Math.sin((charPhase / 0.8) * Math.PI) * 0.14 : 1;
            ctx.save();
            ctx.translate(cx, yPos);
            ctx.scale(popScale, popScale);
            ctx.strokeText(chars[i], 0, 0);
            ctx.fillText(chars[i], 0, 0);
            ctx.restore();
            cursorX += cw;
          }
        } else {
          ctx.strokeText(text, 240, yPos);
          ctx.fillText(text, 240, yPos);
        }
        ctx.restore();
      }

      // 2. Guides Overlay (Safe Zone, Vertical Center, Baseline, 4-Corner Handles)
      if (showGuides) {
        ctx.save();
        ctx.setLineDash([6, 5]);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(46, 124, 246, 0.55)';
        ctx.strokeRect(24, 24, LOGICAL_SIZE - 48, LOGICAL_SIZE - 48);

        ctx.strokeStyle = 'rgba(240, 90, 55, 0.45)';
        ctx.beginPath();
        ctx.moveTo(240, 24);
        ctx.lineTo(240, LOGICAL_SIZE - 24);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(240, 90, 55, 0.6)';
        ctx.beginPath();
        ctx.moveTo(24, curDraft.caption_y_480 - 44);
        ctx.lineTo(LOGICAL_SIZE - 24, curDraft.caption_y_480 - 44);
        ctx.stroke();

        const boxW = 280 * curScale;
        const boxH = 260 * curScale;
        const boxX = 240 + curDx - boxW / 2;
        const boxY = 215 + curDy - boxH / 2;
        ctx.setLineDash([]);
        ctx.strokeStyle = '#F05A37';
        ctx.lineWidth = 1.8;
        ctx.strokeRect(boxX, boxY, boxW, boxH);

        const corners: Array<[number, number]> = [
          [boxX, boxY],
          [boxX + boxW, boxY],
          [boxX, boxY + boxH],
          [boxX + boxW, boxY + boxH],
        ];
        for (const [cx, cy] of corners) {
          ctx.beginPath();
          ctx.arc(cx, cy, 6.5, 0, Math.PI * 2);
          ctx.fillStyle = '#FFFFFF';
          ctx.fill();
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = '#F05A37';
          ctx.stroke();
        }
        ctx.restore();
      }

      ctx.restore();

      if (animateCaption) {
        rafId = requestAnimationFrame(drawOverlay);
      }
    };

    rafId = requestAnimationFrame(drawOverlay);
    return () => cancelAnimationFrame(rafId);
  }, [showGuides, baseRecipe, draft, capDirty, candidate]);

  // 1-finger drag + 2-finger pinch pointer gesture handlers
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { id: e.pointerId, x: e.clientX, y: e.clientY });
    const pts = Array.from(pointersRef.current.values());
    if (pts.length === 1) {
      gestureStartRef.current = {
        offset: [...draft.offset_480],
        scale: draft.extra_scale,
        cx: pts[0].x,
        cy: pts[0].y,
        dist: 0,
      };
    } else if (pts.length >= 2) {
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      gestureStartRef.current = {
        offset: [...draft.offset_480],
        scale: draft.extra_scale,
        cx: (pts[0].x + pts[1].x) / 2,
        cy: (pts[0].y + pts[1].y) / 2,
        dist: Math.max(1, dist),
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointersRef.current.has(e.pointerId) || !gestureStartRef.current) return;
    pointersRef.current.set(e.pointerId, { id: e.pointerId, x: e.clientX, y: e.clientY });

    const rect = e.currentTarget.getBoundingClientRect();
    const pxRatio = LOGICAL_SIZE / Math.max(1, rect.width);
    const pts = Array.from(pointersRef.current.values());
    const start = gestureStartRef.current;

    if (pts.length === 1) {
      const moveDx = Math.round((pts[0].x - start.cx) * pxRatio);
      const moveDy = Math.round((pts[0].y - start.cy) * pxRatio);
      const nextX = clampNum(start.offset[0] + moveDx, RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX);
      const nextY = clampNum(start.offset[1] + moveDy, RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX);
      setDraft((prev) => ({ ...prev, offset_480: [nextX, nextY] }));
    } else if (pts.length >= 2 && start.dist > 0) {
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const nextScale =
        Math.round(
          clampNum(
            start.scale * (dist / start.dist),
            RECIPE_BOUNDS.EXTRA_SCALE_MIN,
            RECIPE_BOUNDS.EXTRA_SCALE_MAX,
          ) * 100,
        ) / 100;
      setDraft((prev) => ({ ...prev, extra_scale: nextScale }));
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size === 0) {
      gestureStartRef.current = null;
    }
  };

  const handleUndo = () => {
    if (history.length === 0) return;
    const prev = history[history.length - 1];
    setHistory((h) => h.slice(0, -1));
    setFuture((f) => [draft, ...f]);
    setDraft(prev);
  };

  const handleRedo = () => {
    if (future.length === 0) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setHistory((h) => [...h, draft]);
    setDraft(next);
  };

  const handleAlignSpec = () => {
    void hapticTap();
    commitDraft({
      ...draft,
      extra_scale: 1.0,
      offset_480: [0, 0],
      caption_y_480: DEFAULT_RECIPE.caption_y_480,
    });
  };

  const nudgeOffset = (axis: 0 | 1, delta: number) => {
    void hapticTap();
    const next: [number, number] = [...draft.offset_480];
    next[axis] = Math.round(
      clampNum(next[axis] + delta, RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX),
    );
    commitDraft({ ...draft, offset_480: next });
  };

  const openCommentModal = async () => {
    void hapticTap();
    setCommentModalOpen(true);
    setCommentText('');
    setSlotComments([]);
    setLoadingSlotComments(true);
    try {
      const list = await getRuntime().api.getSlotComments(slotId);
      setSlotComments(list.filter((c) => c.status === 'open'));
    } catch {
      setSlotComments([]);
    } finally {
      setLoadingSlotComments(false);
    }
  };

  const handleSaveSlotComment = async () => {
    if (savingComment) return;
    const trimmed = commentText.trim();
    if (!trimmed) {
      showToast(t('s3CommentNeedText'), 'amber');
      return;
    }
    setSavingComment(true);
    try {
      await getRuntime().api.createSlotComment(slotId, {
        candidate_id: resolvedCandidateId || undefined,
        text: trimmed,
        chips: [],
        author: 'user',
      });
      adjustSlotOpenCommentsLocal(slotId, 1);
      void hapticSuccess();
      showToast(t('s3CommentSavedToast'), 'mint');
      setCommentText('');
      setCommentModalOpen(false);
      void refreshSlotsOnly(activeProjectId ?? undefined);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setSavingComment(false);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    try {
      await getRuntime().api.deleteComment(commentId);
      setSlotComments((prev) => prev.filter((c) => c.id !== commentId));
      adjustSlotOpenCommentsLocal(slotId, -1);
      void hapticTap();
      void refreshSlotsOnly(activeProjectId ?? undefined);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    }
  };

  const patchOps = buildCanvasPatchOps(baseRecipe, draft);
  const nextSeq = (candidate?.seq ?? 1) + 1;

  const handleSaveFork = async () => {
    if (!resolvedCandidateId || saving || saveLockRef.current) return;
    if (patchOps.length === 0) {
      showToast(t('s4NoChanges'), 'ink');
      return;
    }
    saveLockRef.current = true;
    setSaving(true);
    try {
      const payload = buildForkPayload(baseRecipe, draft, t('s4ForkLabel', { seq: nextSeq }));
      const res = await getRuntime().api.forkCandidate(resolvedCandidateId, payload);
      void hapticSuccess();
      setForkedCandidate({ id: res.candidate_id, seq: res.seq ?? nextSeq });
      showToast(t('s4ForkSuccess', { seq: res.seq ?? nextSeq }), 'mint', {
        durationMs: 6000,
        actionLabel: t('s4GoPkBtn'),
        onAction: () =>
          pushSubScreen({
            type: 'version-pk',
            slotId,
            leftId: resolvedCandidateId,
            rightId: res.candidate_id,
          }),
      });
      await refreshProjectData();
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  const backdropClass =
    backdrop === 'wechat_light'
      ? 'wysiwyg-bg-wechat-light'
      : backdrop === 'wechat_dark'
        ? 'wysiwyg-bg-wechat-dark'
        : 'wysiwyg-bg-checker';
  const dxPct = (dx / LOGICAL_SIZE) * 100;
  const dyPct = (dy / LOGICAL_SIZE) * 100;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }} data-testid="screen-fine-tune">
      {/* Sub-Nav */}
      <div className="sub-nav">
        <div className="sub-nav-left">
          <button
            type="button"
            className="icon-btn sm"
            onClick={() => popSubScreen()}
            aria-label={t('back')}
            data-testid="finetune-back-btn"
          >
            <Icon name="chevron-left" size={16} />
          </button>
          <span className="sub-nav-title">
            #{String(slot?.ordinal ?? slot?.ord ?? 1).padStart(2, '0')} {getSlotName(slot) || t('s4Title')}
          </span>
        </div>

        <div className="header-actions" style={{ gap: 6 }}>
          {((slot?.candidate_count ?? 0) > 1 || (slot?.candidates?.length ?? 0) > 1) && (
            <button
              type="button"
              className="safe-pill"
              style={{ padding: '4px 8px', fontSize: 11 }}
              data-testid="finetune-open-pk-btn"
              onClick={() => {
                void hapticTap();
                pushSubScreen({
                  type: 'version-pk',
                  slotId,
                  leftId: resolvedCandidateId || undefined,
                });
              }}
            >
              <span>PK ({Math.max(2, slot?.candidate_count ?? slot?.candidates?.length ?? 2)})</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn sm"
            disabled={history.length === 0}
            onClick={handleUndo}
            aria-label={t('undo')}
          >
            <Icon name="undo" size={14} />
          </button>
          <button
            type="button"
            className="icon-btn sm"
            disabled={future.length === 0}
            onClick={handleRedo}
            aria-label={t('redo')}
          >
            <Icon name="redo" size={14} />
          </button>
        </div>
      </div>

      <div className="sf-scroll sub-screen">
        {/* Backdrop & Guide Toggle Row */}
        <div className="sec-row" style={{ marginBottom: 10 }}>
          <div className="seg-toggle">
            {(
              [
                { id: 'checker', label: t('s4BgChecker') },
                { id: 'wechat_light', label: t('s4BgWechatLight') },
                { id: 'wechat_dark', label: t('s4BgWechatDark') },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`seg-opt${backdrop === opt.id ? ' active' : ''}`}
                data-testid={`bg-opt-${opt.id}`}
                onClick={() => setBackdrop(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="soft-pill white"
            style={{ color: showGuides ? 'var(--sky-deep)' : 'var(--taupe)' }}
            onClick={() => setShowGuides((v) => !v)}
          >
            {showGuides ? t('s4GuidesOn') : t('s4GuidesOff')}
          </button>
        </div>

        {/* Large Live 480px Animated GIF Stage + Interactive Guides/Caption Canvas Overlay */}
        <div className={`wysiwyg-frame ${backdropClass}`}>
          {liveGifUrl ? (
            <CachedStickerImg
              src={liveGifUrl}
              alt={getSlotName(slot) || t('s4Title')}
              className="wysiwyg-gif-layer"
              testId="finetune-gif-preview"
              style={{
                transform: `translate(${dxPct}%, ${dyPct}%) scale(${scaleRatio})`,
                ...(capDirty ? { clipPath: `inset(0 0 ${bottomClipPct}% 0)` } : {}),
              }}
            />
          ) : (
            <div
              data-testid="finetune-empty-state"
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                padding: 24,
                textAlign: 'center',
                background: 'rgba(251, 248, 243, 0.92)',
                zIndex: 3,
              }}
            >
              {isSlotGenerating ? (
                <>
                  <Icon name="spinner" size={28} color="var(--sky-deep)" />
                  <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--ink)' }}>
                    {hasPendingAgentThread && !slot?.active_job ? t('s4AgentGeneratingTitle') : t('s4GeneratingTitle')}
                  </div>
                  <div className="info-pill num-font" style={{ fontSize: 12 }}>
                    {hasPendingAgentThread && !slot?.active_job
                      ? t('s3AgentSlotPending')
                      : t('s4GeneratingStage', { stage: genStageLabel, pct: genPct })}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--taupe)', maxWidth: 260, lineHeight: 1.5 }}>
                    {t('s4GeneratingDesc')}
                  </div>
                  <button
                    type="button"
                    className="btn btn-danger-soft btn-sm"
                    style={{ marginTop: 4 }}
                    disabled={cancellingGen}
                    onClick={() => void handleCancelSingleSlot()}
                    data-testid="finetune-cancel-gen-btn"
                  >
                    <Icon name={cancellingGen ? 'spinner' : 'close'} size={13} />
                    <span>{cancellingGen ? t('s3CancellingTask') : t('s4CancelGenBtn')}</span>
                  </button>
                </>
              ) : (
                <>
                  <Icon name="sparkle" size={28} color="var(--persimmon)" />
                  <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--ink)' }}>
                    {t('s4NotGeneratedTitle')}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--taupe)', maxWidth: 260, lineHeight: 1.5 }}>
                    {t('s4NotGeneratedDesc')}
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    style={{ marginTop: 4 }}
                    disabled={startingGen || !activeProjectId}
                    onClick={() => void handleGenerateSingleSlot()}
                    data-testid="finetune-generate-now-btn"
                  >
                    <Icon name={startingGen ? 'spinner' : 'bolt'} size={14} />
                    <span>{startingGen ? t('s2BatchStarting') : t('s4GenerateNowBtn')}</span>
                  </button>
                </>
              )}
            </div>
          )}

          {liveGifUrl && (
            <canvas
              ref={canvasRef}
              width={BACKING_SIZE}
              height={BACKING_SIZE}
              className="wysiwyg-canvas"
              data-testid="finetune-canvas"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            />
          )}

          {liveGifUrl && (
            <span
              className="num-font"
              style={{
                position: 'absolute',
                top: 8,
                left: 10,
                fontSize: 10,
                color: 'var(--taupe)',
                background: 'rgba(255,255,255,0.88)',
                border: '1px solid #E5DCD0',
                padding: '2px 7px',
                borderRadius: 7,
                pointerEvents: 'none',
              }}
            >
              {t('s4GifBadge')}
            </span>
          )}
        </div>

        {/* Controls: Size & Position */}
        <section className="card" style={{ marginTop: 12, padding: '12px 13px' }}>
          <div className="sec-row" style={{ marginBottom: 10 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700 }}>
              <Icon name="move" size={14} color="var(--persimmon)" />
              <span>{t('s4SizePosTitle')}</span>
            </span>
            <button
              type="button"
              className="soft-pill"
              style={{ background: 'var(--persimmon-soft)', borderColor: 'var(--persimmon-ring)', color: 'var(--persimmon-deep)' }}
              onClick={handleAlignSpec}
              data-testid="align-spec-btn"
            >
              <Icon name="align" size={11} />
              <span>{t('s4AlignStdBtn')}</span>
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--taupe)', width: 38 }}>
              {t('s4ScaleLabel')}
            </span>
            <input
              type="range"
              className="sf-range"
              min={RECIPE_BOUNDS.EXTRA_SCALE_MIN}
              max={RECIPE_BOUNDS.EXTRA_SCALE_MAX}
              step={0.02}
              value={draft.extra_scale}
              onChange={(e) =>
                commitDraft({ ...draft, extra_scale: Number(e.target.value) }, false)
              }
              data-testid="scale-slider"
            />
            <span className="num-font" style={{ width: 44, textAlign: 'right', fontSize: 12.5 }}>
              {Math.round(draft.extra_scale * 100)}%
            </span>
          </div>

          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--taupe)', width: 38 }}>
              {t('s4OffsetLabel')}
            </span>
            <div className="nudge-pill">
              <button type="button" className="nudge-btn" onClick={() => nudgeOffset(0, -4)} data-testid="nudge-x-minus">
                -
              </button>
              <span className="num-font">
                X {draft.offset_480[0] >= 0 ? `+${draft.offset_480[0]}` : draft.offset_480[0]}
              </span>
              <button type="button" className="nudge-btn" onClick={() => nudgeOffset(0, 4)} data-testid="nudge-x-plus">
                +
              </button>
            </div>
            <div className="nudge-pill">
              <button type="button" className="nudge-btn" onClick={() => nudgeOffset(1, -4)} data-testid="nudge-y-minus">
                -
              </button>
              <span className="num-font">
                Y {draft.offset_480[1] >= 0 ? `+${draft.offset_480[1]}` : draft.offset_480[1]}
              </span>
              <button type="button" className="nudge-btn" onClick={() => nudgeOffset(1, 4)} data-testid="nudge-y-plus">
                +
              </button>
            </div>
            <button
              type="button"
              style={{ fontSize: 11, fontWeight: 600, color: 'var(--taupe-soft)' }}
              onClick={() => commitDraft(baseRecipe)}
            >
              {t('reset')}
            </button>
          </div>
        </section>

        {/* Controls: Caption */}
        <section className="card" style={{ marginTop: 10, padding: '12px 13px' }}>
          <div className="sec-row" style={{ marginBottom: 10 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700 }}>
              <Icon name="type" size={14} color="var(--persimmon)" />
              <span>{t('s4CaptionTitle')}</span>
            </span>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--taupe)', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={draft.caption_enabled}
                onChange={(e) => commitDraft({ ...draft, caption_enabled: e.target.checked })}
                data-testid="caption-enabled-toggle"
              />
              <span>{t('s4CaptionEnabled')}</span>
            </label>
          </div>

          <input
            type="text"
            className="sf-input"
            maxLength={RECIPE_BOUNDS.CAPTION_MAX_LEN}
            placeholder={t('s4CaptionTextPlaceholder')}
            value={draft.caption_text}
            disabled={!draft.caption_enabled}
            onChange={(e) =>
              commitDraft({ ...draft, caption_text: sanitizeCaptionText(e.target.value) }, false)
            }
            data-testid="caption-text-input"
          />

          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--taupe)', width: 38 }}>
              {t('s4CaptionSizeLabel')}
            </span>
            <input
              type="range"
              className="sf-range"
              min={RECIPE_BOUNDS.CAPTION_SIZE_MIN}
              max={RECIPE_BOUNDS.CAPTION_SIZE_MAX}
              step={0.05}
              disabled={!draft.caption_enabled}
              value={draft.caption_size_scale}
              onChange={(e) =>
                commitDraft({ ...draft, caption_size_scale: Number(e.target.value) }, false)
              }
            />
            <span className="num-font" style={{ width: 44, textAlign: 'right', fontSize: 12 }}>
              {Math.round(draft.caption_size_scale * 100)}%
            </span>
          </div>

          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--taupe)', width: 38 }}>
              {t('s4CaptionYLabel')}
            </span>
            <input
              type="range"
              className="sf-range"
              min={RECIPE_BOUNDS.CAPTION_Y_MIN}
              max={RECIPE_BOUNDS.CAPTION_Y_MAX}
              step={2}
              disabled={!draft.caption_enabled}
              value={draft.caption_y_480}
              onChange={(e) =>
                commitDraft({ ...draft, caption_y_480: Number(e.target.value) }, false)
              }
            />
            <span className="num-font" style={{ width: 44, textAlign: 'right', fontSize: 12 }}>
              {draft.caption_y_480}
            </span>
          </div>

          <div className="sec-row" style={{ marginTop: 10 }}>
            <span style={{ fontSize: 11, color: 'var(--taupe)' }}>{t('s4CaptionFontNote')}</span>
            <div className="seg-toggle">
              {(
                [
                  { id: 'pop_stagger', label: t('s4AnimPopStagger') },
                  { id: 'bounce', label: t('s4AnimBounce') },
                  { id: 'static', label: t('s4AnimStatic') },
                ] as Array<{ id: CaptionAnim; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`seg-opt${draft.caption_anim === opt.id ? ' active' : ''}`}
                  disabled={!draft.caption_enabled}
                  onClick={() => commitDraft({ ...draft, caption_anim: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </section>

        {forkedCandidate && forkedCandidate.id !== getAdoptedChampionId(slot) && (
          <div className="thread-card" style={{ marginTop: 12 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: '#105A44' }}>
                {t('s4ForkSuccess', { seq: forkedCandidate.seq })}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-mint btn-sm"
              data-testid="finetune-go-pk-btn"
              onClick={() =>
                pushSubScreen({
                  type: 'version-pk',
                  slotId,
                  leftId: resolvedCandidateId,
                  rightId: forkedCandidate.id,
                })
              }
            >
              <span>{t('s4GoPkBtn')}</span>
              <Icon name="chevron-right" size={13} />
            </button>
          </div>
        )}
      </div>

      {/* Bottom Action Bar: Comment Button (left) + Fine-Tune Save Button (right) */}
      <div className="bottom-bar" style={{ display: 'flex', gap: 10 }}>
        <button
          type="button"
          className="btn btn-secondary"
          style={{ flex: 1, height: 48, fontSize: 14, gap: 6 }}
          onClick={() => void openCommentModal()}
          data-testid="finetune-comment-btn"
        >
          <Icon name="comment" size={15} color="var(--sky-deep)" />
          <span>{t('s4CommentBtn')}</span>
          {openCommentsCount > 0 && (
            <span className="info-pill num-font" style={{ padding: '1px 6px', fontSize: 10.5 }}>
              {openCommentsCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className="btn btn-primary"
          style={{ flex: 1.4, height: 48, fontSize: 14 }}
          disabled={saving || patchOps.length === 0 || !resolvedCandidateId || !liveGifUrl}
          onClick={() => void handleSaveFork()}
          data-testid="finetune-save-btn"
        >
          <Icon name="check" size={15} strokeWidth={2.5} />
          <span>
            {saving
              ? t('s4SavingVersion', { seq: nextSeq })
              : t('s4SaveVersionBtn', { seq: nextSeq })}
          </span>
        </button>
      </div>

      {/* Lightweight Per-Sticker Comment Modal */}
      {commentModalOpen && (
        <ModalPortal>
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('s3CommentModalTitle')}
          onClick={() => {
            if (!savingComment) setCommentModalOpen(false);
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="slot-comment-modal"
          >
            <div className="sec-row" style={{ marginBottom: 12 }}>
              <span style={{ fontSize: 15.5, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <Icon name="comment" size={16} color="var(--sky)" />
                <span>
                  #{String(slot?.ordinal ?? slot?.ord ?? 1).padStart(2, '0')} {getSlotName(slot)}
                </span>
              </span>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                disabled={savingComment}
                onClick={() => setCommentModalOpen(false)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>

            <textarea
              rows={4}
              className="sf-textarea"
              style={{ minHeight: 104, fontSize: 13.5, lineHeight: 1.55 }}
              maxLength={4000}
              placeholder={t('s3CommentPlaceholder')}
              value={commentText}
              onChange={(e) => setCommentText(e.target.value)}
              data-testid="slot-comment-input"
            />

            <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={savingComment}
                onClick={() => setCommentModalOpen(false)}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1.3 }}
                disabled={savingComment}
                onClick={() => void handleSaveSlotComment()}
                data-testid="slot-comment-save-btn"
              >
                <Icon name="check" size={15} strokeWidth={2.5} />
                <span>{savingComment ? t('loading') : t('s3CommentSaveBtn')}</span>
              </button>
            </div>

            {!loadingSlotComments && slotComments.length > 0 && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <div className="sec-label" style={{ marginBottom: 8 }}>
                  {t('s3ExistingCommentsTitle', { count: slotComments.length })}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {slotComments.map((cm) => (
                    <div
                      key={cm.id}
                      className="card"
                      style={{ padding: '8px 10px', display: 'flex', alignItems: 'flex-start', gap: 8 }}
                    >
                      <span style={{ flex: 1, fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.45 }}>
                        {cm.text}
                      </span>
                      <button
                        type="button"
                        aria-label={t('delete')}
                        style={{ color: 'var(--taupe-soft)', padding: 2 }}
                        onClick={() => void handleDeleteComment(cm.id)}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
}
