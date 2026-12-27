import { zhCN, type I18nDict, type I18nKey } from './locales/zh-CN';
import { en } from './locales/en';
import { ja } from './locales/ja';

export type Locale = 'zh-CN' | 'en' | 'ja';

export const SUPPORTED_LOCALES: readonly Locale[] = ['zh-CN', 'en', 'ja'] as const;

export const LOCALE_LABELS: Record<Locale, string> = {
  'zh-CN': '中文',
  en: 'English',
  ja: '日本語',
};

export const DICTS: Record<Locale, I18nDict> = {
  'zh-CN': zhCN,
  en,
  ja,
};

export function normalizeLocale(raw: string | null | undefined): Locale {
  if (!raw) return 'zh-CN';
  const low = raw.toLowerCase();
  if (low.startsWith('ja')) return 'ja';
  if (low.startsWith('en')) return 'en';
  return 'zh-CN';
}

export function detectInitialLocale(): Locale {
  if (typeof navigator !== 'undefined' && navigator.language) {
    return normalizeLocale(navigator.language);
  }
  return 'zh-CN';
}

export function translate(
  locale: Locale,
  key: I18nKey,
  vars?: Record<string, string | number>,
): string {
  const dict = DICTS[locale] ?? zhCN;
  let template = dict[key] ?? zhCN[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      template = template.replaceAll(`{${k}}`, String(v));
    }
  }
  return template;
}

export type { I18nKey, I18nDict };
