import { z } from 'zod';
import { BridgeModeSchema, CLIENT_UPLOAD_OBJECT_RE, LIMITS } from './constants';
import { DEVICE_ID_RE } from './device-token';
import { MediaSignGetReqSchema, MediaSignPutReqSchema } from './media';
import { DeviceRevokedPayloadSchema, PairBurnedPayloadSchema, PairOfferPayloadSchema, PairRedeemPayloadSchema } from './pairing';
import { DEFECT_CHIPS, INTENT_TAGS, REFINE_CHIPS } from './recipe';

// ───────────────────────────── WS Client <-> Relay ─────────────────────────────

export const AuthHelloPayloadSchema = z.object({
  device_token: z.string().min(16).max(768),
  last_event_seq: z.number().int().nonnegative().optional(),
});
export type AuthHelloPayload = z.infer<typeof AuthHelloPayloadSchema>;

export const AuthOkPayloadSchema = z.object({
  device_id: z.string().regex(DEVICE_ID_RE),
  engine_online: z.boolean(),
  runner_alive: z.boolean(),
  server_ts: z.number().finite(),
  expires_at: z.number().int().positive(),
  mode: BridgeModeSchema,
});
export type AuthOkPayload = z.infer<typeof AuthOkPayloadSchema>;

export const AuthRefreshPayloadSchema = z.object({});
export type AuthRefreshPayload = z.infer<typeof AuthRefreshPayloadSchema>;

export const AuthRefreshedPayloadSchema = z.object({
  device_id: z.string().regex(DEVICE_ID_RE),
  device_token: z.string().min(16).max(768),
  expires_at: z.number().int().positive(),
});
export type AuthRefreshedPayload = z.infer<typeof AuthRefreshedPayloadSchema>;

// ───────────────────────────── WS Engine <-> Relay ─────────────────────────────

export const EngineHelloPayloadSchema = z.object({
  boot_id: z.union([z.number().int().nonnegative(), z.string().min(1).max(64)]),
  conn_seq: z.number().int().nonnegative(),
  mode: BridgeModeSchema,
  runner_alive: z.boolean(),
  revoked_device_ids: z.array(z.string().regex(DEVICE_ID_RE)).max(4096).default([]),
  bridge_version: z.string().max(64).optional(),
});
export type EngineHelloPayload = z.infer<typeof EngineHelloPayloadSchema>;

export const EngineWelcomePayloadSchema = z.object({
  primary: z.boolean(),
  server_ts: z.number().finite(),
});
export type EngineWelcomePayload = z.infer<typeof EngineWelcomePayloadSchema>;

export const EngineStatusPayloadSchema = z.object({
  online: z.boolean(),
  revocations_synced: z.boolean(),
  runner_alive: z.boolean(),
  since: z.number().finite(),
  mode: BridgeModeSchema,
});
export type EngineStatusPayload = z.infer<typeof EngineStatusPayloadSchema>;

export const BridgeRunnerStatusPayloadSchema = z.object({
  runner_alive: z.boolean(),
});
export type BridgeRunnerStatusPayload = z.infer<typeof BridgeRunnerStatusPayloadSchema>;

// ───────────────────────────── HTTP-over-WSS RPC & SSE ─────────────────────────────

export const RpcMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
export type RpcMethod = z.infer<typeof RpcMethodSchema>;

export const RpcReqPayloadSchema = z.object({
  method: RpcMethodSchema,
  path: z.string().min(1).max(512),
  query: z.record(z.string().max(512)).optional(),
  headers: z.record(z.string().max(512)).optional(),
  body: z.unknown().optional(),
});
export type RpcReqPayload = z.infer<typeof RpcReqPayloadSchema>;

export const RpcResPayloadSchema = z.object({
  status: z.number().int().min(100).max(599),
  headers: z.record(z.string()).optional(),
  body: z.unknown(),
});
export type RpcResPayload = z.infer<typeof RpcResPayloadSchema>;

export const SseEventPayloadSchema = z.object({
  event: z.string().min(1).max(128),
  project_id: z.string().max(64).nullable().optional(),
  ref_id: z.string().max(64).nullable().optional(),
  data: z.unknown(),
});
export type SseEventPayload = z.infer<typeof SseEventPayloadSchema>;

export const SseReplayReqPayloadSchema = z.object({
  since: z.number().int().nonnegative(),
});
export type SseReplayReqPayload = z.infer<typeof SseReplayReqPayloadSchema>;

export const SseReplayItemSchema = z.object({
  seq: z.number().int().nonnegative(),
  ts: z.number().finite(),
  payload: SseEventPayloadSchema,
});
export type SseReplayItem = z.infer<typeof SseReplayItemSchema>;

