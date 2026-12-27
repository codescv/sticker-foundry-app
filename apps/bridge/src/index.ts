import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveRelayUrls } from './config';
import { BridgeDaemon, type CreatedPairOffer } from './daemon';
import { createMockStudioAdapter, type MockStudioAdapter } from './studio/mockAdapter';
import { getMockFixtures } from './studio/mockFixtures';

export { BRIDGE_VERSION, BridgeConfigError, deriveRelayUrls, loadBridgeConfig, loadFileConfig, resolveBridgeMode, saveFileConfig, type BridgeConfig, type BridgeFileConfig } from './config';
export { BridgeStateLock, DeviceStore, readProcStartTime, type LockInfo, type PairedDeviceRecord } from './stateLock';
export { ALLOWLIST, matchAllowlistedRoute, validateRpcPath, type AllowlistEntry, type PathValidationResult } from './rpc/allowlist';
export { guardMobilePatchBody, type GuardPatchResult } from './rpc/patchGuard';
export { RpcDispatcher, stripForbiddenKeys, type BridgeRouteContext, type BridgeRouteHandler, type DispatcherOptions } from './rpc/dispatcher';
export { MediaHydrator, type MediaSignerClient } from './media/hydrator';
export { ThreadStore } from './email/threads';
export {
  EmailSender,
  FENCE_BEGIN,
  FENCE_END,
  buildFencedUserFeedbackBlock,
  escapeUntrustedNote,
  isValidEmailAddress,
  sanitizeEmailSubject,
  validateEmailCmdPath,
  type EmailSendResponse,
  type EmailSenderOptions,
} from './email/sender';
export { createBridgeRoutes, reconcilePendingThreads, type BridgeRoutesDeps } from './bridgeRoutes';
export { StudioTailer, type TailerOptions } from './sync/tailer';
export { BridgeDaemon, type BridgeDaemonOptions, type CreatedPairOffer } from './daemon';
export { StudioDirMismatchError, resolveStudioDir, scanLiveStudioProcess, type LiveStudioProcess, type ProcScanOptions } from './studio/procGuard';
export {
  SKEW_EXIT_CODE,
  SchemaMismatchError,
  checkRuntimeSkew,
  computeExpectedSchemaVersion,
  readDbUserVersionReadOnly,
  verifySchemaVersion,
  type RuntimeSkewCheckInput,
  type RuntimeSkewResult,
} from './studio/schemaGuard';
export { createPassiveSchedulerAdapter, createPassiveStudioAdapter, type PassiveAdapterOptions, type PassiveStudioHandle } from './studio/passiveAdapter';
export { createMockStudioAdapter, type MockStudioAdapter } from './studio/mockAdapter';
export { buildValidZip, crc32, generateAtlas480Png, generateStickerPng, getMockFixtures, type MockAssetFixture, type MockFixturesBundle } from './studio/mockFixtures';
export type * from './studio/types';

export interface StartMockBridgeOptions {
  /** Relay HTTP origin (`http://127.0.0.1:4178`) or engine WS URL (`ws://127.0.0.1:4178/engine`). */
  relayUrl: string;
  engineToken: string;
  /** Optional isolated state dir; defaults to an auto-cleaned temp directory. */
  stateDir?: string;
  /** Runtime agent email returned by `/api/bridge/config` (default `agent@example.com`). */
  agentEmail?: string;
  /** Optional executable wrapper script path for `POST /api/bridge/agent-email`. */
  emailCmd?: string;
  /** If true (and `emailCmd` is not supplied), creates a local fake logger wrapper in `stateDir` (zero real mail). */
  createFakeEmailCmd?: boolean;
  /** Initial `runner_alive` flag advertised to relay & clients (default `true`). */
  runnerAlive?: boolean;
  /** Optional hourly paid-call cap (default `0`, unlimited). */
  paidHourlyCap?: number;
  /** Optional pre-seeded replied thread for `slot_01` (default `true`). */
  seedRepliedThread?: boolean;
}

