import { useEffect, useRef, useState } from 'react';
import { ensureCameraPermission, pickImages } from '../native/camera';
import { isLocalDevContext, parsePairingUri, type ParsedPairingLink } from '../native/deeplinks';
import { decodeQrFromBlob, decodeQrFromSource } from '../native/qr';
import { useT } from '../store/uiStore';
import { Icon } from './Icons';
import { ModalPortal } from './ModalPortal';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScanned: (link: ParsedPairingLink) => void;
}

type CameraStatus = 'starting' | 'ready' | 'denied' | 'unavailable';

function isPermissionDeniedError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'name' in err) {
    const name = String((err as { name?: unknown }).name ?? '');
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /permission|denied|not allowed|not authorized/i.test(msg);
}

async function openCameraStream(): Promise<MediaStream> {
  const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (!mediaDevices?.getUserMedia) {
    throw new Error('getUserMedia unavailable');
  }
  try {
    return await mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
  } catch (err) {
    if (isPermissionDeniedError(err)) throw err;
    // Fallback for OEM Android cameras that reject preferred facingMode/resolution constraints.
    return await mediaDevices.getUserMedia({ video: true, audio: false });
  }
}

export function QrScannerModal({ open, onClose, onScanned }: QrScannerModalProps) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onScannedRef = useRef(onScanned);
  const tRef = useRef(t);
  onScannedRef.current = onScanned;
  tRef.current = t;

  const [camState, setCamState] = useState<CameraStatus>('starting');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [picking, setPicking] = useState<'camera' | 'gallery' | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let stream: MediaStream | null = null;
    let timerId: ReturnType<typeof setInterval> | null = null;
    let scanningFrame = false;

    const start = async () => {
      setCamState('starting');
      setErrorMsg('');

      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        if (!cancelled) {
          setCamState('unavailable');
          setErrorMsg(tRef.current('qrCameraUnavailable'));
        }
        return;
      }

      // Best-effort native camera permission pre-request; always proceed to getUserMedia so
      // Android WebView's BridgeWebChromeClient.onPermissionRequest can also prompt natively.
      await ensureCameraPermission().catch(() => false);
      if (cancelled) return;

      try {
        stream = await openCameraStream();
        if (cancelled) {
          stream.getTracks().forEach((tr) => tr.stop());
          return;
        }
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        if (cancelled) return;
        setCamState('ready');

        const decodeOpts = { allowLocalHttp: isLocalDevContext() };
        timerId = setInterval(() => {
          const v = videoRef.current;
          const c = canvasRef.current;
          if (cancelled || scanningFrame || !v || !c || v.readyState < 2 || v.videoWidth <= 0) return;
          scanningFrame = true;
          void decodeQrFromSource(v, c)
            .then((raw) => {
              if (!raw || cancelled) return;
              const parsed = parsePairingUri(raw, decodeOpts);
              if (parsed) {
                cancelled = true;
                onScannedRef.current(parsed);
              } else {
                setErrorMsg(tRef.current('qrInvalidPayload'));
              }
            })
            .catch(() => undefined)
            .finally(() => {
              scanningFrame = false;
            });
        }, 150);
      } catch (err) {
        if (cancelled) return;
        if (isPermissionDeniedError(err)) {
          setCamState('denied');
          setErrorMsg(tRef.current('qrCameraDenied'));
        } else {
          setCamState('unavailable');
          setErrorMsg(tRef.current('qrCameraUnavailable'));
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      if (timerId) clearInterval(timerId);
      if (stream) {
        stream.getTracks().forEach((tr) => tr.stop());
      }
      const video = videoRef.current;
      if (video) {
        video.srcObject = null;
      }
    };
  }, [open, retryNonce]);

  if (!open) return null;

  const handleImagePick = async (source: 'camera' | 'gallery') => {
    if (picking) return;
    setErrorMsg('');
    setPicking(source);
    try {
      const files = await pickImages(1, { source });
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
      onScannedRef.current(parsed);
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        setErrorMsg(t('qrCameraDenied'));
      } else {
        setErrorMsg(t('qrNotFound'));
      }
    } finally {
      setPicking(null);
    }
  };

  return (
    <ModalPortal>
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
          {/* Always keep video mounted and visible so Android WebView renders & plays MediaStream reliably */}
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              display: 'block',
            }}
          />
          {camState !== 'ready' && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                padding: 20,
                textAlign: 'center',
                color: '#EFE9DF',
                background: 'rgba(30, 26, 24, 0.72)',
              }}
            >
              <Icon name="camera" size={32} color="#EFE9DF" />
              <div style={{ fontSize: 12.5 }}>
                {camState === 'starting' ? t('qrStartingCamera') : t('qrHint')}
              </div>
              {(camState === 'denied' || camState === 'unavailable') && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ height: 34, padding: '0 14px', fontSize: 12.5 }}
                  onClick={() => setRetryNonce((n) => n + 1)}
                  data-testid="qr-retry-camera-btn"
                >
                  <Icon name="refresh" size={14} color="var(--persimmon)" />
                  <span>{t('qrRetryCamera')}</span>
                </button>
              )}
            </div>
          )}
          {camState === 'ready' && (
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
          )}
          <canvas ref={canvasRef} style={{ display: 'none' }} />
        </div>

        {errorMsg && (
          <div className="warn-pill" style={{ marginTop: 10, width: '100%', justifyContent: 'center', padding: '7px 10px' }}>
            <Icon name="alert" size={13} />
            <span>{errorMsg}</span>
          </div>
        )}

        <div style={{ marginTop: 14, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ width: '100%' }}
            disabled={picking !== null}
            onClick={() => void handleImagePick('camera')}
            data-testid="qr-take-photo-btn"
          >
            <Icon name="camera" size={16} color="var(--persimmon)" />
            <span>{picking === 'camera' ? t('qrDecoding') : t('qrTakePhoto')}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ width: '100%' }}
            disabled={picking !== null}
            onClick={() => void handleImagePick('gallery')}
            data-testid="qr-pick-gallery-btn"
          >
            <Icon name="image" size={16} color="var(--persimmon)" />
            <span>{picking === 'gallery' ? t('qrDecoding') : t('qrPickGallery')}</span>
          </button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
