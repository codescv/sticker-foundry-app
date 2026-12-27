import { useCallback, useEffect, useState } from 'react';
import { App as CapApp } from '@capacitor/app';
import { FloatingDock } from './components/FloatingDock';
import { HostConfirmModal } from './components/HostConfirmModal';
import { Icon } from './components/Icons';
import { KeyframePickModal } from './components/KeyframePickModal';
import { ProjectSwitcher } from './components/ProjectSwitcher';
import { QrScannerModal } from './components/QrScannerModal';
import { ToastStack } from './components/ToastStack';
import { onPairingDeepLink, type ParsedPairingLink } from './native/deeplinks';
import {
  notifyOtaAppReady,
  OTA_BOOT_SYNC_DELAY_MS,
  syncOtaInBackground,
} from './native/ota';
import { isNative } from './native/platform';
import { ApiError } from './net/api';
import { AgentEmailScreen } from './screens/AgentEmailScreen';
import { CharacterDesignScreen } from './screens/CharacterDesignScreen';
import { ExportZipScreen } from './screens/ExportZipScreen';
import { FineTuneScreen } from './screens/FineTuneScreen';
import { IdeaGeneratorScreen } from './screens/IdeaGeneratorScreen';
import { PairingScreen } from './screens/PairingScreen';
import { SettingsSheet } from './screens/SettingsSheet';
import { StickerBoardScreen } from './screens/StickerBoardScreen';
import { VersionPkModal } from './screens/VersionPkModal';
import { useAuthStore } from './store/authStore';
import { getRuntime } from './store/runtime';
import { useT, useUiStore } from './store/uiStore';

