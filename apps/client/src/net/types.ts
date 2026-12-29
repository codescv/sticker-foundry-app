import type { AllowlistedPatchPointer, CaptionAnim } from '@sticker-foundry/protocol';

export type { AllowlistedPatchPointer, CaptionAnim };

export interface FineTuneRecipe {
  extra_scale: number;
  offset_480: [number, number];
  caption_enabled: boolean;
  caption_text: string;
  caption_y_480: number;
  caption_size_scale: number;
  caption_anim: CaptionAnim;
}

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
  character_name?: string;
  character_bible?: string;
  prompt_rules?: string;
  rev?: number;
  theme?: string;
  style?: string;
  palette?: Array<{ name?: string; hex: string }>;
  settings?: {
    autopilot?: 'manual' | 'gate_keyframes' | 'full';
    ink_rim?: {
      color?: string;
      mix?: number;
      protect_vivid?: boolean;
    };
    [key: string]: unknown;
  };
  slot_count?: number;
  created_at?: number | string;
  updated_at?: number | string;
}

export interface CharacterRef {
  id: string;
  project_id?: string;
  role?: 'master' | 'master_alt' | 'style_ref' | 'sidekick' | 'avatar' | string;
  kind?: 'ref' | 'master' | 'master_alt' | string;
  label?: string;
  note?: string;
  tag?: string;
  style?: string;
  locked?: boolean | number;
  is_master?: boolean;
  epoch?: number;
  parent_ref_id?: string | null;
  url?: string;
  thumb_url?: string;
  asset_id?: string;
  version?: number;
  width?: number | null;
  height?: number | null;
  mime?: string;
  bytes?: number;
  sort_order?: number;
  meta?: {
    aspects?: string[];
    use?: boolean;
  };
  created_at?: number | string;
}

export interface MasterIdeationConcept {
  id: string;
  title: string;
  description?: string;
  why?: string;
  enabled?: boolean;
  source?: string;
  edited?: boolean;
}

export interface MasterIdeationState {
  art_style?: {
    name?: string;
    description?: string;
    line?: string;
    palette?: string;
    palette_hex?: string[];
    shading?: string;
    proportions?: string;
  };
  concepts?: Array<MasterIdeationConcept | string>;
  style_edited?: boolean;
  source_run_id?: string | null;
  generated_at?: number | null;
}

export interface MasterRunJob {
  id: string;
  kind: string;
  state: string;
  progress?: number;
  error_message?: string | null;
  studio?: {
    op?: string;
    label?: string;
    index?: number | null;
    variant?: string | null;
  };
}

export interface MasterRunDto {
  id: string;
  kind?: 'ideate' | 'generate' | 'refine' | 'upload' | string;
  batch_id?: string | null;
  target_ref_id?: string | null;
  state?: string;
  progress?: number;
  created_at?: number;
  dismissed?: number;
  jobs?: MasterRunJob[];
}

export interface MasterStudioState {
  project_id?: string;
  brief_rev?: number;
  ideation_rev?: number;
  project_rev?: number;
  limits?: {
    max_refs?: number;
    max_ref_bytes?: number;
    note_max?: number;
    label_max?: number;
  };
  brief?: {
    prompt?: string;
    style?: string;
    palette?: string;
    key_color?: string;
    persona?: string;
    traits?: string;
    usage?: string;
    anchors?: string;
    avoid?: string;
    extra?: string;
    concept_count?: number;
  };
  ideation?: MasterIdeationState;
  style?: string;
  prompt?: string;
  palette?: Array<{ name?: string; hex: string }>;
  locked_master_id?: string | null;
  locked_ref_id?: string | null;
  refs: CharacterRef[];
  candidates?: CharacterRef[];
  runs?: MasterRunDto[];
}

export interface QaIssue {
  code: string;
  severity?: string;
  message?: string;
}

export interface SlotCandidate {
  id: string;
  slot_id?: string;
  seq: number;
  status?: 'ready' | 'building' | 'awaiting_pick' | 'failed' | 'rejected' | string;
  state?: string;
  label?: string;
  is_champion?: boolean;
  qa_verdict?: 'pass' | 'warn' | 'fail' | string;
  effective_qa_verdict?: 'pass' | 'warn' | 'fail' | string;
  qa_status?: 'pass' | 'warn' | 'fail' | 'pending' | string;
  qa?: {
    verdict?: 'pass' | 'warn' | 'fail' | string;
    issues?: QaIssue[];
  };
  qa_issues?: string[];
  bytes_240?: number;
  fps?: number;
  frame_count?: number;
  thumb_url?: string;
  thumb240_url?: string;
  gif240_url?: string;
  gif480_url?: string;
  nocap_url?: string;
  atlas480_url?: string;
  gate?: {
    role?: string;
    options?: Array<{
      asset_id: string;
      sha256?: string;
      url: string;
      score?: number;
      gate_ok?: boolean;
    }>;
  } | null;
  keyframes?: Array<{
    index: number;
    asset_id?: string;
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
      style?: {
        fill?: string;
        stroke?: string;
        stroke_px_960?: number;
        band_top_480?: number;
        fonts?: string[];
      };
    };
  };
}

export interface SlotComment {
  id: string;
  project_id?: string;
  slot_id: string;
  candidate_id?: string | null;
  author?: string;
  chips?: string[];
  text: string;
  status: 'open' | 'planned' | 'applied' | 'resolved' | 'wontfix' | string;
  created_at?: number | string;
  updated_at?: number | string;
}