export interface StartedMockBridge {
  daemon: BridgeDaemon;
  adapter: MockStudioAdapter;
  stateDir: string;
  fakeEmailLogPath: string | null;
  createPairOffer(name?: string): Promise<CreatedPairOffer>;
  simulateAgentReply(opts?: {
    projectId?: string;
    scope?: 'slot' | 'master';
    slotId?: string;
    targetRefId?: string;
    label?: string;
  }): Promise<{ candidate_id?: string; seq?: number; ref_id?: string }>;
  close(): Promise<void>;
}

/**
 * Convenience helper for Playwright E2E and integration tests:
 * starts a complete in-memory `MockStudioAdapter` + `BridgeDaemon` connected to a local relay.
 */
export async function startMockBridge(opts: StartMockBridgeOptions): Promise<StartedMockBridge> {
  const ownsStateDir = !opts.stateDir;
  const stateDir = opts.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sf-mock-bridge-'));
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  let emailCmd = opts.emailCmd;
  let fakeEmailLogPath: string | null = null;
  if (!emailCmd && opts.createFakeEmailCmd) {
    fakeEmailLogPath = path.join(stateDir, 'fake-email-invocations.log');
    emailCmd = path.join(stateDir, 'fake-send-mail.sh');
    fs.writeFileSync(
      emailCmd,
      [
        '#!/usr/bin/env sh',
        'set -eu',
        `LOG="${fakeEmailLogPath}"`,
        'printf "ARGS:%s\\n" "$*" >> "$LOG"',
        'for a in "$@"; do',
        '  case "$a" in',
        '    --body-file=*)',
        '      printf "BODY_START\\n" >> "$LOG"',
        '      cat "${a#--body-file=}" >> "$LOG"',
        '      printf "\\nBODY_END\\n" >> "$LOG"',
        '      ;;',
        '    --attachment=*)',
        '      printf "ATTACHMENT:%s\\n" "$(basename "${a#--attachment=}")" >> "$LOG"',
        '      ;;',
        '  esac',
        'done',
      ].join('\n') + '\n',
      { mode: 0o700 },
    );
  }

  const { wsUrl, httpOrigin } = deriveRelayUrls(opts.relayUrl);
  const adapter = createMockStudioAdapter();
  const daemon = new BridgeDaemon({
    relayWsUrl: wsUrl,
    relayHttpOrigin: httpOrigin,
    engineToken: opts.engineToken,
    bridgeStateDir: stateDir,
    studio: adapter,
    agentEmail: opts.agentEmail ?? 'agent@example.com',
    emailCmd,
    runnerAlive: opts.runnerAlive ?? true,
    paidHourlyCap: opts.paidHourlyCap ?? 0,
    useLock: false,
  });

  if (opts.seedRepliedThread !== false) {
    daemon.threads.add({
      id: 'thr_seed_01',
      project_id: adapter.defaultProjectId,
      scope: 'slot',
      slot_id: 'slot_01',
      base_candidate_id: 'cand_01_v1',
      base_seq: 1,
      target_ref_id: null,
      subject: '[Mochi Cat] #1 收到 修改请求',
      summary: 'Make salute bouncier and crisp caption',
      sent_at: Date.now() - 1_200_000,
      status: 'replied',
      replied_at: Date.now() - 900_000,
      new_candidate_id: 'cand_01_v2',
      new_seq: 2,
      new_label: 'v2 agent polish',
      new_ref_id: null,
      preview_url: `/api/media/${adapter.defaultProjectId}/${getMockFixtures().stickerV2.sha256}?k=gif240&e=2000000000&s=mock`,
    });
  }

  await daemon.start();

  return {
    daemon,
    adapter,
    stateDir,
    fakeEmailLogPath,
    createPairOffer: (name?: string) => daemon.createPairOffer(name),
    async simulateAgentReply(replyOpts = {}) {
      const res = adapter.simulateAgentReply(replyOpts);
      await daemon.tailer.pollReplies();
      return res;
    },
    async close() {
      await daemon.close();
      if (ownsStateDir) {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  };
}