export function App() {
  const t = useT();

  const booting = useAuthStore((s) => s.booting);
  const paired = useAuthStore((s) => s.paired);
  const connectionState = useAuthStore((s) => s.connectionState);
  const runnerAlive = useAuthStore((s) => s.runnerAlive);
  const boot = useAuthStore((s) => s.boot);
  const redeemPairing = useAuthStore((s) => s.redeemPairing);

  const activeTab = useUiStore((s) => s.activeTab);
  const subStack = useUiStore((s) => s.subStack);
  const qrModalOpen = useUiStore((s) => s.qrModalOpen);
  const pendingHostConfirm = useUiStore((s) => s.pendingHostConfirm);
  const initLocale = useUiStore((s) => s.initLocale);
  const setQrModalOpen = useUiStore((s) => s.setQrModalOpen);
  const setPendingHostConfirm = useUiStore((s) => s.setPendingHostConfirm);
  const popSubScreen = useUiStore((s) => s.popSubScreen);
  const setTab = useUiStore((s) => s.setTab);
  const showToast = useUiStore((s) => s.showToast);

  const [confirmBusy, setConfirmBusy] = useState(false);

  // Initial boot: locale + secureStore hydration + OTA ready signal
  useEffect(() => {
    void initLocale();
    void boot();
    void notifyOtaAppReady();
    const otaTimer = setTimeout(() => {
      void syncOtaInBackground();
    }, OTA_BOOT_SYNC_DELAY_MS);
    return () => clearTimeout(otaTimer);
  }, [initLocale, boot]);

  // Deep link (`sfpair://`) listener -> ALWAYS shows HostConfirmModal first
  useEffect(() => {
    return onPairingDeepLink((link) => {
      setPendingHostConfirm(link);
    });
  }, [setPendingHostConfirm]);

  // Capacitor Android hardware back button + foreground resume WS replay & OTA check
  useEffect(() => {
    if (!isNative()) return;
    let active = true;
    const handles: Array<{ remove: () => Promise<void> }> = [];

    void CapApp.addListener('backButton', () => {
      const handled = popSubScreen();
      if (!handled && useUiStore.getState().activeTab !== 'character') {
        setTab('character');
      }
    })
      .then((h) => {
        if (active) handles.push(h);
        else void h.remove();
      })
      .catch(() => undefined);

    void CapApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        getRuntime().ws.reconnectNow();
        void syncOtaInBackground();
      }
    })
      .then((h) => {
        if (active) handles.push(h);
        else void h.remove();
      })
      .catch(() => undefined);

    return () => {
      active = false;
      for (const h of handles) void h.remove();
    };
  }, [popSubScreen, setTab]);

  const handleConfirmPairingLink = async (link: ParsedPairingLink) => {
    if (confirmBusy) return;
    setConfirmBusy(true);
    try {
      await redeemPairing(link.url, link.code);
      setPendingHostConfirm(null);
      setQrModalOpen(false);
    } catch (err) {
      showToast(
        err instanceof ApiError && err.status === 503
          ? t('pairEngineOfflineErr')
          : t('pairFailedErr'),
        'danger',
      );
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleQrClose = useCallback(() => {
    setQrModalOpen(false);
  }, [setQrModalOpen]);

  const handleQrScanned = useCallback(
    (link: ParsedPairingLink) => {
      setQrModalOpen(false);
      setPendingHostConfirm(link);
    },
    [setQrModalOpen, setPendingHostConfirm],
  );

  const topSub = subStack.length > 0 ? subStack[subStack.length - 1] : null;

  return (
    <div className="sf-shell">
      <ToastStack />

      {booting ? (
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            color: 'var(--taupe)',
          }}
        >
          <Icon name="sparkle" size={28} color="var(--persimmon)" />
          <span style={{ fontWeight: 600 }}>{t('loading')}</span>
        </div>
      ) : !paired ? (
        <PairingScreen />
      ) : (
        <>
          {/* Engine Offline / Runner Offline Banners */}
          {connectionState === 'engine_offline' && (
            <div className="runner-banner" data-testid="engine-offline-banner">
              <Icon name="alert" size={16} />
              <span>{t('engineOfflineBanner')}</span>
            </div>
          )}
          {connectionState === 'online' && !runnerAlive && (
            <div className="runner-banner" data-testid="runner-offline-banner">
              <Icon name="alert" size={16} />
              <span>{t('runnerOfflineBanner')}</span>
            </div>
          )}

          {/* Active Sub-Screen OR Main 4-Tab Shell */}
          {topSub ? (
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              {topSub.type === 'fine-tune' && (
                <FineTuneScreen slotId={topSub.slotId} candidateId={topSub.candidateId} />
              )}
              {topSub.type === 'agent-email' && (
                <AgentEmailScreen
                  scope={topSub.scope}
                  slotId={topSub.slotId}
                  candidateId={topSub.candidateId}
                  targetRefId={topSub.targetRefId}
                />
              )}
              {topSub.type === 'version-pk' && (
                <VersionPkModal
                  slotId={topSub.slotId}
                  leftId={topSub.leftId}
                  rightId={topSub.rightId}
                />
              )}
              {topSub.type === 'keyframe-pick' && (
                <KeyframePickModal slotId={topSub.slotId} candidateId={topSub.candidateId} />
              )}
              {topSub.type === 'settings' && <SettingsSheet />}
            </div>
          ) : (
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              {activeTab === 'character' && <CharacterDesignScreen />}
              {activeTab === 'ideas' && <IdeaGeneratorScreen />}
              {activeTab === 'board' && <StickerBoardScreen />}
              {activeTab === 'export' && <ExportZipScreen />}
              <FloatingDock />
            </div>
          )}

          <ProjectSwitcher />
        </>
      )}

      {/* Global Pairing Modals */}
      <QrScannerModal
        open={qrModalOpen}
        onClose={handleQrClose}
        onScanned={handleQrScanned}
      />

      <HostConfirmModal
        link={pendingHostConfirm}
        busy={confirmBusy}
        onCancel={() => setPendingHostConfirm(null)}
        onConfirm={(link) => void handleConfirmPairingLink(link)}
      />
    </div>
  );
}
