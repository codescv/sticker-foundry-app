import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export const APP_VERSION = '0.1.13';
const GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/codescv/sticker-foundry-app/releases/latest';
const GITHUB_RELEASES_PAGE_URL = 'https://github.com/codescv/sticker-foundry-app/releases/latest';

export const ALLOWED_GITHUB_RELEASE_HOSTS: readonly string[] = [
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
];

export interface ApkDownloadAndInstallOptions {
  url: string;
  version: string;
  expectedSize?: number;
  apkName?: string;
  sha256SumsUrl?: string;
}

export interface ApkInstallResult {
  filePath: string;
  sizeBytes?: number;
  sha256?: string;
  installerLaunched: boolean;
  installed: boolean;
  needsPermission: boolean;
  pendingResume?: boolean;
}

export interface ApkDownloadProgressEvent {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface ApkInstallResumedEvent {
  filePath: string;
  installerLaunched: boolean;
  installed?: boolean;
}

export interface StickerFoundryUpdaterPlugin {
  downloadAndInstallApk(options: ApkDownloadAndInstallOptions): Promise<ApkInstallResult>;
  installApkFile(options: { filePath: string }): Promise<ApkInstallResult>;
  addListener(
    eventName: 'apkDownloadProgress',
    listenerFunc: (event: ApkDownloadProgressEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'apkInstallResumed',
    listenerFunc: (event: ApkInstallResumedEvent) => void,
  ): Promise<PluginListenerHandle>;
}

const NOOP_HANDLE: PluginListenerHandle = {
  remove: async () => {},
};

export const NativeUpdater = registerPlugin<StickerFoundryUpdaterPlugin>('StickerFoundryUpdater');

export function isAllowedGithubReleaseUrl(rawUrl: string): boolean {
  if (/[\r\n]/.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    return ALLOWED_GITHUB_RELEASE_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').trim().split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').trim().split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export interface AndroidUpdateCheckResult {
  hasUpdate: boolean;
  latestVersion: string;
  downloadUrl: string;
  releaseUrl: string;
  apkUrl?: string;
  apkName?: string;
  apkSizeBytes?: number;
  sha256SumsUrl?: string;
}

export async function checkAndroidUpdate(currentVersion = APP_VERSION): Promise<AndroidUpdateCheckResult> {
  const res = await fetch(GITHUB_LATEST_RELEASE_URL, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as {
    tag_name?: string;
    html_url?: string;
    assets?: Array<{ name?: string; browser_download_url?: string; size?: unknown }>;
  };
  const latestVersion = String(data.tag_name ?? '').replace(/^v/i, '').trim() || currentVersion;
  const rawHtmlUrl = typeof data.html_url === 'string' ? data.html_url.trim() : '';
  const releaseUrl = rawHtmlUrl && isAllowedGithubReleaseUrl(rawHtmlUrl) ? rawHtmlUrl : GITHUB_RELEASES_PAGE_URL;
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const apkAsset = assets.find(
    (a) =>
      typeof a?.name === 'string' &&
      a.name.toLowerCase().endsWith('.apk') &&
      typeof a?.browser_download_url === 'string' &&
      isAllowedGithubReleaseUrl(a.browser_download_url),
  );
  const sumsAsset = assets.find(
    (a) =>
      typeof a?.name === 'string' &&
      /^sha256sums(\.txt)?$/i.test(a.name.trim()) &&
      typeof a?.browser_download_url === 'string' &&
      isAllowedGithubReleaseUrl(a.browser_download_url),
  );
  const apkUrl = apkAsset?.browser_download_url;
  const apkName = typeof apkAsset?.name === 'string' ? apkAsset.name : undefined;
  const apkSizeBytes = typeof apkAsset?.size === 'number' && apkAsset.size > 0 ? apkAsset.size : undefined;
  const sha256SumsUrl = sumsAsset?.browser_download_url;
  return {
    hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
    latestVersion,
    downloadUrl: apkUrl || releaseUrl,
    releaseUrl,
    ...(apkUrl ? { apkUrl } : {}),
    ...(apkName ? { apkName } : {}),
    ...(apkSizeBytes !== undefined ? { apkSizeBytes } : {}),
    ...(sha256SumsUrl ? { sha256SumsUrl } : {}),
  };
}

export async function downloadAndInstallApk(options: ApkDownloadAndInstallOptions): Promise<ApkInstallResult> {
  return NativeUpdater.downloadAndInstallApk(options);
}

export async function installApkFile(options: { filePath: string }): Promise<ApkInstallResult> {
  return NativeUpdater.installApkFile(options);
}

export async function onApkDownloadProgress(
  listener: (event: ApkDownloadProgressEvent) => void,
): Promise<PluginListenerHandle> {
  try {
    if (typeof NativeUpdater.addListener !== 'function') return NOOP_HANDLE;
    return await NativeUpdater.addListener('apkDownloadProgress', listener);
  } catch {
    return NOOP_HANDLE;
  }
}

export async function onApkInstallResumed(
  listener: (event: ApkInstallResumedEvent) => void,
): Promise<PluginListenerHandle> {
  try {
    if (typeof NativeUpdater.addListener !== 'function') return NOOP_HANDLE;
    return await NativeUpdater.addListener('apkInstallResumed', listener);
  } catch {
    return NOOP_HANDLE;
  }
}
