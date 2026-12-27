import { registerPlugin } from '@capacitor/core';
import { isNative } from './platform';

export type OtaSyncState =
  | 'up_to_date'
  | 'staged'
  | 'already_staged'
  | 'in_progress'
  | 'incompatible_bridge'
  | 'blocked_version'
  | 'disabled'
  | 'error';

export interface OtaReadyResult {
  confirmed: boolean;
  bundledVersion: string;
  activeVersion: string;
  isOtaActive: boolean;
  pendingVersion?: string | null;
  nativeBridgeVersion?: number;
}

export interface OtaSyncResult {
  status: OtaSyncState;
  bundledVersion: string;
  activeVersion: string;
  pendingVersion?: string | null;
  latestVersion?: string | null;
  minNativeBridgeVersion?: number;
  nativeBridgeVersion: number;
  error?: string;
}

export interface OtaStatus {
  bundledVersion: string;
  activeVersion: string;
  isOtaActive: boolean;
  pendingVersion: string | null;
  nativeBridgeVersion: number;
  manifestUrl?: string;
}

export interface StickerFoundryOtaPlugin {
  notifyAppReady(): Promise<OtaReadyResult>;
  sync(): Promise<OtaSyncResult>;
  getStatus(): Promise<OtaStatus>;
  resetToBundled(): Promise<{ ok: boolean }>;
}

export const NativeOta = registerPlugin<StickerFoundryOtaPlugin>('StickerFoundryOta');

export const OTA_FOREGROUND_SYNC_COOLDOWN_MS = 30 * 60 * 1000;
export const OTA_ERROR_RETRY_BACKOFF_MS = 60 * 1000;
export const OTA_BOOT_SYNC_DELAY_MS = 2_500;

let lastSuccessfulSyncAt = 0;
let lastFailedSyncAt = 0;
let readyNotified = false;

export function resetOtaClientState(): void {
  lastSuccessfulSyncAt = 0;
  lastFailedSyncAt = 0;
  readyNotified = false;
}

export async function notifyOtaAppReady(): Promise<OtaReadyResult | null> {
  if (!isNative() || readyNotified) return null;
  readyNotified = true;
  try {
    return await NativeOta.notifyAppReady();
  } catch {
    readyNotified = false;
    return null;
  }
}

export async function syncOtaInBackground(options?: { force?: boolean; now?: number }): Promise<OtaSyncResult | null> {
  if (!isNative()) return null;
  const now = options?.now ?? Date.now();
  if (!options?.force) {
    if (lastSuccessfulSyncAt > 0 && now - lastSuccessfulSyncAt < OTA_FOREGROUND_SYNC_COOLDOWN_MS) {
      return null;
    }
    if (lastFailedSyncAt > 0 && now - lastFailedSyncAt < OTA_ERROR_RETRY_BACKOFF_MS) {
      return null;
    }
  }
  try {
    const res = await NativeOta.sync();
    if (res && res.status !== 'error') {
      lastSuccessfulSyncAt = now;
      lastFailedSyncAt = 0;
    } else {
      lastFailedSyncAt = now;
    }
    return res;
  } catch {
    lastFailedSyncAt = now;
    return null;
  }
}

export async function getOtaStatus(): Promise<OtaStatus | null> {
  if (!isNative()) return null;
  try {
    const raw = await NativeOta.getStatus();
    if (!raw || typeof raw !== 'object') return null;
    return {
      bundledVersion: String(raw.bundledVersion ?? ''),
      activeVersion: String(raw.activeVersion ?? ''),
      isOtaActive: Boolean(raw.isOtaActive),
      pendingVersion: typeof raw.pendingVersion === 'string' && raw.pendingVersion.trim() ? raw.pendingVersion.trim() : null,
      nativeBridgeVersion: Number(raw.nativeBridgeVersion ?? 1),
      manifestUrl: typeof raw.manifestUrl === 'string' ? raw.manifestUrl : undefined,
    };
  } catch {
    return null;
  }
}

export async function resetOtaToBundled(): Promise<boolean> {
  if (!isNative()) return false;
  try {
    const res = await NativeOta.resetToBundled();
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}
