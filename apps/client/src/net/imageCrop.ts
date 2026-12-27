export interface CropRect {
  /** Normalized left edge [0, 1] */
  x: number;
  /** Normalized top edge [0, 1] */
  y: number;
  /** Normalized width (0, 1] */
  w: number;
  /** Normalized height (0, 1] */
  h: number;
}

export type CropAspectPreset = 'free' | '1:1' | '4:3' | '3:4';
export type CropHandle = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e';
export type RotationDeg = 0 | 90 | 180 | 270;

export const FULL_CROP_RECT: Readonly<CropRect> = Object.freeze({ x: 0, y: 0, w: 1, h: 1 });
export const MIN_CROP_FRAC = 0.08;
export const MIN_CROP_PX = 16;
export const MAX_REF_EXPORT_EDGE_PX = 2048;
export const PNG_FALLBACK_JPEG_BYTES = 4 * 1024 * 1024;
export const MAX_REF_EXPORT_BYTES = 9.5 * 1024 * 1024;

export function normalizeRotation(deg: number): RotationDeg {
  const mod = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) return mod;
  return 0;
}

export function getRotatedDims(naturalW: number, naturalH: number, rotationDeg: RotationDeg): { w: number; h: number } {
  const safeW = Math.max(1, Math.round(naturalW));
  const safeH = Math.max(1, Math.round(naturalH));
  if (rotationDeg === 90 || rotationDeg === 270) {
    return { w: safeH, h: safeW };
  }
  return { w: safeW, h: safeH };
}

export function presetToAspect(preset: CropAspectPreset): number | null {
  switch (preset) {
    case '1:1':
      return 1;
    case '4:3':
      return 4 / 3;
    case '3:4':
      return 3 / 4;
    default:
      return null;
  }
}

export function minFracForImage(rotW: number, rotH: number): { minW: number; minH: number } {
  return {
    minW: Math.min(0.95, Math.max(MIN_CROP_FRAC, MIN_CROP_PX / Math.max(1, rotW))),
    minH: Math.min(0.95, Math.max(MIN_CROP_FRAC, MIN_CROP_PX / Math.max(1, rotH))),
  };
}

export function clampCropRect(rect: CropRect, minW = MIN_CROP_FRAC, minH = MIN_CROP_FRAC): CropRect {
  const safeMinW = Math.max(0.01, Math.min(1, minW));
  const safeMinH = Math.max(0.01, Math.min(1, minH));
  const w = Math.max(safeMinW, Math.min(1, Number.isFinite(rect.w) ? rect.w : 1));
  const h = Math.max(safeMinH, Math.min(1, Number.isFinite(rect.h) ? rect.h : 1));
  const x = Math.max(0, Math.min(1 - w, Number.isFinite(rect.x) ? rect.x : 0));
  const y = Math.max(0, Math.min(1 - h, Number.isFinite(rect.y) ? rect.y : 0));
  return { x, y, w, h };
}

/**
 * Computes the largest centered crop box matching `preset` inside the rotated image bounds.
 * When `preset === 'free'`, returns the current rect clamped (or full rect if none passed).
 */
export function fitAspectPreset(
  rotW: number,
  rotH: number,
  preset: CropAspectPreset,
  current?: CropRect,
): CropRect {
  const { minW, minH } = minFracForImage(rotW, rotH);
  const targetRatio = presetToAspect(preset);
  if (targetRatio === null) {
    return clampCropRect(current ?? FULL_CROP_RECT, minW, minH);
  }
  const imgRatio = Math.max(1, rotW) / Math.max(1, rotH);
  // In normalized coordinates, (w * rotW) / (h * rotH) = targetRatio => w / h = targetRatio / imgRatio.
  const normRatio = targetRatio / imgRatio;
  let w: number;
  let h: number;
  if (normRatio >= 1) {
    w = 1;
    h = 1 / normRatio;
  } else {
    h = 1;
    w = normRatio;
  }
  const cx = current ? current.x + current.w / 2 : 0.5;
  const cy = current ? current.y + current.h / 2 : 0.5;
  return clampCropRect({ x: cx - w / 2, y: cy - h / 2, w, h }, minW, minH);
}

/**
 * Applies a pointer drag delta (normalized to image display width/height) to `startRect`.
 * Supports panning ('move'), 4 corner handles, and 4 edge handles with optional locked aspect ratio.
 */
