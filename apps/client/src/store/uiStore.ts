import { create } from 'zustand';
import { detectInitialLocale, normalizeLocale, translate, type I18nKey, type Locale } from '../i18n';
import { appPrefs, PREF_KEYS } from '../native/preferences';
import type { ParsedPairingLink } from '../native/deeplinks';

export type MainTab = 'character' | 'ideas' | 'board' | 'export';

export type SubScreen =
  | { type: 'fine-tune'; slotId: string; candidateId?: string }
  | {
      type: 'agent-email';
      scope: 'slot' | 'master';
      slotId?: string;
      candidateId?: string;
      targetRefId?: string;
    }
  | { type: 'version-pk'; slotId: string; leftId?: string; rightId?: string }
  | { type: 'keyframe-pick'; slotId: string; candidateId: string }
  | { type: 'settings' };

export interface ToastItem {
  id: string;
  text: string;
  tone: 'ink' | 'mint' | 'amber' | 'danger';
  actionLabel?: string;
  onAction?: () => void;
}

interface UiState {
  locale: Locale;
  activeTab: MainTab;
  subStack: SubScreen[];
  qrModalOpen: boolean;
  pendingHostConfirm: ParsedPairingLink | null;
  projectModalOpen: boolean;
  toasts: ToastItem[];

  initLocale: () => Promise<void>;
  setLocale: (locale: Locale) => Promise<void>;
  setTab: (tab: MainTab) => void;
  pushSubScreen: (screen: SubScreen) => void;
  replaceTopSubScreen: (screen: SubScreen) => void;
  popSubScreen: () => boolean;
  clearSubScreens: () => void;
  setQrModalOpen: (open: boolean) => void;
  setPendingHostConfirm: (link: ParsedPairingLink | null) => void;
  setProjectModalOpen: (open: boolean) => void;
  showToast: (
    text: string,
    tone?: ToastItem['tone'],
    options?: { durationMs?: number; actionLabel?: string; onAction?: () => void },
  ) => string;
  dismissToast: (id: string) => void;
}

let toastCounter = 0;

export const useUiStore = create<UiState>((set, get) => ({
  locale: detectInitialLocale(),
  activeTab: 'character',
  subStack: [],
  qrModalOpen: false,
  pendingHostConfirm: null,
  projectModalOpen: false,
  toasts: [],

  async initLocale() {
    const saved = await appPrefs.get(PREF_KEYS.UI_LANG);
    const next = saved ? normalizeLocale(saved) : detectInitialLocale();
    if (typeof document !== 'undefined') {
      document.documentElement.lang = next;
    }
    set({ locale: next });
  },

  async setLocale(locale) {
    await appPrefs.set(PREF_KEYS.UI_LANG, locale);
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
    set({ locale });
  },

  setTab(tab) {
    set({ activeTab: tab, subStack: [] });
  },

  pushSubScreen(screen) {
    set((s) => ({ subStack: [...s.subStack, screen] }));
  },

  replaceTopSubScreen(screen) {
    set((s) => ({
      subStack: s.subStack.length > 0 ? [...s.subStack.slice(0, -1), screen] : [screen],
    }));
  },

  popSubScreen() {
    const s = get();
    if (s.qrModalOpen) {
      set({ qrModalOpen: false });
      return true;
    }
    if (s.pendingHostConfirm) {
      set({ pendingHostConfirm: null });
      return true;
    }
    if (s.projectModalOpen) {
      set({ projectModalOpen: false });
      return true;
    }
    if (s.subStack.length > 0) {
      set({ subStack: s.subStack.slice(0, -1) });
      return true;
    }
    return false;
  },

  clearSubScreens() {
    set({ subStack: [] });
  },

  setQrModalOpen(open) {
    set({ qrModalOpen: open });
  },

  setPendingHostConfirm(link) {
    set({ pendingHostConfirm: link });
  },

  setProjectModalOpen(open) {
    set({ projectModalOpen: open });
  },

  showToast(text, tone = 'ink', options = {}) {
    const id = `t_${++toastCounter}`;
    const duration = options.durationMs ?? 3600;
    set((s) => ({
      toasts: [
        ...s.toasts.slice(-2),
        {
          id,
          text,
          tone,
          actionLabel: options.actionLabel,
          onAction: options.onAction,
        },
      ],
    }));
    if (duration > 0) {
      setTimeout(() => {
        get().dismissToast(id);
      }, duration);
    }
    return id;
  },

  dismissToast(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
}));

export function useT() {
  const locale = useUiStore((s) => s.locale);
  return (key: I18nKey, vars?: Record<string, string | number>) => translate(locale, key, vars);
}
