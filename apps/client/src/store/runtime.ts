import { StudioApiClient } from '../net/api';
import { RelayWsClient, type ConnectionState } from '../net/wsClient';
import { useAuthStore } from './authStore';
import { useStudioStore } from './studioStore';

export interface AppRuntime {
  ws: RelayWsClient;
  api: StudioApiClient;
}

let singleton: AppRuntime | null = null;
let lastConnectedBootstrap = false;

export function getRuntime(): AppRuntime {
  if (singleton) return singleton;

  const ws = new RelayWsClient({
    onStateChange(state: ConnectionState) {
      useAuthStore.getState().setConnectionState(state);
      if (state === 'online') {
        if (!lastConnectedBootstrap) {
          lastConnectedBootstrap = true;
          void useStudioStore.getState().bootstrap();
        } else {
          void useStudioStore.getState().refreshProjectData();
        }
      }
      if (state === 'disconnected' || state === 'revoked') {
        lastConnectedBootstrap = false;
      }
    },
    onRunnerAlive(alive: boolean) {
      useAuthStore.getState().setRunnerAlive(alive);
    },
    onSseEvent(evt) {
      useStudioStore.getState().handleSseEvent(evt);
    },
    onResyncRequired() {
      void useStudioStore.getState().refreshProjectData();
    },
    onTokenRefreshed(token, expiresAt) {
      void useAuthStore.getState().handleTokenRefreshed(token, expiresAt);
    },
    onTokenRevoked() {
      lastConnectedBootstrap = false;
      useStudioStore.getState().reset();
      void useAuthStore.getState().handleTokenRevoked();
    },
  });

  const api = new StudioApiClient(ws);
  singleton = { ws, api };
  return singleton;
}
