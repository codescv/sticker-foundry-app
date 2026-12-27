import { registerPlugin } from '@capacitor/core';
import { isNative } from './platform';

export type ExportMode = 'share' | 'save';

export interface DownloadAndExportZipOptions {
  url: string;
  fileName: string;
  expectedSha256?: string;
  mode: ExportMode;
}

export interface DownloadAndExportZipResult {
  ok: boolean;
  mode: ExportMode | 'web_download' | 'cancelled';
  bytes?: number;
  sha256?: string;
  fileName?: string;
}

export interface StickerFoundryFileExportPlugin {
  downloadAndExportZip(options: DownloadAndExportZipOptions): Promise<DownloadAndExportZipResult>;
}

export const NativeFileExport = registerPlugin<StickerFoundryFileExportPlugin>('StickerFoundryFileExport');

export function sanitizeZipFileName(raw: string): string {
  const base = raw
    .replace(/[/\\]/g, '_')
    .replace(/\.\./g, '_')
    .replace(/\0/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 72);
  const clean = base.replace(/^\.+/, '') || 'sticker-pack';
  return clean.toLowerCase().endsWith('.zip') ? clean : `${clean}.zip`;
}

/**
 * Downloads a signed release ZIP and invokes Android Share Sheet (`mode: 'share'`)
 * or SAF Save to Downloads/Files (`mode: 'save'`). On Web (dev/E2E), fetches the
 * signed URL and triggers a browser download anchor.
 */
export async function downloadAndExportZip(
  options: DownloadAndExportZipOptions,
): Promise<DownloadAndExportZipResult> {
  const safeName = sanitizeZipFileName(options.fileName);

  if (isNative()) {
    return NativeFileExport.downloadAndExportZip({
      url: options.url,
      fileName: safeName,
      ...(options.expectedSha256 ? { expectedSha256: options.expectedSha256 } : {}),
      mode: options.mode,
    });
  }

  // Web dev/E2E fallback: fetch signed ZIP & trigger download anchor.
  const res = await fetch(options.url);
  if (!res.ok) {
    throw new Error(`ZIP download failed (${res.status})`);
  }
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = safeName;
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(objUrl), 5_000);
  }
  return {
    ok: true,
    mode: 'web_download',
    bytes: blob.size,
    fileName: safeName,
  };
}
