export type CaptionAnim = 'pop_stagger' | 'static' | 'bounce';

export interface FineTuneRecipe {
  extra_scale: number;
  offset_480: [number, number];
  caption_enabled: boolean;
  caption_text: string;
  caption_y_480: number;
  caption_size_scale: number;
  caption_anim: CaptionAnim;
}

export const ALLOWLISTED_PATCH_POINTERS = [
  '/layout/extra_scale',
  '/layout/offset_480',
  '/caption/enabled',
  '/caption/text',
  '/caption/y_480',
  '/caption/size_scale',
  '/caption/anim',
] as const;

export type AllowlistedPatchPointer = (typeof ALLOWLISTED_PATCH_POINTERS)[number];

export interface Rfc6902PatchOp {
  op: 'replace' | 'add';
  path: AllowlistedPatchPointer;
  value: number | [number, number] | boolean | string;
}

export interface ForkRequestBody {
  entry_stage: 'assemble';
  label?: string;
  patch_ops: Rfc6902PatchOp[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  slug?: string;
  theme?: string;
  style?: string;
  palette?: Array<{ name?: string; hex: string }>;
  settings?: {
    autopilot?: 'gate_keyframes' | 'full';
    [key: string]: unknown;
  };
  slot_count?: number;
  created_at?: number | string;
  updated_at?: number | string;
}

export interface CharacterRef {
  id: string;
  project_id?: string;
  kind: 'ref' | 'master' | 'master_alt' | string;
  label?: string;
  tag?: string;
  style?: string;
  locked?: boolean;
  is_master?: boolean;
  parent_ref_id?: string | null;
  url?: string;
  thumb_url?: string;
  asset_id?: string;
  version?: number;
  created_at?: number | string;
}

export interface MasterStudioState {
  project_id: string;
  style?: string;
  prompt?: string;
  palette?: Array<{ name?: string; hex: string }>;
  locked_ref_id?: string | null;
  refs: CharacterRef[];
  active_run?: {
    id: string;
    state: string;
    progress?: number;
  } | null;
}

export interface SlotCandidate {
  id: string;
  slot_id?: string;
  seq: number;
  state: 'queued' | 'running' | 'awaiting_pick' | 'ready' | 'failed' | 'rejected' | string;
  label?: string;
  is_champion?: boolean;
  qa_status?: 'pass' | 'warn' | 'fail' | 'pending' | string;
  qa_issues?: string[];
  qa_defects?: string[];
  bytes_240?: number;
  fps?: number;
  frame_count?: number;
  thumb240_url?: string;
  gif240_url?: string;
  gif480_url?: string;
  nocap_url?: string;
  atlas480_url?: string;
  keyframes?: Array<{
    index: number;
    url: string;
    score?: number;
    recommended?: boolean;
  }>;
  recipe?: {
    layout?: {
      extra_scale?: number;
      offset_480?: [number, number];
    };
    caption?: {
      enabled?: boolean;
      text?: string;
      y_480?: number;
      size_scale?: number;
      anim?: CaptionAnim;
      band_top_480?: number;
    };
  };
}

export interface StickerSlot {
  id: string;
  project_id?: string;
  ord: number;
  caption: string;
  action?: string;
  prompt?: string;
  mood?: string;
  selected?: boolean;
  state?: 'idle' | 'queued' | 'running' | 'awaiting_pick' | 'ready' | 'failed' | string;
  progress?: number;
  stage?: 'keyframe' | 'video' | 'matte' | 'assemble' | 'qa' | string;
  champion_candidate_id?: string | null;
  champion?: SlotCandidate | null;
  latest_candidate?: SlotCandidate | null;
  candidates?: SlotCandidate[];
  has_unread_challenger?: boolean;
  thumb240_url?: string;
  gif240_url?: string;
  gif480_url?: string;
  nocap_url?: string;
  qa_status?: 'pass' | 'warn' | 'fail' | 'pending' | string;
  qa_issues?: string[];
}

export interface BatchSummary {
  id: string;
  project_id?: string;
  state: 'queued' | 'running' | 'awaiting_pick' | 'completed' | 'cancelled' | 'failed' | string;
  total: number;
  done: number;
  awaiting_pick?: number;
  stage?: 'keyframe' | 'video' | 'matte' | 'qa' | string;
  created_at?: number | string;
}

export interface AtlasResponse {
  status: 'ready' | 'pending';
  job_id?: string;
  px?: number;
  atlas_url?: string;
  nocap_url?: string;
  gif480_url?: string;
  meta?: {
    w: number;
    h: number;
    cols: number;
    rows: number;
    frames: number;
    delays_ms: number[];
    band_top_480?: number;
  };
  recipe?: SlotCandidate['recipe'];
}

export interface AgentEmailThread {
  id: string;
  project_id: string;
  scope: 'slot' | 'master';
  slot_id?: string;
  slot_ord?: number;
  slot_caption?: string;
  base_candidate_id?: string;
  base_seq?: number;
  target_ref_id?: string;
  subject: string;
  summary?: string;
  sent_at: number | string;
  status: 'pending' | 'replied' | string;
  new_candidate_id?: string;
  new_seq?: number;
  new_label?: string;
  preview_url?: string;
}

export interface AlbumSummary {
  id: string;
  project_id: string;
  name: string;
  slug?: string;
  slot_ids?: string[];
  item_count?: number;
  updated_at?: number | string;
}

export interface AlbumValidation {
  album_id: string;
  ready: boolean;
  gifs_ok: boolean;
  gifs_passed?: number;
  gifs_total?: number;
  max_gif_kb?: number;
  art_ok: boolean;
  art_ready?: number;
  art_total?: number;
  meta_ok: boolean;
  issues?: string[];
}

export interface AlbumArtItem {
  role: 'banner' | 'cover' | 'icon' | 'tip' | 'thanks' | 'avatar' | string;
  label?: string;
  width: number;
  height: number;
  url?: string;
  ready?: boolean;
}

export interface ExportRecord {
  id: string;
  album_id: string;
  state: 'queued' | 'running' | 'ready' | 'failed' | string;
  filename?: string;
  bytes?: number;
  sha256?: string;
  created_at?: number | string;
}

export interface SignedDownloadResult {
  export_id: string;
  filename: string;
  bytes: number;
  sha256: string;
  download_url: string;
  expires_at: number;
}

export interface BridgeConfig {
  agent_email: string | null;
  email_relay_enabled: boolean;
  mode: 'passive' | 'mock';
  runner_alive: boolean;
  bridge_version: string;
}

export interface SseEventMessage {
  seq: number;
  event: string;
  project_id?: string;
  ref_id?: string;
  data?: Record<string, unknown>;
}

export interface PairRedeemResponse {
  device_id: string;
  device_token: string;
  expires_at: number;
}

export interface SignPutResponse {
  object: string;
  already_exists: boolean;
  put_url?: string;
  headers?: Record<string, string>;
  expires_at?: number;
  get_url?: string;
  get_expires_at?: number;
}

export interface EngineStatusResponse {
  online: boolean;
  revocations_synced: boolean;
  runner_alive: boolean;
  since?: number;
  mode?: 'passive' | 'mock';
}
