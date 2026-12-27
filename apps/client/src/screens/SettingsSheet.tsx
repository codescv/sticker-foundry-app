import { useEffect, useState } from 'react';
import { LOCALE_LABELS, SUPPORTED_LOCALES } from '../i18n';
import { errorText } from '../i18n/errors';
import { isValidEmail } from '../native/feedback';
import { isNative } from '../native/platform';
import { resetOtaToBundled, syncOtaInBackground } from '../native/ota';
import { useAuthStore } from '../store/authStore';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';
import { Icon } from '../components/Icons';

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
  const [otaBusy, setOtaBusy] = useState(false);

  useEffect(() => {
    setEmailInput(agentEmail);
  }, [agentEmail]);

  useEffect(() => {
    void refreshOtaStatus();
  }, [refreshOtaStatus]);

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

  const handleCheckOta = async () => {
    setOtaBusy(true);
    try {
      const res = await syncOtaInBackground({ force: true });
      await refreshOtaStatus();
      if (!res) return;
      if (res.status === 'staged' || res.status === 'already_staged') {
        showToast(t('settingsOtaStaged'), 'mint');
      } else if (res.status === 'up_to_date') {
        showToast(t('settingsOtaUpToDate'), 'ink');
      } else if (res.error) {
        showToast(t('errGeneric'), 'amber');
      }
    } finally {
      setOtaBusy(false);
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

        {/* OTA Status */}
        <div className="card" style={{ padding: 14 }}>
          <div className="sec-row" style={{ marginBottom: 8 }}>
            <span className="sec-label">
              <Icon name="refresh" size={14} color="var(--sky)" />
              {t('settingsOtaTitle')}
            </span>
            {otaStatus && (
              <span className="soft-pill num-font">v{otaStatus.activeVersion || otaStatus.bundledVersion}</span>
            )}
          </div>
          {isNative() ? (
            <>
              {otaStatus?.pendingVersion && (
                <div className="safe-pill" style={{ marginBottom: 10 }}>
                  {t('settingsOtaPending')}: v{otaStatus.pendingVersion}
                </div>
              )}
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ flex: 1 }}
                  disabled={otaBusy}
                  onClick={() => void handleCheckOta()}
                >
                  {t('settingsOtaCheck')}
                </button>
                {otaStatus?.isOtaActive && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ flex: 1 }}
                    onClick={() => void handleResetOta()}
                  >
                    {t('settingsOtaReset')}
                  </button>
                )}
              </div>
            </>
          ) : (
            <p style={{ fontSize: 11.5, color: 'var(--taupe)' }}>{t('settingsOtaWebNote')}</p>
          )}
        </div>
      </div>
    </div>
  );
}
