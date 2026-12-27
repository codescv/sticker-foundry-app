import { Preferences } from '@capacitor/preferences';
import { isNative } from './platform';

/**
 * Non-secret UI preferences.
 * On Android, delegates to `@capacitor/preferences` (SharedPreferences).
 * On Web (dev/E2E), uses an in-memory Map so zero data is ever written to Web Storage.
 */
const webPrefs = new Map<string, string>();

export const PREF_KEYS = {
  RELAY_URL: 'sf.relay_url',
  APP_FEEDBACK_EMAIL: 'sf.app_feedback_email',
  UI_LANG: 'sf_ui_lang',
  ACTIVE_PROJECT_ID: 'sf.active_project_id',
  DISMISSED_NOTICES: 'sf.dismissed_notices',
} as const;

export const appPrefs = {
  async get(key: string): Promise<string | null> {
    if (!isNative()) {
      return webPrefs.get(key) ?? null;
    }
    const { value } = await Preferences.get({ key });
    return value ?? null;
  },
  async set(key: string, value: string): Promise<void> {
    if (!isNative()) {
      webPrefs.set(key, value);
      return;
    }
    await Preferences.set({ key, value });
  },
  async remove(key: string): Promise<void> {
    if (!isNative()) {
      webPrefs.delete(key);
      return;
    }
    await Preferences.remove({ key });
  },
};

export function clearWebPrefs(): void {
  webPrefs.clear();
}
