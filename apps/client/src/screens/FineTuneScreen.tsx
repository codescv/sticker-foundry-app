import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icons';
import { errorText } from '../i18n/errors';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { loadCachedImage } from '../net/blobCache';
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
import type { AtlasResponse, CaptionAnim, FineTuneRecipe, SlotCandidate } from '../net/types';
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

  const slots = useStudioStore((s) => s.slots);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const slot = slots.find((s) => s.id === slotId);

  const [candidate, setCandidate] = useState<SlotCandidate | null>(
    slot?.champion ?? slot?.latest_candidate ?? null,
  );
  const [atlas, setAtlas] = useState<AtlasResponse | null>(null);
  const [atlasStatus, setAtlasStatus] = useState<'loading' | 'pending' | 'ready' | 'fallback'>('loading');
  const [atlasImg, setAtlasImg] = useState<HTMLImageElement | null>(null);
  const [nocapImg, setNocapImg] = useState<HTMLImageElement | null>(null);
  const [fallbackImg, setFallbackImg] = useState<HTMLImageElement | null>(null);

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
  const [playing, setPlaying] = useState(true);
  const [currentFrame, setCurrentFrame] = useState(0);
  const [saving, setSaving] = useState(false);
  const saveLockRef = useRef(false);
  const [forkedCandidate, setForkedCandidate] = useState<{ id: string; seq: number } | null>(null);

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

  const commitDraft = useCallback((next: FineTuneRecipe, recordHistory = true) => {
    setDraft((prev) => {
      if (recordHistory) {
        setHistory((h) => [...h.slice(-24), prev]);
        setFuture([]);
      }
      return next;
    });
  }, []);

  const loadAtlasAndCandidate = useCallback(
    async (forceRetry = false) => {
      if (!resolvedCandidateId) return;
      setAtlasStatus('loading');
      try {
        const api = getRuntime().api;
        const cand = await api.getCandidate(resolvedCandidateId).catch(() => candidate);
        if (cand) {
          setCandidate(cand);
          const norm = normalizeRecipe(cand.recipe, slot?.caption || '');
          setBaseRecipe(norm);
          setDraft(norm);
          setHistory([]);
          setFuture([]);
        }

        const res = await api.getCandidateAtlas(resolvedCandidateId, 480, forceRetry);
        if (res.status === 'pending') {
          setAtlas(res);
          setAtlasStatus('pending');
          return;
        }
        setAtlas(res);
        if (res.recipe) {
          const norm = normalizeRecipe(res.recipe, slot?.caption || '');
          setBaseRecipe(norm);
          setDraft(norm);
        }

        if (res.atlas_url) {
          const img = await loadCachedImage(res.atlas_url);
          setAtlasImg(img);
          setAtlasStatus('ready');
        } else {
          setAtlasStatus('fallback');
        }

        const nocapUrl = res.nocap_url || cand?.nocap_url || slot?.nocap_url;
        if (nocapUrl) {
          void loadCachedImage(nocapUrl)
            .then((img) => setNocapImg(img))
            .catch(() => undefined);
        }
      } catch {
        setAtlasStatus('fallback');
        const staticUrl =
          candidate?.nocap_url ||
          candidate?.gif480_url ||
          candidate?.gif240_url ||
          slot?.nocap_url ||
          slot?.gif480_url ||
          slot?.gif240_url ||
          slot?.thumb240_url;
        if (staticUrl) {
          void loadCachedImage(staticUrl)
            .then((img) => setFallbackImg(img))
            .catch(() => undefined);
        }
      }
    },
    [resolvedCandidateId, slot?.caption, slot?.nocap_url, slot?.gif480_url, slot?.gif240_url, slot?.thumb240_url],
  );

  useEffect(() => {
    void loadAtlasAndCandidate(false);
    if (typeof document !== 'undefined' && document.fonts?.load) {
      void document.fonts.load('400 48px ZCOOLKuaiLe').catch(() => undefined);
    }
  }, [loadAtlasAndCandidate]);

  // 60fps Canvas 2D WYSIWYG render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const meta = atlas?.meta;
    const frameCount = Math.max(1, meta?.frames ?? 1);
    const cols = Math.max(1, meta?.cols ?? frameCount);
    const delays =
      Array.isArray(meta?.delays_ms) && meta.delays_ms.length > 0
        ? meta.delays_ms
        : Array.from({ length: frameCount }, () => 100);
    const totalMs = Math.max(100, delays.reduce((a, b) => a + Math.max(20, b), 0));
    const startMs = performance.now();

    let rafId = 0;
    let lastReportedFrame = -1;

    const drawFrame = (now: number) => {
      const elapsed = playing ? (now - startMs) % totalMs : 0;
      let acc = 0;
      let frameIdx = 0;
      for (let i = 0; i < frameCount; i++) {
        acc += Math.max(20, delays[i] ?? 100);
        if (elapsed < acc) {
          frameIdx = i;
          break;
        }
      }
      if (frameIdx !== lastReportedFrame) {
        lastReportedFrame = frameIdx;
        setCurrentFrame(frameIdx);
      }

      const curDraft = draftRef.current;
      ctx.save();
      ctx.setTransform(BACKING_SIZE / LOGICAL_SIZE, 0, 0, BACKING_SIZE / LOGICAL_SIZE, 0, 0);

      // 1. Backdrop
      if (backdrop === 'wechat_light') {
        ctx.fillStyle = '#EDEDED';
        ctx.fillRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
      } else if (backdrop === 'wechat_dark') {
        ctx.fillStyle = '#1F1F1F';
        ctx.fillRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
      } else {
        ctx.fillStyle = '#FAF7F2';
        ctx.fillRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
        ctx.fillStyle = '#EFEAE1';
        const tile = 16;
        for (let y = 0; y < LOGICAL_SIZE; y += tile) {
          for (let x = 0; x < LOGICAL_SIZE; x += tile) {
            if (((x / tile + y / tile) & 1) === 1) {
              ctx.fillRect(x, y, tile, tile);
            }
          }
        }
      }

      // 2. Subject Transform (delta relative to base recipe around center 240,240)
      const scaleRatio = curDraft.extra_scale / Math.max(0.1, baseRecipe.extra_scale);
      const dx = curDraft.offset_480[0] - baseRecipe.offset_480[0];
      const dy = curDraft.offset_480[1] - baseRecipe.offset_480[1];
      const capDirty = isCaptionDirty(baseRecipe, curDraft);

      ctx.save();
      ctx.translate(240 + dx, 240 + dy);
      ctx.scale(scaleRatio, scaleRatio);
      ctx.translate(-240, -240);

      if (capDirty && nocapImg) {
        ctx.drawImage(nocapImg, 0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
      } else if (atlasImg && meta) {
        const srcW = meta.w || Math.floor(atlasImg.naturalWidth / cols);
        const srcH = meta.h || atlasImg.naturalHeight;
        const col = frameIdx % cols;
        const row = Math.floor(frameIdx / cols);
        if (capDirty && typeof meta.band_top_480 === 'number') {
          ctx.beginPath();
          ctx.rect(0, 0, LOGICAL_SIZE, meta.band_top_480);
          ctx.clip();
        }
        // Seamless 240->480 logical scaling: maps srcW x srcH into 480x480 logical coordinates
        ctx.drawImage(
          atlasImg,
          col * srcW,
          row * srcH,
          srcW,
          srcH,
          0,
          0,
          LOGICAL_SIZE,
          LOGICAL_SIZE,
        );
      } else if (fallbackImg) {
        ctx.drawImage(fallbackImg, 0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
      }
      ctx.restore();

      // 3. Live Caption Overlay (ZCOOLKuaiLe with deep cocoa stroke when caption edited or fallback)
      if (curDraft.caption_enabled && curDraft.caption_text.trim() && (capDirty || !atlasImg)) {
        const text = curDraft.caption_text.trim();
        const chars = Array.from(text);
        const baseFont = chars.length <= 4 ? 77 : 69;
        const fontSize = Math.max(24, Math.round(baseFont * curDraft.caption_size_scale));
        const yPos = curDraft.caption_y_480;

        ctx.save();
        ctx.font = `400 ${fontSize}px 'ZCOOLKuaiLe', 'Noto Sans SC', sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.lineWidth = Math.max(7, Math.round(fontSize * 0.16));
        ctx.strokeStyle = '#381D15';
        ctx.fillStyle = '#FFF7E8';

        const phase = frameIdx === 0 ? 1 : (frameIdx % Math.max(1, frameCount)) / Math.max(1, frameCount);

        if (curDraft.caption_anim === 'bounce' && frameIdx > 0) {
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

      // 4. Guides Overlay (Safe Zone, Vertical Center, Baseline, 4-Corner Handles)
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

        // Selection box with 4 corner handles
        const boxW = 280 * scaleRatio;
        const boxH = 260 * scaleRatio;
        const boxX = 240 + dx - boxW / 2;
        const boxY = 215 + dy - boxH / 2;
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

      if (playing && frameCount > 1) {
        rafId = requestAnimationFrame(drawFrame);
      }
    };

    rafId = requestAnimationFrame(drawFrame);
    return () => cancelAnimationFrame(rafId);
  }, [atlas, atlasImg, nocapImg, fallbackImg, backdrop, showGuides, playing, baseRecipe, draft]);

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
      const dx = Math.round((pts[0].x - start.cx) * pxRatio);
      const dy = Math.round((pts[0].y - start.cy) * pxRatio);
      const nextX = clampNum(start.offset[0] + dx, RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX);
      const nextY = clampNum(start.offset[1] + dy, RECIPE_BOUNDS.OFFSET_MIN, RECIPE_BOUNDS.OFFSET_MAX);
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

  const patchOps = buildCanvasPatchOps(baseRecipe, draft);
  const nextSeq = (candidate?.seq ?? 1) + 1;
  const is240Fallback = Boolean(atlas?.px === 240 || atlas?.meta?.w === 240);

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
          <span className="soft-pill num-font">
            v{candidate?.seq ?? 1} / v{nextSeq}
          </span>
        </div>

        <div className="header-actions" style={{ gap: 6 }}>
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

        {/* 480x480 Logical (960x960 HiDPI) WYSIWYG Canvas */}
        <div className="wysiwyg-frame">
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
            }}
          >
            480x480
          </span>

          {is240Fallback && (
            <span
              className="warn-pill"
              style={{ position: 'absolute', top: 8, right: 10, fontSize: 9.5 }}
            >
              {t('s4Atlas240Badge')}
            </span>
          )}

          <button
            type="button"
            onClick={() => setPlaying((p) => !p)}
            style={{
              position: 'absolute',
              bottom: 8,
              left: 10,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '3px 8px',
              borderRadius: 8,
              background: 'rgba(35, 31, 29, 0.74)',
              color: '#FFFFFF',
              fontSize: 10,
              fontWeight: 700,
            }}
            className="num-font"
          >
            <Icon name={playing ? 'pause' : 'play'} size={9} color="#FFFFFF" />
            <span>
              {String(currentFrame + 1).padStart(2, '0')}/{String(atlas?.meta?.frames ?? 1).padStart(2, '0')}
            </span>
          </button>
        </div>

        {(atlasStatus === 'loading' || atlasStatus === 'pending') && (
          <div className="info-pill" style={{ marginTop: 8, width: '100%', justifyContent: 'center', padding: 6 }}>
            <Icon name="spinner" size={12} />
            <span>{t('s4AtlasLoading')}</span>
          </div>
        )}

        {atlasStatus === 'fallback' && (
          <div className="sec-row" style={{ marginTop: 8 }}>
            <span className="warn-pill">{t('s4AtlasRetryHint')}</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadAtlasAndCandidate(true)}
            >
              <Icon name="refresh" size={12} />
              <span>{t('s4AtlasRetryBtn')}</span>
            </button>
          </div>
        )}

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

        {forkedCandidate && (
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

      {/* Bottom Action Bar */}
      <div className="bottom-bar">
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ flex: 1, height: 48, fontSize: 13 }}
            onClick={() =>
              pushSubScreen({
                type: 'agent-email',
                scope: 'slot',
                slotId,
                candidateId: resolvedCandidateId,
              })
            }
            data-testid="finetune-email-btn"
          >
            <Icon name="sparkle" size={15} color="var(--persimmon)" />
            <span>{t('s4EmailRedrawBtn')}</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ flex: 1.18, height: 48, fontSize: 14 }}
            disabled={saving || patchOps.length === 0}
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
      </div>
    </div>
  );
}
