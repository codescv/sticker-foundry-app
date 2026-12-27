import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QrScannerModal } from '../src/components/QrScannerModal';
import * as cameraMod from '../src/native/camera';

describe('QrScannerModal camera lifecycle & Android WebView regressions', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('keeps <video> visible with autoPlay/playsInline/muted, proceeds to getUserMedia even if pre-check returns false, falls back on constraint error, and does not tear down on parent re-render', async () => {
    const stopSpy = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: stopSpy }],
    } as unknown as MediaStream;

    vi.spyOn(cameraMod, 'ensureCameraPermission').mockResolvedValue(false);

    const getUserMediaMock = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Overconstrained'), { name: 'OverconstrainedError' }))
      .mockResolvedValueOnce(fakeStream);

    const origMediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaMock },
    });

    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);

    try {
      const { rerender } = render(
        <QrScannerModal open={true} onClose={() => undefined} onScanned={() => undefined} />,
      );

      const modal = screen.getByTestId('qr-scanner-modal');
      const video = modal.querySelector('video') as HTMLVideoElement;
      expect(video).not.toBeNull();
      expect(video.style.display).toBe('block');
      expect(video.autoplay).toBe(true);
      expect(video.muted).toBe(true);
      expect(video.playsInline).toBe(true);

      await waitFor(() => {
        expect(getUserMediaMock).toHaveBeenCalledTimes(2);
      });
      expect(getUserMediaMock).toHaveBeenNthCalledWith(2, { video: true, audio: false });
      expect(playSpy).toHaveBeenCalledTimes(1);

      // Re-render with a fresh inline onScanned callback — MUST NOT stop or restart camera!
      rerender(<QrScannerModal open={true} onClose={() => undefined} onScanned={() => undefined} />);
      expect(stopSpy).not.toHaveBeenCalled();
      expect(getUserMediaMock).toHaveBeenCalledTimes(2);

      // Native camera fallback button and gallery button are both rendered
      expect(screen.getByTestId('qr-take-photo-btn')).toBeTruthy();
      expect(screen.getByTestId('qr-pick-gallery-btn')).toBeTruthy();
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: origMediaDevices,
      });
    }
  });
});
