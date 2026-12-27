import { create } from 'zustand';
import { getPlatform } from '../native/platform';
import { secureStore, SECURE_KEYS } from '../native/secureStore';
import { appPrefs, PREF_KEYS } from '../native/preferences';
import { getOtaStatus, type OtaStatus } from '../native/ota';
import { clearBlobCache } from '../net/blobCache';
import { httpRedeemPair } from '../net/api';
import type { ConnectionState } from '../net/wsClient';
import { getRuntime } from './runtime';

interface AuthState {
  booting: boolean;
  paired: boolean;
  relayOrigin: string;
  deviceId: string;
  deviceToken: string;
  tokenExp: number;
  connectionState: ConnectionState;
  runnerAlive: boolean;
  revokedNotice: boolean;
  agentEmail: string;
  emailRelayEnabled: boolean;
  bridgeMode: 'passive' | 'mock';
  otaStatus: OtaStatus | null;

  boot: () => Promise<void>;
  redeemPairing: (relayOrigin: string, code: string) => Promise<void>;
  unpair: () => Promise<void>;
  setConnectionState: (state: ConnectionState) => void;
  setRunnerAlive: (alive: boolean) => void;
  applyBridgeConfig: (cfg: {
    agent_email: string | null;
    email_relay_enabled: boolean;
    mode: 'passive' | 'mock';
    runner_alive: boolean;
  }) => Promise<void>;
  saveAgentEmail: (email: string) => Promise<void>;
  handleTokenRefreshed: (token: string, expiresAt: number) => Promise<void>;
  handleTokenRevoked: () => Promise<void>;
  refreshOtaStatus: () => Promise<void>;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  booting: true,
  paired: false,
  relayOrigin: '',
  deviceId: '',
  deviceToken: '',
  tokenExp: 0,
  connectionState: 'disconnected',
  runnerAlive: true,
  revokedNotice: false,
  agentEmail: '',
  emailRelayEnabled: false,
  bridgeMode: 'passive',
  otaStatus: null,

  async boot() {
    const [token, deviceId, expRaw, relayOrigin, savedEmail, otaStatus] = await Promise.all([
      secureStore.get(SECURE_KEYS.DEVICE_TOKEN),
      secureStore.get(SECURE_KEYS.DEVICE_ID),
      secureStore.get(SECURE_KEYS.TOKEN_EXP),
      appPrefs.get(PREF_KEYS.RELAY_URL),
      appPrefs.get(PREF_KEYS.AGENT_EMAIL),
      getOtaStatus(),
    ]);

    const tokenExp = expRaw ? Number(expRaw) : 0;
    const paired = Boolean(token && relayOrigin);

    set({
      booting: false,
      paired,
      relayOrigin: relayOrigin ?? '',
      deviceId: deviceId ?? '',
      deviceToken: token ?? '',
      tokenExp: Number.isFinite(tokenExp) ? tokenExp : 0,
      agentEmail: savedEmail ?? '',
      otaStatus,
      revokedNotice: false,
    });

    if (paired && relayOrigin && token) {
      getRuntime().ws.connect(relayOrigin, token, Number.isFinite(tokenExp) ? tokenExp : 0);
    }
  },

  async redeemPairing(relayOrigin, code) {
    const cleanOrigin = relayOrigin.replace(/\/+$/, '');
    const platform = getPlatform();
    const res = await httpRedeemPair(cleanOrigin, code, {
      platform,
      name: `Sticker Foundry (${platform})`,
    });

    await Promise.all([
      secureStore.set(SECURE_KEYS.DEVICE_TOKEN, res.device_token),
      secureStore.set(SECURE_KEYS.DEVICE_ID, res.device_id),
      secureStore.set(SECURE_KEYS.TOKEN_EXP, String(res.expires_at)),
      appPrefs.set(PREF_KEYS.RELAY_URL, cleanOrigin),
    ]);

    set({
      paired: true,
      relayOrigin: cleanOrigin,
      deviceId: res.device_id,
      deviceToken: res.device_token,
      tokenExp: res.expires_at,
      revokedNotice: false,
      connectionState: 'connecting',
    });

    getRuntime().ws.connect(cleanOrigin, res.device_token, res.expires_at);
  },

  async unpair() {
    getRuntime().ws.disconnect();
    clearBlobCache();
    await Promise.all([
      secureStore.remove(SECURE_KEYS.DEVICE_TOKEN),
      secureStore.remove(SECURE_KEYS.DEVICE_ID),
      secureStore.remove(SECURE_KEYS.TOKEN_EXP),
      appPrefs.remove(PREF_KEYS.ACTIVE_PROJECT_ID),
    ]);
    set({
      paired: false,
      deviceId: '',
      deviceToken: '',
      tokenExp: 0,
      connectionState: 'disconnected',
      revokedNotice: false,
    });
  },

  setConnectionState(connectionState) {
    set({ connectionState });
  },

  setRunnerAlive(runnerAlive) {
    set({ runnerAlive });
  },

  async applyBridgeConfig(cfg) {
    const existingEmail = get().agentEmail.trim();
    const nextEmail = existingEmail || (cfg.agent_email ?? '');
    if (!existingEmail && cfg.agent_email) {
      await appPrefs.set(PREF_KEYS.AGENT_EMAIL, cfg.agent_email);
    }
    set({
      agentEmail: nextEmail,
      emailRelayEnabled: Boolean(cfg.email_relay_enabled),
      bridgeMode: cfg.mode,
      runnerAlive: Boolean(cfg.runner_alive),
    });
  },

  async saveAgentEmail(email) {
    const trimmed = email.trim();
    if (trimmed) {
      await appPrefs.set(PREF_KEYS.AGENT_EMAIL, trimmed);
    } else {
      await appPrefs.remove(PREF_KEYS.AGENT_EMAIL);
    }
    set({ agentEmail: trimmed });
  },

  async handleTokenRefreshed(token, expiresAt) {
    await Promise.all([
      secureStore.set(SECURE_KEYS.DEVICE_TOKEN, token),
      secureStore.set(SECURE_KEYS.TOKEN_EXP, String(expiresAt)),
    ]);
    set({ deviceToken: token, tokenExp: expiresAt });
  },

  async handleTokenRevoked() {
    getRuntime().ws.disconnect();
    clearBlobCache();
    await Promise.all([
      secureStore.remove(SECURE_KEYS.DEVICE_TOKEN),
      secureStore.remove(SECURE_KEYS.DEVICE_ID),
      secureStore.remove(SECURE_KEYS.TOKEN_EXP),
    ]);
    set({
      paired: false,
      deviceId: '',
      deviceToken: '',
      tokenExp: 0,
      connectionState: 'revoked',
      revokedNotice: true,
    });
  },

  async refreshOtaStatus() {
    const otaStatus = await getOtaStatus();
    set({ otaStatus });
  },
}));
