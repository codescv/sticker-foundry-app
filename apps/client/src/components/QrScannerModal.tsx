import { useEffect, useRef, useState } from 'react';
import { ensureCameraPermission, pickImages } from '../native/camera';
import { isLocalDevContext, parsePairingUri, type ParsedPairingLink } from '../native/deeplinks';
import { decodeQrFromBlob, decodeQrFromSource } from '../native/qr';
import { useT } from '../store/uiStore';
import { Icon } from './Icons';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScanned: (link: ParsedPairingLink) => void;
}

export function QrScannerModal({ open, onClose, onScanned }: QrScannerModalProps) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [cameraActive, setCameraActive] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let stream: MediaStream | null = null;
    let timerId: ReturnType<typeof setInterval> | null = null;

    const start = async () => {
      setErrorMsg('');
      const granted = await ensureCameraPermission();
      if (cancelled) return;
      if (!granted) {
        setErrorMsg(t('qrCameraDenied'));
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setErrorMsg(t('qrCameraUnavailable'));
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((tr) => tr.stop());
          return;
        }
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play();
          setCameraActive(true);
        }
        const decodeOpts = { allowLocalHttp: isLocalDevContext() };
        timerId = setInterval(() => {
          const v = videoRef.current;
          const c = canvasRef.current;
          if (!v || !c || v.readyState < 2) return;
          void decodeQrFromSource(v, c)
            .then((raw) => {
              if (!raw || cancelled) return;
              const parsed = parsePairingUri(raw, decodeOpts);
              if (parsed) {
                cancelled = true;
                onScanned(parsed);
              } else {
                setErrorMsg(t('qrInvalidPayload'));
              }
            })
            .catch(() => undefined);
        }, 320);
      } catch {
        if (!cancelled) {
          setErrorMsg(t('qrCameraUnavailable'));
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      setCameraActive(false);
      if (timerId) clearInterval(timerId);
      if (stream) {
        stream.getTracks().forEach((tr) => tr.stop());
      }
    };
  }, [open, onScanned, t]);

  if (!open) return null;

  const handleGalleryPick = async () => {
    setErrorMsg('');
    try {
      const files = await pickImages(1, { source: 'gallery' });
      const file = files[0];
      if (!file) return;
      const raw = await decodeQrFromBlob(file);
      if (!raw) {
        setErrorMsg(t('qrNotFound'));
        return;
      }
      const parsed = parsePairingUri(raw, { allowLocalHttp: isLocalDevContext() });
      if (!parsed) {
        setErrorMsg(t('qrInvalidPayload'));
        return;
      }
      onScanned(parsed);
    } catch {
      setErrorMsg(t('qrNotFound'));
    }
  };

  return (
    <div
      className="modal-backdrop center"
      role="dialog"
      aria-modal="true"
      aria-label={t('qrTitle')}
      onClick={onClose}
    >
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()} data-testid="qr-scanner-modal">
        <div className="sec-row" style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 16 }}>
            <Icon name="qr" size={18} color="var(--persimmon)" />
            <span>{t('qrTitle')}</span>
          </div>
          <button type="button" className="icon-btn sm" onClick={onClose} aria-label={t('close')}>
            <Icon name="close" size={16} />
          </button>
        </div>

        <div
          className="dot-mat"
          style={{
            position: 'relative',
            width: '100%',
            aspectRatio: '1 / 1',
            borderRadius: 20,
            overflow: 'hidden',
            border: '1.5px solid var(--border-strong)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#1E1A18',
          }}
        >
          <video
            ref={videoRef}
            playsInline
            muted
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              display: cameraActive ? 'block' : 'none',
            }}
          />
          {!cameraActive && (
            <div style={{ color: '#EFE9DF', textAlign: 'center', padding: 20 }}>
              <Icon name="camera" size={32} color="#EFE9DF" />
              <div style={{ marginTop: 10, fontSize: 12.5 }}>{t('qrHint')}</div>
            </div>
          )}
          <div
            style={{
              position: 'absolute',
              inset: '18%',
              border: '2px solid var(--persimmon)',
              borderRadius: 18,
              pointerEvents: 'none',
              boxShadow: '0 0 0 999px rgba(0, 0, 0, 0.25)',
            }}
          />
          <canvas ref={canvasRef} style={{ display: 'none' }} />
        </div>

        {errorMsg && (
          <div className="warn-pill" style={{ marginTop: 10, width: '100%', justifyContent: 'center', padding: '7px 10px' }}>
            <Icon name="alert" size={13} />
            <span>{errorMsg}</span>
          </div>
        )}

        <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ width: '100%' }}
            onClick={() => void handleGalleryPick()}
            data-testid="qr-pick-gallery-btn"
          >
            <Icon name="image" size={16} color="var(--persimmon)" />
            <span>{t('qrPickGallery')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
