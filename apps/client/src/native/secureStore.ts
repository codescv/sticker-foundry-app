import { registerPlugin } from '@capacitor/core';
import { isNative } from './platform';

/**
 * Credential storage:
 * - Android: `StickerFoundrySecureStore` native plugin (EncryptedSharedPreferences AES256_SIV/GCM + MasterKey).
 * - Web (dev/E2E only): strictly in-memory Map ONLY. ZERO localStorage, sessionStorage, or IndexedDB persistence.
 */
export interface SecureStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

interface StickerFoundrySecureStorePlugin {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
}

const NativeSecureStore = registerPlugin<StickerFoundrySecureStorePlugin>('StickerFoundrySecureStore');

const KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_VALUE_CHARS = 64 * 1024;

function assertKey(key: string): void {
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    throw new TypeError('secureStore: invalid key');
  }
}

function assertValue(value: string): void {
  if (typeof value !== 'string' || value.length > MAX_VALUE_CHARS) {
    throw new TypeError('secureStore: invalid value');
  }
}

const memoryMap = new Map<string, string>();

export const memorySecureStore: SecureStore = {
  async get(key) {
    assertKey(key);
    return memoryMap.get(key) ?? null;
  },
  async set(key, value) {
    assertKey(key);
    assertValue(value);
    memoryMap.set(key, value);
  },
  async remove(key) {
    assertKey(key);
    memoryMap.delete(key);
  },
};

const nativeSecureStore: SecureStore = {
  async get(key) {
    assertKey(key);
    const { value } = await NativeSecureStore.get({ key });
    return typeof value === 'string' ? value : null;
  },
  async set(key, value) {
    assertKey(key);
    assertValue(value);
    await NativeSecureStore.set({ key, value });
  },
  async remove(key) {
    assertKey(key);
    await NativeSecureStore.remove({ key });
  },
};

export const secureStore: SecureStore = {
  get: (key) => (isNative() ? nativeSecureStore : memorySecureStore).get(key),
  set: (key, value) => (isNative() ? nativeSecureStore : memorySecureStore).set(key, value),
  remove: (key) => (isNative() ? nativeSecureStore : memorySecureStore).remove(key),
};

export function clearMemorySecureStore(): void {
  memoryMap.clear();
}

export const SECURE_KEYS = {
  DEVICE_TOKEN: 'sf.device_token',
  DEVICE_ID: 'sf.device_id',
  TOKEN_EXP: 'sf.token_exp',
} as const;
