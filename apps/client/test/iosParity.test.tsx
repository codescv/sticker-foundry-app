import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type StatusListener = (status: unknown) => void;

const capMock = vi.hoisted(() => ({
  platform: 'ios' as 'web' | 'ios' | 'android',
  getStatus: vi.fn(),
  sync: vi.fn(),
  addListener: vi.fn(),
  removeListener: vi.fn(),
  nativePromise: vi.fn(),
  listeners: new Set<StatusListener>(),
}));

vi.mock('../src/native/platform', () => ({
  getPlatform: () => capMock.platform,
  isNative: () => capMock.platform !== 'web',
}));

vi.mock('@capacitor/core', async () => {
  const actual = await vi.importActual<typeof import('@capacitor/core')>('@capacitor/core');
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      getPlatform: () => capMock.platform,
      isNativePlatform: () => capMock.platform !== 'web',
    },
    registerPlugin: (name: string) => {
      if (name === 'StickerFoundryOta') {
        return {
          getStatus: capMock.getStatus,
          sync: capMock.sync,
          addListener: capMock.addListener,
        };
      }
      if (name === 'StickerFoundryUpdater') {
        return {
          addListener: vi.fn().mockResolvedValue({ remove: vi.fn() }),
        };
      }
      if (name === 'Preferences') {
        return {
          get: vi.fn().mockResolvedValue({ value: null }),
          set: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        };
      }
      return actual.registerPlugin(name);
    },
  };
});

import { getOtaSyncDisplay, resetOtaClientState, subscribeOtaStatus, syncOtaInBackground } from '../src/native/ota';
import { tryNativeQrScan } from '../src/native/qr';
import { PairingScreen } from '../src/screens/PairingScreen';
import { SettingsSheet } from '../src/screens/SettingsSheet';
import { useAuthStore } from '../src/store/authStore';
import { useUiStore } from '../src/store/uiStore';

beforeEach(() => {
  resetOtaClientState();
  capMock.platform = 'ios';
  capMock.getStatus.mockReset();
  capMock.sync.mockReset();
  capMock.addListener.mockReset();
  capMock.removeListener.mockReset();
  capMock.nativePromise.mockReset();
  capMock.listeners.clear();
  capMock.addListener.mockImplementation(async (_event: string, cb: StatusListener) => {
    capMock.listeners.add(cb);
    return {
      remove: () => {
        capMock.listeners.delete(cb);
        capMock.removeListener();
      },
    };
  });
  useAuthStore.setState({
    booting: false,
    paired: true,
    relayOrigin: 'https://relay.example.com',
    deviceId: 'dev_ios_1',
    connectionState: 'online',
    runnerAlive: true,
    otaStatus: null,
  });
  useUiStore.setState({ locale: 'zh-CN' });
  (globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
    nativePromise: capMock.nativePromise,
  };
});

afterEach(() => {
  resetOtaClientState();
  delete (globalThis as unknown as { Capacitor?: unknown }).Capacitor;
  vi.restoreAllMocks();
});

