import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * Renders overlays directly into document.body so fixed modals and toasts
 * are never trapped inside `.sf-scroll` compositing layers behind `.dock`
 * or `.bottom-bar` on iOS WKWebView.
 */
export function ModalPortal({ children }: { children: ReactNode }) {
  if (typeof document === 'undefined') {
    return <>{children}</>;
  }
  return createPortal(children, document.body);
}