export const SseReplayResPayloadSchema = z.object({
  events: z.array(SseReplayItemSchema).max(LIMITS.SSE_REPLAY_MAX),
  resync_required: z.boolean().optional(),
  reason: z.string().max(64).optional(),
  min_seq: z.number().int().nonnegative().optional(),
  max_seq: z.number().int().nonnegative().optional(),
});
export type SseReplayResPayload = z.infer<typeof SseReplayResPayloadSchema>;

export const SseResyncRequiredPayloadSchema = z.object({
  reason: z.string().max(64),
  min_seq: z.number().int().nonnegative().optional(),
  max_seq: z.number().int().nonnegative().optional(),
});
export type SseResyncRequiredPayload = z.infer<typeof SseResyncRequiredPayloadSchema>;

export const RelayRotatePayloadSchema = z.object({
  grace_ms: z.number().int().nonnegative(),
});

export const RelayRestartingPayloadSchema = z.object({
  retry_ms: z.number().int().nonnegative(),
});

export const PingPayloadSchema = z.object({ ts: z.number().finite().optional() });
export const PongPayloadSchema = z.object({ server_ts: z.number().finite() });

export const ErrorPayloadSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().max(1024),
  reply_to: z.string().max(64).optional(),
});

// ───────────────────────────── Bridge DTOs (/api/bridge/*) ─────────────────────────────

export const BridgeConfigDtoSchema = z.object({
  agent_email: z.string().email().nullable(),
  email_relay_enabled: z.boolean(),
  mode: BridgeModeSchema,
  runner_alive: z.boolean(),
  bridge_version: z.string(),
});
export type BridgeConfigDto = z.infer<typeof BridgeConfigDtoSchema>;

export const BridgeStatusDtoSchema = z.object({
  mode: BridgeModeSchema,
  runner_alive: z.boolean(),
  bridge_version: z.string(),
  relay_connected: z.boolean(),
  schema_version: z.number().int().nonnegative(),
  uptime_s: z.number().nonnegative(),
  paid_cap_hourly: z.number().int().nonnegative(),
  paid_calls_last_hour: z.number().int().nonnegative(),
});
export type BridgeStatusDto = z.infer<typeof BridgeStatusDtoSchema>;

export const FromMediaReqSchema = z.object({
  object: z.string().regex(CLIENT_UPLOAD_OBJECT_RE, 'object must be under media/uploads/'),
  kind: z.enum(['ref', 'master']).default('ref'),
});
export type FromMediaReq = z.infer<typeof FromMediaReqSchema>;

const ALL_CHIPS = new Set<string>([...DEFECT_CHIPS, ...REFINE_CHIPS]);
const ALL_INTENTS = new Set<string>([...INTENT_TAGS]);

export const ART_ROLES = [
  'banner',
  'banner_jpg',
  'cover',
  'icon',
  'reward_guide',
  'reward_thanks',
  'avatar',
  'tip',
  'thanks',
] as const;
export const ArtRoleSchema = z.enum(ART_ROLES);
export type ArtRole = z.infer<typeof ArtRoleSchema>;

export const AgentEmailReqSchema = z
  .object({
    project_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    scope: z.enum(['slot', 'master', 'art', 'batch_comments', 'batch_generate']),
    slot_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    slot_ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(200).optional(),
    comment_ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(200).optional(),
    apply_all: z.boolean().optional(),
    candidate_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    target_ref_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    album_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    art_role: ArtRoleSchema.optional(),
    style: z.string().max(200).optional(),
    chips: z.array(z.string().refine((c) => ALL_CHIPS.has(c), 'unknown chip')).max(16).optional(),
    intent_tags: z.array(z.string().refine((t) => ALL_INTENTS.has(t), 'unknown intent tag')).max(12).optional(),
    note: z.string().max(LIMITS.EMAIL_NOTE_MAX_CHARS).default(''),
    subject: z.string().max(LIMITS.EMAIL_SUBJECT_MAX_CHARS).optional(),
    recipient: z.string().max(254).optional(),
    attachment_media_object: z.string().regex(CLIENT_UPLOAD_OBJECT_RE, 'attachment must be under media/uploads/').optional(),
    include_current_asset: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.scope === 'slot' && !v.slot_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['slot_id'], message: 'slot_id is required when scope is slot' });
    }
    if ((v.scope === 'batch_comments' || v.scope === 'batch_generate') && (!v.slot_ids || v.slot_ids.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['slot_ids'],
        message: `slot_ids must be non-empty when scope is ${v.scope}`,
      });
    }
    if (v.scope === 'art') {
      if (!v.album_id) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['album_id'], message: 'album_id is required when scope is art' });
      }
      if (!v.art_role) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['art_role'], message: 'art_role is required when scope is art' });
      }
    }
    const hasFeedback =
      v.scope === 'batch_comments' ||
      v.scope === 'batch_generate' ||
      v.note.trim().length > 0 ||
      (v.chips && v.chips.length > 0) ||
      (v.intent_tags && v.intent_tags.length > 0) ||
      (v.scope === 'master' && Boolean(v.style?.trim()));
    if (!hasFeedback) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'note, chips, or intent_tags must be non-empty' });
    }
  });
