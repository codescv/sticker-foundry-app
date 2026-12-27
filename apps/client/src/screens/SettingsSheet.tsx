import { useEffect, useState } from 'react';
import { AppFeedbackCard } from '../components/AppFeedbackCard';
import { Icon } from '../components/Icons';
import { LOCALE_LABELS, SUPPORTED_LOCALES } from '../i18n';
import { errorText } from '../i18n/errors';
import { isValidEmail } from '../native/feedback';
import { resetOtaToBundled, syncOtaInBackground } from '../native/ota';
import { getPlatform, isNative } from '../native/platform';
import {
  APP_VERSION,
  checkAndroidUpdate,
  downloadAndInstallApk,
  installApkFile,
  onApkDownloadProgress,
  onApkInstallResumed,
} from '../native/updater';
import { useAuthStore } from '../store/authStore';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

function isPluginUnimplemented(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 'UNIMPLEMENTED' || (typeof message === 'string' && /not implemented/i.test(message));
}

export function SettingsSheet() {
  const t = useT();
  const locale = useUiStore((s) => s.locale);
  const setLocale = useUiStore((s) => s.setLocale);
  const popSubScreen = useUiStore((s) => s.popSubScreen);
  const showToast = useUiStore((s) => s.showToast);

  const relayOrigin = useAuthStore((s) => s.relayOrigin);
  const deviceId = useAuthStore((s) => s.deviceId);
  const connectionState = useAuthStore((s) => s.connectionState);
  const runnerAlive = useAuthStore((s) => s.runnerAlive);
  const agentEmail = useAuthStore((s) => s.agentEmail);
  const emailRelayEnabled = useAuthStore((s) => s.emailRelayEnabled);
  const otaStatus = useAuthStore((s) => s.otaStatus);
  const saveAgentEmail = useAuthStore((s) => s.saveAgentEmail);
  const unpair = useAuthStore((s) => s.unpair);
  const refreshOtaStatus = useAuthStore((s) => s.refreshOtaStatus);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const bootstrap = useStudioStore((s) => s.bootstrap);
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const autopilot = activeProject?.settings?.autopilot === 'full' ? 'full' : 'gate_keyframes';

  const [emailInput, setEmailInput] = useState(agentEmail);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null);
  const [downloadedApk, setDownloadedApk] = useState<{
    version: string;
    filePath: string;
    needsPermission: boolean;
    pendingResume?: boolean;
  } | null>(null);
  const [updateStatus, setUpdateStatus] = useState<string | null>(null);

  const isAndroid = getPlatform() === 'android';
  const installedApkVersion = otaStatus?.bundledVersion || APP_VERSION;
  const activeWebVersion = otaStatus?.activeVersion || installedApkVersion;
  const hasSeparateWebOta = Boolean(otaStatus?.isOtaActive && activeWebVersion !== installedApkVersion);

  useEffect(() => {
    setEmailInput(agentEmail);
  }, [agentEmail]);

  useEffect(() => {
    void refreshOtaStatus();
  }, [refreshOtaStatus]);

  useEffect(() => {
    if (!isAndroid) return;
    let disposed = false;
    let removeFn: (() => Promise<void>) | undefined;
    void onApkInstallResumed((ev) => {
      if (disposed) return;
      if (!ev.installerLaunched) {
        setDownloadedApk((prev) => (prev ? { ...prev, needsPermission: false, pendingResume: false } : prev));
        setUpdateStatus(t('settingsLaunchInstallFailed'));
        return;
      }
      setDownloadedApk((prev) => {
        const version = prev?.version ?? '';
        setUpdateStatus(
          version ? t('settingsDownloadedLaunching', { version }) : t('settingsLaunchingInstaller'),
        );
        return prev
          ? { ...prev, filePath: ev.filePath || prev.filePath, needsPermission: false, pendingResume: false }
          : prev;
      });
    }).then((h) => {
      if (disposed) void h.remove();
      else removeFn = () => h.remove();
    });
    return () => {
      disposed = true;
      if (removeFn) void removeFn();
    };
  }, [isAndroid, t]);

  const handleSaveEmail = async () => {
    const trimmed = emailInput.trim();
    if (trimmed && !isValidEmail(trimmed)) {
      showToast(t('settingsAgentEmailPlaceholder'), 'danger');
      return;
    }
    await saveAgentEmail(trimmed);
    showToast(t('settingsAgentEmailSaved'), 'mint');
  };

  const handleAutopilotChange = async (mode: 'gate_keyframes' | 'full') => {
    if (!activeProjectId) return;
    try {
      await getRuntime().api.patchProject(activeProjectId, {
        settings: { ...(activeProject?.settings ?? {}), autopilot: mode },
      });
      await bootstrap();
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    }
  };

  const handleCheckUpdate = async () => {
    if (checkingUpdate || downloadingUpdate) return;
    setCheckingUpdate(true);
    setUpdateStatus(null);

    const [otaOutcome, apkOutcome] = await Promise.allSettled([
      isNative() ? syncOtaInBackground({ force: true }) : Promise.resolve(null),
      checkAndroidUpdate(installedApkVersion),
    ]);
    await refreshOtaStatus();
    setCheckingUpdate(false);

    const otaRes = otaOutcome.status === 'fulfilled' ? otaOutcome.value : null;
    const otaStaged = otaRes?.status === 'staged' || otaRes?.status === 'already_staged';

    if (apkOutcome.status === 'rejected') {
      if (otaStaged) {
        const msg = t('settingsOtaStaged');
        setUpdateStatus(msg);
        showToast(msg, 'mint');
        return;
      }
      const msg = t('settingsCheckUpdateFailed');
      setUpdateStatus(msg);
      showToast(msg, 'danger');
      return;
    }

    const apkRes = apkOutcome.value;
    if (!apkRes.hasUpdate) {
      setDownloadedApk(null);
      setDownloadPercent(null);
      if (otaStaged) {
        const msg = t('settingsOtaStaged');
        setUpdateStatus(msg);
        showToast(msg, 'mint');
      } else {
        const msg = t('settingsAlreadyLatest', { version: installedApkVersion });
        setUpdateStatus(msg);
        showToast(msg, 'ink');
      }
      return;
    }

    // Newer GitHub Release exists. On non-Android Web or releases without an APK asset, open the release page.
    if (!isAndroid || !apkRes.apkUrl) {
      setDownloadedApk(null);
      setDownloadPercent(null);
      if (typeof window !== 'undefined') {
        window.open(apkRes.releaseUrl, '_blank', 'noopener,noreferrer');
      }
      const msg = t('settingsReleaseOpened', { version: apkRes.latestVersion });
      setUpdateStatus(msg);
      showToast(msg, 'mint');
      return;
    }

    setDownloadingUpdate(true);
    setDownloadPercent(0);
    setDownloadedApk(null);
    setUpdateStatus(t('settingsDownloadingApk', { version: apkRes.latestVersion }));
    showToast(t('settingsFoundNewApk', { version: apkRes.latestVersion }), 'mint');

    const progressHandle = await onApkDownloadProgress((ev) => {
      const pct = typeof ev.percent === 'number' && ev.percent >= 0 ? Math.min(100, Math.round(ev.percent)) : -1;
      setDownloadPercent(pct >= 0 ? pct : null);
      setUpdateStatus(
        pct >= 0
          ? t('settingsDownloadingApkPct', { version: apkRes.latestVersion, pct })
          : t('settingsDownloadingApk', { version: apkRes.latestVersion }),
      );
    });

    try {
      const installRes = await downloadAndInstallApk({
        url: apkRes.apkUrl,
        version: apkRes.latestVersion,
        ...(apkRes.apkSizeBytes !== undefined ? { expectedSize: apkRes.apkSizeBytes } : {}),
        ...(apkRes.apkName ? { apkName: apkRes.apkName } : {}),
        ...(apkRes.sha256SumsUrl ? { sha256SumsUrl: apkRes.sha256SumsUrl } : {}),
      });
      const needsPermission = Boolean(installRes.needsPermission);
      const pendingResume = Boolean(installRes.pendingResume);
      const installerLaunched = Boolean(installRes.installerLaunched) && !needsPermission && !pendingResume;
      setDownloadPercent(100);
      setDownloadedApk({
        version: apkRes.latestVersion,
        filePath: installRes.filePath,
        needsPermission,
        pendingResume,
      });
      if (needsPermission) {
        const msg = t('settingsInstallPermissionNeeded');
        setUpdateStatus(msg);
        showToast(msg, 'amber');
      } else if (installerLaunched) {
        const msg = t('settingsDownloadedLaunching', { version: apkRes.latestVersion });
        setUpdateStatus(msg);
        showToast(msg, 'mint');
      } else {
        setUpdateStatus(t('settingsDownloadedPendingResume', { version: apkRes.latestVersion }));
      }
    } catch (err) {
      setDownloadPercent(null);
      if (isPluginUnimplemented(err)) {
        // Running a newer Web OTA bundle on an older native APK without StickerFoundryUpdater:
        // open the GitHub Release page so the user can upgrade the native APK directly.
        if (typeof window !== 'undefined') {
          window.open(apkRes.releaseUrl, '_blank', 'noopener,noreferrer');
        }
        const msg = t('settingsReleaseOpened', { version: apkRes.latestVersion });
        setUpdateStatus(msg);
        showToast(msg, 'mint');
      } else {
        const msg = t('settingsDownloadFailed', { version: apkRes.latestVersion });
        setUpdateStatus(msg);
        showToast(msg, 'danger');
      }
    } finally {
      await progressHandle.remove().catch(() => {});
      setDownloadingUpdate(false);
    }
  };

  const handleInstallCachedApk = async () => {
    if (!downloadedApk || downloadingUpdate) return;
    try {
      const res = await installApkFile({ filePath: downloadedApk.filePath });
      const needsPermission = Boolean(res.needsPermission);
      const pendingResume = Boolean(res.pendingResume);
      const installerLaunched = Boolean(res.installerLaunched) && !needsPermission && !pendingResume;
      setDownloadedApk((prev) => (prev ? { ...prev, needsPermission, pendingResume } : prev));
      if (needsPermission) {
        const msg = t('settingsInstallPermissionNeeded');
        setUpdateStatus(msg);
        showToast(msg, 'amber');
      } else if (installerLaunched) {
        setUpdateStatus(t('settingsDownloadedLaunching', { version: downloadedApk.version }));
      } else {
        setUpdateStatus(t('settingsDownloadedPendingResume', { version: downloadedApk.version }));
      }
    } catch {
      const msg = t('settingsLaunchInstallFailed');
      setUpdateStatus(msg);
      showToast(msg, 'danger');
    }
  };

  const handleResetOta = async () => {
    const ok = await resetOtaToBundled();
    await refreshOtaStatus();
    if (ok) showToast(t('settingsOtaReset'), 'ink');
  };

  const handleUnpair = async () => {
    await unpair();
    useStudioStore.getState().reset();
    popSubScreen();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }} data-testid="settings-screen">
      <div className="sub-nav">
        <div className="sub-nav-left">
          <button type="button" className="icon-btn sm" onClick={() => popSubScreen()} aria-label={t('back')} data-testid="settings-back-btn">
            <Icon name="chevron-left" size={16} />
          </button>
          <span className="sub-nav-title">{t('settingsTitle')}</span>
        </div>
      </div>

      <div className="sf-scroll sub-screen" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {/* Language Switcher */}
        <div className="card" style={{ padding: 14 }}>
          <div className="sec-row" style={{ marginBottom: 10 }}>
            <span className="sec-label">
              <Icon name="globe" size={14} color="var(--persimmon)" />
              {t('settingsLanguageTitle')}
            </span>
          </div>
          <div className="seg-toggle" style={{ width: '100%', display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)' }}>
            {SUPPORTED_LOCALES.map((loc) => (
              <button
                key={loc}
                type="button"
                className={`seg-opt${locale === loc ? ' active' : ''}`}
                data-testid={`settings-lang-${loc}`}
                onClick={() => void setLocale(loc)}
              >
                {LOCALE_LABELS[loc]}
              </button>
            ))}
          </div>
        </div>

        {/* Backend Agent Route Runtime Config */}
        <div className="card" style={{ padding: 14 }}>
          <div className="sec-row" style={{ marginBottom: 6 }}>
            <span className="sec-label">
              <Icon name="link" size={14} color="var(--persimmon)" />
              {t('settingsAgentEmailTitle')}
            </span>
            <span className={emailRelayEnabled ? 'safe-pill' : 'warn-pill'}>
              {emailRelayEnabled ? t('settingsEmailRelayReady') : t('settingsEmailRelayFallback')}
            </span>
          </div>
          <p style={{ fontSize: 11.5, color: 'var(--taupe)', marginBottom: 10 }}>{t('settingsAgentEmailHint')}</p>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              className="sf-input"
              placeholder={t('settingsAgentEmailPlaceholder')}
              value={emailInput}
              onChange={(e) => setEmailInput(e.target.value)}
              data-testid="settings-agent-email-input"
            />
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleSaveEmail()}
              data-testid="settings-agent-email-save"
            >
              {t('save')}
            </button>
          </div>
        </div>

        {/* Autopilot Mode */}
        {activeProject && (
          <div className="card" style={{ padding: 14 }}>
            <div className="sec-label" style={{ marginBottom: 10 }}>
              <Icon name="sliders" size={14} color="var(--persimmon)" />
              {t('settingsAutopilotTitle')}
            </div>
            <div className="seg-toggle" style={{ width: '100%', display: 'grid', gridTemplateColumns: '1fr 1fr' }}>
              <button
                type="button"
                className={`seg-opt${autopilot === 'gate_keyframes' ? ' active' : ''}`}
                onClick={() => void handleAutopilotChange('gate_keyframes')}
              >
                {t('settingsAutopilotGate')}
              </button>
              <button
                type="button"
                className={`seg-opt${autopilot === 'full' ? ' active' : ''}`}
                onClick={() => void handleAutopilotChange('full')}
              >
                {t('settingsAutopilotFull')}
              </button>
            </div>
          </div>
        )}

        {/* Relay Connection Status */}
        <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="sec-row">
            <span className="sec-label">
              <Icon name="shield-check" size={14} color="var(--mint)" />
              {t('settingsConnection')}
            </span>
            <span className={connectionState === 'online' ? 'safe-pill' : 'warn-pill'}>
              {connectionState === 'online' ? t('online') : t('engineOffline')}
            </span>
          </div>
          <div className="sec-row" style={{ fontSize: 12 }}>
            <span style={{ color: 'var(--taupe)' }}>{t('settingsServerUrl')}</span>
            <span className="num-font" style={{ color: 'var(--ink)', maxWidth: 210, overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {relayOrigin}
            </span>
          </div>
          <div className="sec-row" style={{ fontSize: 12 }}>
            <span style={{ color: 'var(--taupe)' }}>{t('settingsDeviceId')}</span>
            <span className="num-font" style={{ color: 'var(--ink-2)' }}>{deviceId || '-'}</span>
          </div>
          <div className="sec-row" style={{ fontSize: 12 }}>
            <span style={{ color: 'var(--taupe)' }}>{t('settingsRunnerStatus')}</span>
            <span className={runnerAlive ? 'safe-pill' : 'warn-pill'}>
              {runnerAlive ? t('settingsRunnerAlive') : t('settingsRunnerStopped')}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-danger-soft"
            style={{ width: '100%', marginTop: 4 }}
            onClick={() => void handleUnpair()}
            data-testid="settings-unpair-btn"
          >
            {t('settingsUnpair')}
          </button>
        </div>

        {/* App Feedback (Vibe Coding Email) */}
        <AppFeedbackCard />

        {/* Unified OTA & Android APK Updates */}
        <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="settings-update-card">
          <div className="sec-row">
            <span className="sec-label">
              <Icon name="refresh" size={14} color="var(--sky)" />
              {t('settingsUpdateTitle')}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span className="soft-pill num-font" data-testid="settings-app-version">
                v{installedApkVersion}
              </span>
              {hasSeparateWebOta && (
                <span className="info-pill num-font" data-testid="settings-web-ota-version">
                  Web v{activeWebVersion}
                </span>
              )}
            </div>
          </div>

          {otaStatus?.pendingVersion && (
            <div className="safe-pill" style={{ alignSelf: 'flex-start' }} data-testid="ota-pending-note">
              {t('settingsOtaPending')}: v{otaStatus.pendingVersion}
            </div>
          )}

          {downloadingUpdate && downloadPercent != null && (
            <div
              className="progress-track"
              style={{ marginTop: 0 }}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={downloadPercent}
            >
              <div className="progress-fill" style={{ width: `${downloadPercent}%` }} />
            </div>
          )}

          {updateStatus && (
            <p style={{ fontSize: 11.5, color: 'var(--ink-2)' }} data-testid="update-status-text">
              {updateStatus}
            </p>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ flex: 1 }}
              disabled={checkingUpdate || downloadingUpdate}
              onClick={() => void handleCheckUpdate()}
              data-testid="check-update-btn"
            >
              <Icon name={checkingUpdate || downloadingUpdate ? 'spinner' : 'refresh'} size={13} />
              {checkingUpdate
                ? t('settingsCheckingUpdate')
                : downloadingUpdate
                  ? downloadPercent != null
                    ? t('settingsDownloadingBtnPct', { pct: downloadPercent })
                    : t('settingsDownloadingBtn')
                  : t('settingsOtaCheck')}
            </button>
            {isNative() && otaStatus?.isOtaActive && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ flex: 1 }}
                disabled={checkingUpdate || downloadingUpdate}
                onClick={() => void handleResetOta()}
                data-testid="reset-ota-btn"
              >
                {t('settingsOtaReset')}
              </button>
            )}
          </div>

          {downloadedApk && !downloadingUpdate && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ width: '100%' }}
              onClick={() => void handleInstallCachedApk()}
              data-testid="install-update-btn"
            >
              <Icon name="download" size={13} />
              {downloadedApk.needsPermission
                ? t('settingsContinueInstallBtn', { version: downloadedApk.version })
                : t('settingsInstallApkBtn', { version: downloadedApk.version })}
            </button>
          )}

          {!isNative() && (
            <p style={{ fontSize: 11, color: 'var(--taupe)' }}>{t('settingsOtaWebNote')}</p>
          )}
        </div>
      </div>
    </div>
  );
}