export function applyCropHandleDrag(
  startRect: CropRect,
  handle: CropHandle,
  dxNorm: number,
  dyNorm: number,
  rotW: number,
  rotH: number,
  lockedAspect: number | null,
): CropRect {
  const { minW, minH } = minFracForImage(rotW, rotH);

  if (handle === 'move') {
    const x = Math.max(0, Math.min(1 - startRect.w, startRect.x + dxNorm));
    const y = Math.max(0, Math.min(1 - startRect.h, startRect.y + dyNorm));
    return { x, y, w: startRect.w, h: startRect.h };
  }

  const left0 = startRect.x;
  const top0 = startRect.y;
  const right0 = startRect.x + startRect.w;
  const bottom0 = startRect.y + startRect.h;

  if (lockedAspect === null) {
    let left = left0;
    let right = right0;
    let top = top0;
    let bottom = bottom0;

    if (handle.includes('w')) {
      left = Math.max(0, Math.min(right0 - minW, left0 + dxNorm));
    }
    if (handle.includes('e')) {
      right = Math.min(1, Math.max(left0 + minW, right0 + dxNorm));
    }
    if (handle.includes('n')) {
      top = Math.max(0, Math.min(bottom0 - minH, top0 + dyNorm));
    }
    if (handle.includes('s')) {
      bottom = Math.min(1, Math.max(top0 + minH, bottom0 + dyNorm));
    }

    return clampCropRect({ x: left, y: top, w: right - left, h: bottom - top }, minW, minH);
  }

  // Locked pixel aspect ratio: w / h = normRatio where normRatio = lockedAspect * (rotH / rotW).
  const normRatio = lockedAspect * (Math.max(1, rotH) / Math.max(1, rotW));
  const effMinW = Math.max(minW, minH * normRatio);
  const effMinH = effMinW / normRatio;

  // Corner handles anchor the opposite corner cleanly using smooth pixel-space diagonal projection.
  if (handle === 'nw' || handle === 'ne' || handle === 'sw' || handle === 'se') {
    const anchorX = handle.includes('w') ? right0 : left0;
    const anchorY = handle.includes('n') ? bottom0 : top0;
    const maxW = handle.includes('w') ? anchorX : 1 - anchorX;
    const maxH = handle.includes('n') ? anchorY : 1 - anchorY;
    const maxWByAspect = Math.min(maxW, maxH * normRatio);

    const sx = handle.includes('w') ? -1 : 1;
    const sy = handle.includes('n') ? -1 : 1;
    const dxPx = dxNorm * Math.max(1, rotW);
    const dyPx = dyNorm * Math.max(1, rotH);
    const t = (dxPx * sx * lockedAspect + dyPx * sy) / (lockedAspect * lockedAspect + 1);
    const deltaWPx = t * lockedAspect;
    const desiredW = startRect.w + deltaWPx / Math.max(1, rotW);
    const w = Math.max(Math.min(effMinW, maxWByAspect), Math.min(maxWByAspect, desiredW));
    const h = w / normRatio;

    const x = handle.includes('w') ? anchorX - w : anchorX;
    const y = handle.includes('n') ? anchorY - h : anchorY;
    return clampCropRect({ x, y, w, h }, minW, minH);
  }

  // Edge handles keep the opposite edge anchored and grow/shrink symmetrically along the perpendicular axis.
  const cx = (left0 + right0) / 2;
  const cy = (top0 + bottom0) / 2;

  if (handle === 'w' || handle === 'e') {
    const anchorX = handle === 'w' ? right0 : left0;
    const maxWByX = handle === 'w' ? anchorX : 1 - anchorX;
    const maxWByY = 1 * normRatio;
    const maxW = Math.min(maxWByX, maxWByY);
    const desiredW = handle === 'w' ? startRect.w - dxNorm : startRect.w + dxNorm;
    const w = Math.max(Math.min(effMinW, maxW), Math.min(maxW, desiredW));
    const h = w / normRatio;
    const x = handle === 'w' ? anchorX - w : anchorX;
    const y = Math.max(0, Math.min(1 - h, cy - h / 2));
    return clampCropRect({ x, y, w, h }, minW, minH);
  }

  // handle === 'n' || handle === 's'
  const anchorY = handle === 'n' ? bottom0 : top0;
  const maxHByY = handle === 'n' ? anchorY : 1 - anchorY;
  const maxHByX = 1 / normRatio;
  const maxH = Math.min(maxHByY, maxHByX);
  const desiredH = handle === 'n' ? startRect.h - dyNorm : startRect.h + dyNorm;
  const h = Math.max(Math.min(effMinH, maxH), Math.min(maxH, desiredH));
  const w = h * normRatio;
  const y = handle === 'n' ? anchorY - h : anchorY;
  const x = Math.max(0, Math.min(1 - w, cx - w / 2));
  return clampCropRect({ x, y, w, h }, minW, minH);
}

