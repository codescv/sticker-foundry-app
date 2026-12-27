import { describe, expect, it, vi } from 'vitest';
import { buildMailtoUrl, isValidEmail, launchOfflineFeedbackEmail, scrubSubject } from '../src/native/feedback';
import { sanitizeZipFileName } from '../src/native/fileExport';
import { appPrefs, PREF_KEYS } from '../src/native/preferences';
import { SECURE_KEYS, secureStore } from '../src/native/secureStore';
import { extractMediaCacheKey } from '../src/net/blobCache';
import { RelayWsClient, WS_CLOSE } from '../src/net/wsClient';

describe('Web secureStore, preferences, native wrappers, and WS 4453 resilience', () => {
  it('stores tokens strictly in memory on Web (zero localStorage or sessionStorage writes)', async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();

    await secureStore.set(SECURE_KEYS.DEVICE_TOKEN, 'sfdt1.example.token');
    await appPrefs.set(PREF_KEYS.RELAY_URL, 'https://relay.example.com');

    expect(await secureStore.get(SECURE_KEYS.DEVICE_TOKEN)).toBe('sfdt1.example.token');
    expect(await appPrefs.get(PREF_KEYS.RELAY_URL)).toBe('https://relay.example.com');
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    await expect(secureStore.set('bad key!', 'v')).rejects.toThrow(TypeError);
    await expect(secureStore.set('ok.key', 'x'.repeat(65 * 1024))).rejects.toThrow(TypeError);
  });

  it('sanitizes exported ZIP filenames against traversal and special chars', () => {
    expect(sanitizeZipFileName('../../evil/pack.zip')).toBe('____evil_pack.zip');
    expect(sanitizeZipFileName('dango_vol1')).toBe('dango_vol1.zip');
  });

  it('validates offline feedback emails and builds CR/LF-safe mailto fallback', async () => {
    expect(isValidEmail('agent@example.com')).toBe(true);
    expect(isValidEmail('-flag@example.com')).toBe(false);
    expect(isValidEmail('not-an-email')).toBe(false);
    expect(scrubSubject('Hello\r\nBcc: evil@example.com')).toBe('Hello Bcc: evil@example.com');

    const url = buildMailtoUrl('agent@example.com', 'Subject\r\nInject', 'Body text');
    expect(url.startsWith('mailto:agent%40example.com?')).toBe(true);
    expect(url).not.toContain('%0D');
    expect(url).not.toContain('%0A');

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const res = await launchOfflineFeedbackEmail({
        email: 'agent@example.com',
        subject: 'Test',
        body: 'Hello',
      });
      expect(res.ok).toBe(true);
      expect(res.mode).toBe('mailto');
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
    }
  });

  it('extracts stable SHA-256 cache keys across rotating signed URLs', () => {
    const sha = 'a'.repeat(64);
    const u1 = `https://storage.example.com/bucket/media/cas/proj1/${sha}.gif?X-Goog-Signature=111`;
    const u2 = `https://storage.example.com/bucket/media/cas/proj1/${sha}.gif?X-Goog-Signature=222`;
    expect(extractMediaCacheKey(u1)).toBe(extractMediaCacheKey(u2));
  });

  it('treats WS close 4453 as engine_offline and NEVER calls onTokenRevoked', () => {
    const onStateChange = vi.fn();
    const onTokenRevoked = vi.fn();
    const instances: FakeSocket[] = [];

    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
      sent: string[] = [];
      constructor(public url: string) {
        instances.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }

    const origWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
    try {
      const client = new RelayWsClient({
        onStateChange,
        onRunnerAlive: vi.fn(),
        onSseEvent: vi.fn(),
        onResyncRequired: vi.fn(),
        onTokenRefreshed: vi.fn(),
        onTokenRevoked,
      });

      client.connect('https://relay.example.com', 'sfdt1.abc.def', 0);
      expect(instances).toHaveLength(1);
      // Verify token is NOT passed in WebSocket URL query string!
      expect(instances[0].url).toBe('wss://relay.example.com/ws');
      expect(instances[0].url).not.toContain('sfdt1');

      instances[0].readyState = 1;
      instances[0].onopen?.();
      expect(instances[0].sent).toHaveLength(1);
      expect(JSON.parse(instances[0].sent[0]).type).toBe('auth.hello');

      // Simulate 4453 engine offline / revocations unsynced
      instances[0].onclose?.({ code: WS_CLOSE.ENGINE_OFFLINE });
      expect(onStateChange).toHaveBeenCalledWith('engine_offline');
      expect(onTokenRevoked).not.toHaveBeenCalled();

      // Simulate slow-network 4401 auth timeout -> MUST reconnect, NEVER wipe paired token
      client.connect('https://relay.example.com', 'sfdt1.abc.def', 0);
      instances[1].onclose?.({ code: WS_CLOSE.UNAUTHORIZED, reason: 'auth timeout' });
      expect(onStateChange).toHaveBeenCalledWith('engine_offline');
      expect(onTokenRevoked).not.toHaveBeenCalled();

      // Simulate explicit 4410 revoked -> wipes token
      client.connect('https://relay.example.com', 'sfdt1.abc.def', 0);
      instances[2].onclose?.({ code: WS_CLOSE.REVOKED, reason: 'revoked' });
      expect(onTokenRevoked).toHaveBeenCalledWith('revoked');

      client.disconnect();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });
});
