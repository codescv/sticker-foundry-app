import type { ParsedPairingLink } from '../native/deeplinks';
import { useT } from '../store/uiStore';
import { Icon } from './Icons';
import { ModalPortal } from './ModalPortal';

interface HostConfirmModalProps {
  link: ParsedPairingLink | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (link: ParsedPairingLink) => void;
}

/**
 * Mandatory explicit host confirmation modal for every scanned QR or `sfpair://` deep link.
 * Highlights `url.host` and requires an explicit user tap before calling `POST /pair`.
 */
export function HostConfirmModal({ link, busy = false, onCancel, onConfirm }: HostConfirmModalProps) {
  const t = useT();
  if (!link) return null;

  return (
    <ModalPortal>
    <div
      className="modal-backdrop center"
      role="dialog"
      aria-modal="true"
      aria-label={t('pairConfirmTitle')}
      onClick={onCancel}
    >
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()} data-testid="host-confirm-modal">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <div
            style={{
              width: 40,
              height: 40,
              borderRadius: 14,
              background: 'var(--persimmon-soft)',
              border: '1px solid var(--persimmon-ring)',
              color: 'var(--persimmon-deep)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name="shield-check" size={20} />
          </div>
          <div style={{ fontSize: 16.5, fontWeight: 700 }}>{t('pairConfirmTitle')}</div>
        </div>

        <p style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.55 }}>{t('pairConfirmBody')}</p>

        <div className="card" style={{ marginTop: 12, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="sec-row">
            <span className="sec-label">{t('pairConfirmHostLabel')}</span>
            <span className="num-font" style={{ fontSize: 14, color: 'var(--persimmon-deep)' }} data-testid="host-confirm-host">
              {link.host}
            </span>
          </div>
          <div className="sec-row" style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
            <span className="sec-label">{t('pairConfirmCodeLabel')}</span>
            <span className="num-font" style={{ fontSize: 15, letterSpacing: '0.14em' }}>
              {link.code}
            </span>
          </div>
        </div>

        <div style={{ marginTop: 16, display: 'flex', gap: 10 }}>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ flex: 1 }}
            disabled={busy}
            onClick={onCancel}
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ flex: 1.3 }}
            disabled={busy}
            onClick={() => onConfirm(link)}
            data-testid="host-confirm-submit"
          >
            <Icon name="check" size={16} />
            <span>{busy ? t('pairPairing') : t('pairConfirmAction')}</span>
          </button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
