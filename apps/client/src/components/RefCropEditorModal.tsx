import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ModalPortal } from './ModalPortal';
import { errorText } from '../i18n/errors';
import { hapticTap } from '../native/haptics';
import { loadCachedImage } from '../net/blobCache';
import {
  applyCropHandleDrag,
  clampCropRect,
  computeOutputPixels,
  fitAspectPreset,
  FULL_CROP_RECT,
  getRotatedDims,
  isCropModified,
  minFracForImage,
  normalizeRotation,
  presetToAspect,
  renderCroppedImageFile,
  type CropAspectPreset,
  type CropHandle,
  type CropRect,
  type RotationDeg,
} from '../net/imageCrop';
import type { CharacterRef } from '../net/types';
import { useT } from '../store/uiStore';
import { Icon } from './Icons';

interface RefCropEditorModalProps {
  refItem: CharacterRef;
  saving: boolean;
  onClose: () => void;
  onSave: (result: {
    label: string;
    note: string;
    croppedFile: File | null;
    cropChanged: boolean;
  }) => Promise<void>;
}

const ASPECT_PRESETS: readonly CropAspectPreset[] = ['free', '1:1', '4:3', '3:4'];
const CORNER_HANDLES: readonly CropHandle[] = ['nw', 'ne', 'sw', 'se'];
const EDGE_HANDLES: readonly CropHandle[] = ['n', 's', 'w', 'e'];