export type AgentEmailReq = z.infer<typeof AgentEmailReqSchema>;

export const AgentEmailResSchema = z.object({
  thread_id: z.string(),
  sent: z.literal(true),
  mode: z.literal('host_bridge'),
  recipient: z.string(),
  subject: z.string(),
  attachment_name: z.string().nullable(),
  comment_id: z.string().optional(),
});
export type AgentEmailRes = z.infer<typeof AgentEmailResSchema>;

export const AgentThreadResolutionSchema = z.enum(['pending_adoption', 'adopted', 'resolved', 'missing']);
export type AgentThreadResolution = z.infer<typeof AgentThreadResolutionSchema>;

export const AgentThreadDtoSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  scope: z.enum(['slot', 'master', 'art']),
  slot_id: z.string().nullable(),
  base_candidate_id: z.string().nullable(),
  base_seq: z.number().int().nonnegative(),
  target_ref_id: z.string().nullable(),
  album_id: z.string().nullable().optional(),
  art_role: z.string().nullable().optional(),
  subject: z.string(),
  summary: z.string(),
  sent_at: z.number().int().positive(),
  status: z.enum(['pending', 'replied', 'cancelled']),
  replied_at: z.number().int().positive().nullable().optional(),
  new_candidate_id: z.string().nullable().optional(),
  new_seq: z.number().int().positive().nullable().optional(),
  new_label: z.string().nullable().optional(),
  new_ref_id: z.string().nullable().optional(),
  preview_url: z.string().nullable().optional(),
  resolution: AgentThreadResolutionSchema.nullable().optional(),
});
export type AgentThreadDto = z.infer<typeof AgentThreadDtoSchema>;

export const CancelAgentThreadsReqSchema = z.object({
  project_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  scope: z.enum(['slot', 'master', 'art']).optional(),
  thread_ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(200).optional(),
  slot_ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(200).optional(),
});
export type CancelAgentThreadsReq = z.infer<typeof CancelAgentThreadsReqSchema>;

export const SignedDownloadResSchema = z.object({
  export_id: z.string(),
  filename: z.string(),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  download_url: z.string().url(),
  expires_at: z.number().int().positive(),
});
export type SignedDownloadRes = z.infer<typeof SignedDownloadResSchema>;

/** Lookup maps used by the relay and bridge for frame payload validation. */
export const ClientToRelay = {
  'auth.hello': AuthHelloPayloadSchema,
  'auth.refresh': AuthRefreshPayloadSchema,
  'rpc.req': RpcReqPayloadSchema,
  'media.sign_put': MediaSignPutReqSchema,
  'media.sign_get': MediaSignGetReqSchema,
  ping: PingPayloadSchema,
} as const;

export const EngineToRelay = {
  'engine.hello': EngineHelloPayloadSchema,
  'pair.offer': PairOfferPayloadSchema,
  'device.revoked': DeviceRevokedPayloadSchema,
  'bridge.runner_status': BridgeRunnerStatusPayloadSchema,
  'rpc.res': RpcResPayloadSchema,
  'sse.event': SseEventPayloadSchema,
  'sse.replay_res': SseReplayResPayloadSchema,
  'media.sign_put': MediaSignPutReqSchema,
  'media.sign_get': MediaSignGetReqSchema,
  ping: PingPayloadSchema,
  pong: PongPayloadSchema,
} as const;

export const RelayToEngine = {
  'engine.welcome': EngineWelcomePayloadSchema,
  'pair.redeem': PairRedeemPayloadSchema,
  'pair.burned': PairBurnedPayloadSchema,
  'rpc.req': RpcReqPayloadSchema,
  'sse.replay_req': SseReplayReqPayloadSchema,
  'relay.rotate': RelayRotatePayloadSchema,
  'relay.restarting': RelayRestartingPayloadSchema,
  ping: PingPayloadSchema,
  pong: PongPayloadSchema,
} as const;
