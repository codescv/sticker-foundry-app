import { useUiStore } from '../store/uiStore';
import { Icon } from './Icons';
import { ModalPortal } from './ModalPortal';

export function ToastStack() {
  const toasts = useUiStore((s) => s.toasts);
  const dismissToast = useUiStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <ModalPortal>
      <div className="toast-stack" role="status" aria-live="polite" data-testid="toast-stack">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast-item ${toast.tone}`}>
          <span style={{ flex: 1 }}>{toast.text}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              style={{
                padding: '4px 10px',
                borderRadius: 999,
                background: 'rgba(255, 255, 255, 0.2)',
                color: '#FFFFFF',
                fontWeight: 700,
                fontSize: 11.5,
              }}
              onClick={() => {
                toast.onAction?.();
                dismissToast(toast.id);
              }}
            >
              {toast.actionLabel}
            </button>
          )}
          <button
            type="button"
            aria-label="Close notification"
            style={{ color: 'rgba(255, 255, 255, 0.78)', display: 'flex' }}
            onClick={() => dismissToast(toast.id)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      ))}
    </div>
    </ModalPortal>
  );
}