export interface JobRecord {
  id: string;
  project_id?: string;
  kind?: string;
  state: string;
  progress?: number;
  error_message?: string | null;
  result?: Record<string, unknown> | null;
}

export interface StickerSlot {
  id: string;
  project_id?: string;
  ordinal?: number;
  ord?: number;
  canon_key?: string;
  caption: string;
  meaning_word?: string;
  action?: string;
  prompt?: string;
  mood?: string;
  concept?: {
    motion?: string;
    mood?: string;
    start_desc?: string;
    end_edit?: string;
    key_hint?: string;
    mode_hint?: string;
    scale_mode?: string;
    [key: string]: unknown;
  };
  selected?: boolean;
  status?:
    | 'idea'
    | 'in_progress'
    | 'review'
    | 'approved'
    | 'parked'
    | 'draft'
    | 'queued'
    | 'running'
    | 'awaiting_pick'
    | 'ready'
    | 'failed'
    | string;
  state?: string;
  progress?: number;
  stage?: 'keyframe' | 'video' | 'matte' | 'assemble' | 'qa' | string;
  active_job?: {
    id: string;
    batch_id?: string | null;
    candidate_id?: string | null;
    kind?: string;
    state?: string;
    progress?: number;
  } | null;
  champion_id?: string | null;
  champion_candidate_id?: string | null;
  champion?: SlotCandidate | null;
  latest_candidate?: SlotCandidate | null;
  awaiting_picks?: SlotCandidate[];
  awaiting_pick_candidate_id?: string | null;
  candidate_count?: number;
  candidates?: SlotCandidate[];
  open_comments?: number;
  in_progress_comments?: number;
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
  kind?: string;
  state:
    | 'queued'
    | 'running'
    | 'awaiting_pick'
    | 'needs_consent'
    | 'succeeded'
    | 'partial'
    | 'done'
    | 'completed'
    | 'cancelled'
    | 'failed'
    | string;
  total?: number;
  done?: number;
  awaiting_pick?: number;
  job_counts?: Record<string, number>;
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
    frames?: number;
    n?: number;
    delays_ms: number[];
    band_top_480?: number;
  };
  recipe?: SlotCandidate['recipe'];
}

export interface AgentEmailThread {
  id: string;
  project_id: string;
  scope: 'slot' | 'master' | 'art';
  slot_id?: string | null;
  slot_ord?: number;
  slot_caption?: string;
  base_candidate_id?: string | null;
  base_seq?: number;
  target_ref_id?: string | null;
  album_id?: string | null;
  art_role?: string | null;
  subject: string;
  summary?: string;
  sent_at: number | string;
  status: 'pending' | 'replied' | string;
  new_candidate_id?: string | null;
  new_seq?: number | null;
  new_label?: string | null;
  new_ref_id?: string | null;
  preview_url?: string | null;
  resolution?: 'pending_adoption' | 'adopted' | 'resolved' | 'missing' | null;
}

export interface AlbumMeta {
  pack_name?: string;
  one_line_intro?: string;
  detail_intro?: string;
  reward_prompt?: string;
  reward_enabled?: boolean;
  foreign_note?: string;
  designer_name?: string;
  designer_bio?: string;
  [key: string]: unknown;
}

export interface AlbumItemDto {
  position: number;
  slot_id: string;
  caption?: string;
  meaning_word?: string;
  ordinal?: number;
}

export interface AlbumSummary {
  id: string;
  project_id: string;
  ordinal?: number;
  title?: string;
  name?: string;
  subtitle?: string;
  description?: string;
  slug?: string;
  capacity?: 16 | 24 | number;
  rev?: number;
  meta?: AlbumMeta;
  items?: AlbumItemDto[];
  slot_ids?: string[];
  item_count?: number;
  art?: AlbumArtItem[];
  updated_at?: number | string;
}

export interface DesignerProfile {
  project_id: string;
  name: string;
  bio: string;
  avatar_id?: string | null;
  avatar_url?: string | null;
  rev?: number;
}

export interface AlbumValidation {
  album_id: string;
  ready?: boolean;
  valid?: boolean;
  checks?: Array<{ id: string; ok: boolean; label: string }>;
  gifs_ok?: boolean;
  gifs_passed?: number;
  gifs_total?: number;
  max_gif_kb?: number;
  art_ok?: boolean;
  art_ready?: number;
  art_total?: number;
  meta_ok?: boolean;
  field_results?: Record<string, { ok?: boolean; errors?: Array<{ code?: string; message?: string }>; warnings?: unknown[] }>;
  slot_results?: Array<{ slot_id?: string; position?: number; qa_exportable?: { ok?: boolean } }>;
  errors?: Array<string | { field?: string; code?: string; message?: string }>;
  warnings?: Array<string | { field?: string; code?: string; message?: string }>;
  issues?: string[];
}

export interface AlbumArtItem {
  role: 'banner' | 'cover' | 'icon' | 'reward_guide' | 'reward_thanks' | 'tip' | 'thanks' | 'avatar' | string;
  label?: string;
  width: number;
  height: number;
  url?: string;
  ready?: boolean;
}

export interface ExportRecord {
  id: string;
  export_id?: string;
  job_id?: string | null;
  album_id?: string;
  album_ids?: string[];
  state: 'queued' | 'running' | 'ready' | 'failed' | string;
  progress?: number;
  filename?: string;
  bytes?: number;
  sha256?: string;
  error_code?: string | null;
  error_message?: string | null;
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
