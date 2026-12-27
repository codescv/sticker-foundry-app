import jsQR from 'jsqr';

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

/**
 * Decodes a QR code from RGBA pixels using `jsQR` with `attemptBoth` inversion so both
 * dark-on-light and inverted terminal QR codes decode reliably.
 */
export function decodeQrFromImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): string | null {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) return null;
  const hit = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
  const text = hit?.data?.trim();
  return text ? text : null;
}

/**
 * Decodes a QR code from a live video frame, image, or ImageBitmap.
 * Prefers hardware `BarcodeDetector` when present, falling back to Canvas 2D + `jsQR`.
 */
export async function decodeQrFromSource(
  source: HTMLVideoElement | HTMLImageElement | ImageBitmap,
  canvas: HTMLCanvasElement,
  maxDim = 960,
): Promise<string | null> {
  const Ctor = (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;
  if (typeof Ctor === 'function') {
    try {
      const detector = new Ctor({ formats: ['qr_code'] });
      const results = await detector.detect(source);
      const val = results?.[0]?.rawValue?.trim();
      if (val) return val;
    } catch {
      // Fall through to canvas + jsQR.
    }
  }

  const rawW =
    source instanceof HTMLVideoElement
      ? source.videoWidth
      : source instanceof HTMLImageElement
        ? source.naturalWidth || source.width
        : source.width;
  const rawH =
    source instanceof HTMLVideoElement
      ? source.videoHeight
      : source instanceof HTMLImageElement
        ? source.naturalHeight || source.height
        : source.height;
  if (!rawW || !rawH) return null;

  const scale = Math.min(1, maxDim / Math.max(rawW, rawH));
  const w = Math.max(1, Math.round(rawW * scale));
  const h = Math.max(1, Math.round(rawH * scale));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, w, h);
  const imgData = ctx.getImageData(0, 0, w, h);
  return decodeQrFromImageData(imgData.data, w, h);
}

/**
 * Decodes a QR code from a gallery-selected image Blob / File.
 */
export async function decodeQrFromBlob(blob: Blob): Promise<string | null> {
  const canvas = document.createElement('canvas');
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      try {
        return await decodeQrFromSource(bmp, canvas, 1280);
      } finally {
        bmp.close?.();
      }
    } catch {
      // Fall back to HTMLImageElement.
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load failed'));
      el.src = url;
    });
    return await decodeQrFromSource(img, canvas, 1280);
  } finally {
    URL.revokeObjectURL(url);
  }
}