describe('iOS parity: passive OTA status, no check-update button, and iOS-only native QR scan', () => {
  it('omits manual check-update button on iOS and renders live passive OTA sync status transitions', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    capMock.getStatus.mockResolvedValue({
      bundledVersion: '0.1.19',
      activeVersion: '0.1.19',
      isOtaActive: false,
      pendingVersion: null,
      nativeBridgeVersion: 2,
      isSyncing: false,
      syncPhase: 'idle',
    });

    const { unmount } = render(<SettingsSheet />);
    await waitFor(() => {
      expect(capMock.listeners.size).toBe(1);
    });
    expect(screen.queryByTestId('check-update-btn')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    const emit = (payload: unknown) => {
      act(() => {
        for (const cb of capMock.listeners) cb(payload);
      });
    };

    emit({
      bundledVersion: '0.1.19',
      activeVersion: '0.1.19',
      isOtaActive: false,
      pendingVersion: null,
      nativeBridgeVersion: 2,
      isSyncing: true,
      syncPhase: 'checking',
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在检查更新…');

    emit({
      bundledVersion: '0.1.19',
      activeVersion: '0.1.19',
      isOtaActive: false,
      pendingVersion: null,
      nativeBridgeVersion: 2,
      isSyncing: true,
      syncPhase: 'downloading',
      syncTargetVersion: '0.1.20',
      syncDownloadedBytes: 420,
      syncTotalBytes: 1000,
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新 v0.1.20… 42%');

    emit({
      bundledVersion: '0.1.19',
      activeVersion: '0.1.19',
      isOtaActive: false,
      pendingVersion: null,
      nativeBridgeVersion: 2,
      isSyncing: true,
      syncPhase: 'installing',
      syncTargetVersion: '0.1.20',
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新 v0.1.20…');

    emit({
      bundledVersion: '0.1.19',
      activeVersion: '0.1.19',
      isOtaActive: false,
      pendingVersion: '0.1.20',
      nativeBridgeVersion: 2,
      isSyncing: false,
      syncPhase: 'idle',
    });
    expect(screen.queryByTestId('ota-updating-note')).toBeNull();
    expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.1.20 已就绪，下次启动生效');
    expect(screen.queryByTestId('check-update-btn')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    unmount();
    await waitFor(() => {
      expect(capMock.removeListener).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps manual check-update button on Android', async () => {
    capMock.platform = 'android';
    capMock.getStatus.mockResolvedValue({
      bundledVersion: '0.1.10',
      activeVersion: '0.1.19',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 2,
    });

    const { unmount } = render(<SettingsSheet />);
    await waitFor(() => {
      expect(screen.getByTestId('check-update-btn')).toBeTruthy();
    });
    expect(screen.getByTestId('reset-ota-btn')).toBeTruthy();
    unmount();
  });

  it('invokes native Camera.scanQRCode strictly on iOS and never on Android or Web', async () => {
    capMock.platform = 'android';
    expect(await tryNativeQrScan('zh-CN')).toEqual({ status: 'unavailable' });
    expect(capMock.nativePromise).not.toHaveBeenCalled();

    capMock.platform = 'web';
    expect(await tryNativeQrScan('zh-CN')).toEqual({ status: 'unavailable' });
    expect(capMock.nativePromise).not.toHaveBeenCalled();

    capMock.platform = 'ios';
    capMock.nativePromise.mockResolvedValueOnce({ value: 'sfpair://pair?url=https%3A%2F%2Frelay.example.com&code=123456' });
    expect(await tryNativeQrScan('ja')).toEqual({
      status: 'scanned',
      value: 'sfpair://pair?url=https%3A%2F%2Frelay.example.com&code=123456',
    });
    expect(capMock.nativePromise).toHaveBeenCalledWith('Camera', 'scanQRCode', { lang: 'ja' });

    capMock.nativePromise.mockRejectedValueOnce(new Error('User cancelled photos app'));
    expect(await tryNativeQrScan()).toEqual({ status: 'cancelled' });

    capMock.nativePromise.mockRejectedValueOnce(new Error('UNIMPLEMENTED'));
    expect(await tryNativeQrScan()).toEqual({ status: 'unavailable' });

    const notFoundErr = Object.assign(new Error('No QR code'), { code: 'QR_NOT_FOUND' });
    capMock.nativePromise.mockRejectedValueOnce(notFoundErr);
    expect(await tryNativeQrScan()).toEqual({ status: 'error', code: 'QR_NOT_FOUND', message: 'No QR code' });

    const deniedErr = Object.assign(new Error('User denied access to camera'), { code: 'OS-PLUG-CAMR-0003' });
    capMock.nativePromise.mockRejectedValueOnce(deniedErr);
    expect(await tryNativeQrScan()).toEqual({
      status: 'error',
      code: 'OS-PLUG-CAMR-0003',
      message: 'User denied access to camera',
    });
  });

  it('shows checking rather than updating before native phase arrives, and keeps QrScannerModal closed on QR_NOT_FOUND', async () => {
    expect(
      getOtaSyncDisplay({
        bundledVersion: '0.1.19',
        activeVersion: '0.1.19',
        isOtaActive: false,
        pendingVersion: null,
        nativeBridgeVersion: 2,
        isSyncing: true,
      }),
    ).toEqual({ kind: 'checking' });

    const seenPhases: Array<string | undefined> = [];
    const unsub = subscribeOtaStatus((s) => seenPhases.push(s.syncPhase));
    let resolveSync!: (val: unknown) => void;
    capMock.sync.mockImplementationOnce(() => new Promise((r) => { resolveSync = r; }));
    const syncPromise = syncOtaInBackground({ force: true });
    expect(seenPhases).toContain('checking');
    resolveSync({ status: 'up_to_date', bundledVersion: '0.1.19', activeVersion: '0.1.19', nativeBridgeVersion: 2 });
    await syncPromise;
    expect(seenPhases.at(-1)).toBe('idle');
    unsub();

    useUiStore.setState({ qrModalOpen: false, locale: 'en' });
    capMock.platform = 'ios';
    capMock.nativePromise.mockRejectedValueOnce(Object.assign(new Error('none'), { code: 'QR_NOT_FOUND' }));
    const { unmount } = render(<PairingScreen />);
    fireEvent.click(screen.getByTestId('pair-scan-qr-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('pair-error').textContent).toContain('No valid QR code found');
    });
    expect(useUiStore.getState().qrModalOpen).toBe(false);
    unmount();
  });
});