export function isCropModified(crop: CropRect, rotationDeg: RotationDeg): boolean {
  if (normalizeRotation(rotationDeg) !== 0) return true;
  return (
    Math.abs(crop.x) > 0.002 ||
    Math.abs(crop.y) > 0.002 ||
    Math.abs(crop.w - 1) > 0.002 ||
    Math.abs(crop.h - 1) > 0.002
  );
}

export interface CropPixelPlan {
  rotW: number;
  rotH: number;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  outW: number;
  outH: number;
}

export function computeOutputPixels(
  naturalW: number,
  naturalH: number,
  crop: CropRect,
  rotationDeg: RotationDeg,
  maxEdgePx = MAX_REF_EXPORT_EDGE_PX,
): CropPixelPlan {
  const { w: rotW, h: rotH } = getRotatedDims(naturalW, naturalH, rotationDeg);
  const { minW, minH } = minFracForImage(rotW, rotH);
  const c = clampCropRect(crop, minW, minH);

  const sx = Math.max(0, Math.min(rotW - 1, Math.round(c.x * rotW)));
  const sy = Math.max(0, Math.min(rotH - 1, Math.round(c.y * rotH)));
  const sw = Math.max(1, Math.min(rotW - sx, Math.round(c.w * rotW)));
  const sh = Math.max(1, Math.min(rotH - sy, Math.round(c.h * rotH)));

  const longest = Math.max(sw, sh);
  const scale = longest > maxEdgePx ? maxEdgePx / longest : 1;
  const outW = Math.max(1, Math.round(sw * scale));
  const outH = Math.max(1, Math.round(sh * scale));

  return { rotW, rotH, sx, sy, sw, sh, outW, outH };
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) resolve(blob);
        else reject(new Error(`Canvas export returned empty blob (${mime})`));
      },
      mime,
      quality,
    );
  });
}

function sanitizeBaseName(raw: string): string {
  const cleaned = raw
    .replace(/\.[A-Za-z0-9]{1,8}$/, '')
    .replace(/[^A-Za-z0-9\u4e00-\u9fff\u3040-\u30ff_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'ref';
}

/**
 * Renders the rotated and cropped region of `img` in a single canvas pass (no extra full-res
 * intermediate allocation) and returns a ready-to-upload File within Studio's ref size cap.
 */
export async function renderCroppedImageFile(options: {
  img: HTMLImageElement;
  crop: CropRect;
  rotationDeg: RotationDeg;
  baseName?: string;
}): Promise<File> {
  const { img, crop, rotationDeg } = options;
  const naturalW = img.naturalWidth || img.width;
  const naturalH = img.naturalHeight || img.height;
  if (naturalW <= 0 || naturalH <= 0) {
    throw new Error('Cannot crop image with empty dimensions');
  }

  const normRot = normalizeRotation(rotationDeg);
  const plan = computeOutputPixels(naturalW, naturalH, crop, normRot);

  const drawInto = (fillWhite: boolean): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    canvas.width = plan.outW;
    canvas.height = plan.outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');

    if (fillWhite) {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, plan.outW, plan.outH);
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.save();
    ctx.scale(plan.outW / plan.sw, plan.outH / plan.sh);
    ctx.translate(-plan.sx, -plan.sy);
    ctx.translate(plan.rotW / 2, plan.rotH / 2);
    if (normRot !== 0) {
      ctx.rotate((normRot * Math.PI) / 180);
    }
    ctx.drawImage(img, -naturalW / 2, -naturalH / 2, naturalW, naturalH);
    ctx.restore();
    return canvas;
  };

  const safeBase = sanitizeBaseName(options.baseName || 'ref');
  let blob: Blob;
  const pngCanvas = drawInto(false);
  try {
    blob = await canvasToBlob(pngCanvas, 'image/png');
  } finally {
    pngCanvas.width = 0;
    pngCanvas.height = 0;
  }
  let ext = 'png';
  let mime = 'image/png';

  if (blob.size > PNG_FALLBACK_JPEG_BYTES) {
    const jpgCanvas = drawInto(true);
    try {
      for (const q of [0.92, 0.84, 0.72]) {
        const jpgBlob = await canvasToBlob(jpgCanvas, 'image/jpeg', q);
        blob = jpgBlob;
        ext = 'jpg';
        mime = 'image/jpeg';
        if (jpgBlob.size <= MAX_REF_EXPORT_BYTES) break;
      }
    } finally {
      jpgCanvas.width = 0;
      jpgCanvas.height = 0;
    }
  }

  if (blob.size > MAX_REF_EXPORT_BYTES) {
    throw new Error(`Upload file size invalid (${blob.size} bytes)`);
  }

  return new File([blob], `${safeBase}_crop.${ext}`, { type: mime });
}