export function RefCropEditorModal({ refItem, saving, onClose, onSave }: RefCropEditorModalProps) {
  const t = useT();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [loadingImg, setLoadingImg] = useState(true);
  const [loadErr, setLoadErr] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const [crop, setCrop] = useState<CropRect>({ ...FULL_CROP_RECT });
  const [rotationDeg, setRotationDeg] = useState<RotationDeg>(0);
  const [aspect, setAspect] = useState<CropAspectPreset>('free');
  const [label, setLabel] = useState(refItem.label || '');
  const [note, setNote] = useState(refItem.note || '');
  const [stageBox, setStageBox] = useState<{ w: number; h: number }>({ w: 320, h: 240 });
  const [exporting, setExporting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const exportLockRef = useRef(false);

  const busy = saving || exporting;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dragRef = useRef<{
    pointerId: number;
    handle: CropHandle;
    startX: number;
    startY: number;
    startCrop: CropRect;
  } | null>(null);

  const sourceUrl = refItem.url || refItem.thumb_url || '';

  useEffect(() => {
    let cancelled = false;
    setLoadingImg(true);
    setLoadErr(false);
    setImg(null);
    setLocalError(null);

    if (!sourceUrl) {
      setLoadingImg(false);
      setLoadErr(true);
      return;
    }

    void loadCachedImage(sourceUrl)
      .then((loaded) => {
        if (cancelled) return;
        setImg(loaded);
        setLoadingImg(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadErr(true);
        setLoadingImg(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sourceUrl, reloadTick]);

  // Measure the crop stage inner box so the preview canvas fits cleanly with handle padding.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const innerW = Math.max(120, Math.floor(rect.width - 40));
      const innerH = Math.max(120, Math.floor(rect.height - 40));
      setStageBox((prev) => (prev.w === innerW && prev.h === innerH ? prev : { w: innerW, h: innerH }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const naturalW = img ? img.naturalWidth || img.width : 0;
  const naturalH = img ? img.naturalHeight || img.height : 0;
  const rotDims = useMemo(
    () => (naturalW > 0 && naturalH > 0 ? getRotatedDims(naturalW, naturalH, rotationDeg) : { w: 1, h: 1 }),
    [naturalW, naturalH, rotationDeg],
  );

  const dispSize = useMemo(() => {
    if (naturalW <= 0 || naturalH <= 0) return { w: 0, h: 0 };
    const scale = Math.min(stageBox.w / rotDims.w, stageBox.h / rotDims.h);
    return {
      w: Math.max(1, Math.round(rotDims.w * scale)),
      h: Math.max(1, Math.round(rotDims.h * scale)),
    };
  }, [naturalW, naturalH, rotDims.w, rotDims.h, stageBox.w, stageBox.h]);

  const pixelPlan = useMemo(() => {
    if (naturalW <= 0 || naturalH <= 0) return null;
    return computeOutputPixels(naturalW, naturalH, crop, rotationDeg);
  }, [naturalW, naturalH, crop, rotationDeg]);

  // Draw the rotated reference image onto the preview canvas at crisp DPR resolution.
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas || !img || dispSize.w <= 0 || dispSize.h <= 0) return;
    const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
    canvas.width = Math.max(1, Math.round(dispSize.w * dpr));
    canvas.height = Math.max(1, Math.round(dispSize.h * dpr));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    if (rotationDeg !== 0) {
      ctx.rotate((rotationDeg * Math.PI) / 180);
    }
    const drawW = rotationDeg === 90 || rotationDeg === 270 ? canvas.height : canvas.width;
    const drawH = rotationDeg === 90 || rotationDeg === 270 ? canvas.width : canvas.height;
    ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
  }, [img, dispSize.w, dispSize.h, rotationDeg]);

  const beginDrag = (handle: CropHandle) => (e: ReactPointerEvent<HTMLElement>) => {
    if (busy || dispSize.w <= 0 || dispSize.h <= 0) return;
    e.stopPropagation();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture.
    }
    dragRef.current = {
      pointerId: e.pointerId,
      handle,
      startX: e.clientX,
      startY: e.clientY,
      startCrop: { ...crop },
    };
  };

  const handleDragMove = (e: ReactPointerEvent<HTMLElement>) => {
    const st = dragRef.current;
    if (!st || st.pointerId !== e.pointerId || dispSize.w <= 0 || dispSize.h <= 0) return;
    e.stopPropagation();
    const dxNorm = (e.clientX - st.startX) / dispSize.w;
    const dyNorm = (e.clientY - st.startY) / dispSize.h;
    const next = applyCropHandleDrag(
      st.startCrop,
      st.handle,
      dxNorm,
      dyNorm,
      rotDims.w,
      rotDims.h,
      presetToAspect(aspect),
    );
    setCrop(next);
  };

  const handleDragEnd = (e: ReactPointerEvent<HTMLElement>) => {
    const st = dragRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors on synthetic events.
    }
  };

  const handleSelectAspect = (nextPreset: CropAspectPreset) => {
    void hapticTap();
    setAspect(nextPreset);
    if (nextPreset !== 'free') {
      setCrop((prev) => fitAspectPreset(rotDims.w, rotDims.h, nextPreset, prev));
    }
  };

  const handleRotate = () => {
    void hapticTap();
    const nextRot = normalizeRotation(rotationDeg + 90);
    const nextDims = getRotatedDims(naturalW, naturalH, nextRot);
    setRotationDeg(nextRot);
    setCrop((prev) => {
      // Rotate current normalized crop 90 deg CW so the selected subject stays framed.
      const rotated: CropRect = {
        x: 1 - (prev.y + prev.h),
        y: prev.x,
        w: prev.h,
        h: prev.w,
      };
      const { minW, minH } = minFracForImage(nextDims.w, nextDims.h);
      if (aspect === '4:3' || aspect === '3:4') {
        return fitAspectPreset(nextDims.w, nextDims.h, aspect, rotated);
      }
      return clampCropRect(rotated, minW, minH);
    });
  };

  const handleReset = () => {
    void hapticTap();
    setRotationDeg(0);
    setAspect('free');
    setCrop({ ...FULL_CROP_RECT });
  };

  const cropChanged = isCropModified(crop, rotationDeg);

  const handleSubmit = async () => {
    if (busy || exportLockRef.current || loadingImg || !img) return;
    exportLockRef.current = true;
    setExporting(true);
    setLocalError(null);
    const trimmedLabel = label.trim().slice(0, 80);
    const trimmedNote = note.trim().slice(0, 600);
    try {
      let croppedFile: File | null = null;
      if (cropChanged) {
        croppedFile = await renderCroppedImageFile({
          img,
          crop,
          rotationDeg,
          baseName: trimmedLabel || refItem.label || 'ref',
        });
      }
      if (!mountedRef.current) return;
      await onSave({
        label: trimmedLabel,
        note: trimmedNote,
        croppedFile,
        cropChanged,
      });
    } catch (err) {
      if (mountedRef.current) {
        setLocalError(errorText(err, t));
      }
    } finally {
      exportLockRef.current = false;
      if (mountedRef.current) {
        setExporting(false);
      }
    }
  };

  return (
    <ModalPortal>
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('s1RefEditTitle')}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="modal-sheet ref-crop-sheet"
        onClick={(e) => e.stopPropagation()}
        data-testid="ref-crop-modal"
      >
        {/* Header */}
        <div className="sec-row" style={{ marginBottom: 10 }}>
          <span style={{ fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Icon name="crop" size={16} color="var(--persimmon)" />
            <span>{t('s1RefEditTitle')}</span>
          </span>
          <button
            type="button"
            className="icon-btn sm"
            aria-label={t('close')}
            disabled={busy}
            onClick={onClose}
            data-testid="ref-crop-close-btn"
          >
            <Icon name="close" size={14} />
          </button>
        </div>

        {/* Interactive Crop Stage */}
        <div ref={stageRef} className="ref-crop-stage" data-testid="ref-crop-stage">
          {loadingImg ? (
            <div className="ref-crop-placeholder">
              <Icon name="spinner" size={20} color="#FBF8F3" />
              <span>{t('loading')}</span>
            </div>
          ) : loadErr || !img ? (
            <div className="ref-crop-placeholder">
              <Icon name="alert" size={20} color="#F8D1C6" />
              <span>{t('s1RefCropLoadErr')}</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                {t('retry')}
              </button>
            </div>
          ) : (
            <div
              className="ref-crop-image-wrap"
              style={{ width: dispSize.w, height: dispSize.h }}
              data-testid="ref-crop-image-wrap"
            >
              <canvas
                ref={previewCanvasRef}
                className="ref-crop-canvas"
                style={{ width: dispSize.w, height: dispSize.h }}
                data-testid="ref-crop-canvas"
              />

              {/* Dimmed exterior mask clipped cleanly to image bounds */}
              <div className="ref-crop-mask-clip" aria-hidden="true">
                <div
                  className="ref-crop-mask-hole"
                  style={{
                    left: `${crop.x * 100}%`,
                    top: `${crop.y * 100}%`,
                    width: `${crop.w * 100}%`,
                    height: `${crop.h * 100}%`,
                  }}
                />
              </div>

              {/* Interactive crop rectangle & generous touch handles (unclipped outside image edges) */}
              <div
                className="ref-crop-box"
                style={{
                  left: `${crop.x * 100}%`,
                  top: `${crop.y * 100}%`,
                  width: `${crop.w * 100}%`,
                  height: `${crop.h * 100}%`,
                }}
                onPointerDown={beginDrag('move')}
                onPointerMove={handleDragMove}
                onPointerUp={handleDragEnd}
                onPointerCancel={handleDragEnd}
                data-testid="ref-crop-box"
              >
                {/* Rule-of-thirds grid */}
                <span className="ref-crop-grid-v" style={{ left: '33.333%' }} aria-hidden="true" />
                <span className="ref-crop-grid-v" style={{ left: '66.666%' }} aria-hidden="true" />
                <span className="ref-crop-grid-h" style={{ top: '33.333%' }} aria-hidden="true" />
                <span className="ref-crop-grid-h" style={{ top: '66.666%' }} aria-hidden="true" />

                {CORNER_HANDLES.map((h) => (
                  <div
                    key={h}
                    className={`ref-crop-corner ref-crop-corner-${h}`}
                    onPointerDown={beginDrag(h)}
                    onPointerMove={handleDragMove}
                    onPointerUp={handleDragEnd}
                    onPointerCancel={handleDragEnd}
                    data-testid={`crop-handle-${h}`}
                  >
                    <span className="ref-crop-corner-vis" />
                  </div>
                ))}

                {EDGE_HANDLES.map((h) => (
                  <div
                    key={h}
                    className={`ref-crop-edge ref-crop-edge-${h}`}
                    onPointerDown={beginDrag(h)}
                    onPointerMove={handleDragMove}
                    onPointerUp={handleDragEnd}
                    onPointerCancel={handleDragEnd}
                    data-testid={`crop-handle-${h}`}
                  >
                    <span className="ref-crop-edge-vis" />
                  </div>
                ))}
              </div>
            </div>
          )}

          {pixelPlan && (
            <span className="ref-crop-dim-pill num-font" data-testid="ref-crop-dims">
              {pixelPlan.outW} × {pixelPlan.outH} px
              {rotationDeg !== 0 ? ` · ${rotationDeg}°` : ''}
            </span>
          )}
        </div>

        {/* Crop Toolbar: Aspect presets + Rotate + Reset */}
        <div className="ref-crop-toolbar">
          <div className="ref-crop-presets" role="group" aria-label={t('s1RefCropHint')}>
            {ASPECT_PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className={`filter-pill${aspect === p ? ' active' : ''}`}
                disabled={!img || busy}
                onClick={() => handleSelectAspect(p)}
                data-testid={`crop-aspect-${p}`}
              >
                {p === 'free' ? t('s1RefCropFree') : p}
              </button>
            ))}
          </div>

          <div className="ref-crop-tools-right">
            <button
              type="button"
              className="soft-pill white"
              disabled={!img || busy}
              onClick={handleRotate}
              data-testid="crop-rotate-btn"
              title={t('s1RefCropRotate')}
            >
              <Icon name="rotate-cw" size={12} />
              <span>{t('s1RefCropRotate')}</span>
            </button>
            <button
              type="button"
              className="soft-pill white"
              disabled={!img || busy || (!cropChanged && aspect === 'free')}
              onClick={handleReset}
              data-testid="crop-reset-btn"
            >
              <span>{t('reset')}</span>
            </button>
          </div>
        </div>

        <p style={{ fontSize: 11, color: 'var(--taupe)', marginTop: 6, marginBottom: 10 }}>
          {t('s1RefCropHint')}
        </p>

        {/* Reference Label & Note Fields */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
          <div>
            <label
              htmlFor="ref-edit-label-input"
              className="sec-label"
              style={{ marginBottom: 4, display: 'inline-flex' }}
            >
              {t('s1RefLabelField')}
            </label>
            <input
              id="ref-edit-label-input"
              type="text"
              className="sf-input"
              maxLength={80}
              disabled={busy}
              placeholder={t('s1RefLabelPlaceholder')}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              data-testid="ref-edit-label-input"
            />
          </div>

          <div>
            <label
              htmlFor="ref-edit-note-input"
              className="sec-label"
              style={{ marginBottom: 4, display: 'inline-flex' }}
            >
              {t('s1RefNoteField')}
            </label>
            <textarea
              id="ref-edit-note-input"
              className="sf-textarea"
              style={{ minHeight: 58, fontSize: 12.5, padding: '8px 11px' }}
              maxLength={600}
              disabled={busy}
              placeholder={t('s1RefNotePlaceholder')}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              data-testid="ref-edit-note-input"
            />
          </div>
        </div>

        {localError && (
          <div className="warn-pill" style={{ display: 'flex', marginTop: 10, padding: '6px 10px', whiteSpace: 'normal' }}>
            <Icon name="alert" size={12} />
            <span>{localError}</span>
          </div>
        )}

        {/* Footer Actions */}
        <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ flex: 1 }}
            disabled={busy}
            onClick={onClose}
            data-testid="ref-edit-cancel-btn"
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ flex: 1.4 }}
            disabled={busy || loadingImg || !img}
            onClick={() => void handleSubmit()}
            data-testid="ref-edit-save-btn"
          >
            <Icon name={busy ? 'spinner' : 'check'} size={15} />
            <span>{busy ? t('s1RefSavingEdit') : t('s1RefSaveEdit')}</span>
          </button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
