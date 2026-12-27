import { useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { Icon } from './Icons';

interface SwipeDismissBannerProps {
  canDismiss: boolean;
  onDismiss: () => void;
  dismissLabel: string;
  swipeHint?: string;
  className?: string;
  style?: CSSProperties;
  testId?: string;
  dismissBtnTestId?: string;
  children: ReactNode;
}

const DISMISS_THRESHOLD_PX = 72;

/**
 * Status notification wrapper that stays pinned while work is running and allows
 * horizontal swipe-to-dismiss (or 1-tap close) once the task finishes.
 */
export function SwipeDismissBanner({
  canDismiss,
  onDismiss,
  dismissLabel,
  swipeHint,
  className = 's3-banner',
  style,
  testId,
  dismissBtnTestId,
  children,
}: SwipeDismissBannerProps) {
  const [offsetX, setOffsetX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const startRef = useRef<{ id: number; x: number; y: number; lockedAxis: 'x' | 'y' | null } | null>(null);

  const handlePointerDown = (e: PointerEvent<HTMLElement>) => {
    if (!canDismiss) return;
    if ((e.target as HTMLElement)?.closest('button, a, input')) return;
    startRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, lockedAxis: null };
  };

  const handlePointerMove = (e: PointerEvent<HTMLElement>) => {
    const st = startRef.current;
    if (!st || st.id !== e.pointerId || !canDismiss) return;
    const dx = e.clientX - st.x;
    const dy = e.clientY - st.y;
    if (st.lockedAxis === null) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      st.lockedAxis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
      if (st.lockedAxis === 'x') {
        setDragging(true);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore pointer capture error on synthetic events.
        }
      }
    }
    if (st.lockedAxis === 'x') {
      setOffsetX(dx);
    }
  };

  const finishDrag = (e: PointerEvent<HTMLElement>) => {
    const st = startRef.current;
    if (!st || st.id !== e.pointerId) return;
    const dx = st.lockedAxis === 'x' ? e.clientX - st.x : 0;
    startRef.current = null;
    setDragging(false);
    if (canDismiss && Math.abs(dx) >= DISMISS_THRESHOLD_PX) {
      setOffsetX(dx > 0 ? 320 : -320);
      onDismiss();
    } else {
      setOffsetX(0);
    }
  };

  const opacity = canDismiss && offsetX !== 0
    ? Math.max(0.2, 1 - Math.abs(offsetX) / 220)
    : 1;

  return (
    <section
      className={className}
      data-testid={testId}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      style={{
        ...style,
        touchAction: canDismiss ? 'pan-y' : undefined,
        transform: offsetX !== 0 ? `translateX(${offsetX}px)` : undefined,
        opacity,
        transition: dragging ? 'none' : 'transform 0.2s ease, opacity 0.2s ease',
        position: 'relative',
      }}
    >
      {children}
      {canDismiss && (
        <div
          className="sec-row"
          style={{
            marginTop: 8,
            paddingTop: 6,
            borderTop: '1px dashed rgba(240, 90, 55, 0.2)',
            fontSize: 10.5,
            color: 'var(--taupe)',
          }}
        >
          <span>{swipeHint || dismissLabel}</span>
          <button
            type="button"
            className="soft-pill white"
            style={{ padding: '2px 8px', fontSize: 10 }}
            aria-label={dismissLabel}
            data-testid={dismissBtnTestId || 'dismiss-status-banner-btn'}
            onClick={onDismiss}
          >
            <Icon name="close" size={10} />
            <span>{dismissLabel}</span>
          </button>
        </div>
      )}
    </section>
  );
}
