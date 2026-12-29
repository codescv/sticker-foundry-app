import jsQR from 'jsqr';
import { getPlatform, isNative } from './platform';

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

export type NativeQrOutcome =
  | { status: 'scanned'; value: string }
  | { status: 'cancelled' }
  | { status: 'unavailable' }
  | { status: 'error'; code?: string; message: string };

/**
 * Invokes the native iOS `Camera.scanQRCode` sheet when available on the Capacitor bridge.
 * Returns `{ status: 'unavailable' }` on platforms where the in-WebView `<QrScannerModal>` should be used.
 *
 * Strictly iOS-only: `scanQRCode` exists only in the iOS Capacitor bridge; Android's stock
 * `@capacitor/camera` plugin omits it and logs without rejecting.
 */
export async function tryNativeQrScan(lang?: string): Promise<NativeQrOutcome> {
  if (!isNative() || getPlatform() !== 'ios') return { status: 'unavailable' };
  const cap = (globalThis as unknown as {
    Capacitor?: {
      nativePromise?: (plugin: string, method: string, options: Record<string, unknown>) => Promise<{ value?: string }>;
    };
  }).Capacitor;
  if (typeof cap?.nativePromise !== 'function') return { status: 'unavailable' };
  try {
    const res = await cap.nativePromise('Camera', 'scanQRCode', lang ? { lang } : {});
    const val = res?.value?.trim();
    return val ? { status: 'scanned', value: val } : { status: 'cancelled' };
  } catch (err) {
    const rawCode =
      typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code.trim()
        : '';
    const msg = err instanceof Error ? err.message : String(err);
    if (/cancel/i.test(msg)) return { status: 'cancelled' };
    if (
      rawCode === 'UNIMPLEMENTED' ||
      rawCode === 'UNAVAILABLE' ||
      /\b(UNIMPLEMENTED|UNAVAILABLE)\b|not implemented/i.test(msg)
    ) {
      return { status: 'unavailable' };
    }
    return { status: 'error', ...(rawCode ? { code: rawCode } : {}), message: msg };
  }
}
