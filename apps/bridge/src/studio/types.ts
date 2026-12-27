import type { AgentThreadResolution, BridgeMode, RpcMethod } from '@sticker-foundry/protocol';

export interface StudioDispatchRequest {
  method: RpcMethod;
  pathname: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface StudioDispatchResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

export interface StudioAssetBytes {
  bytes: Buffer;
  mime: string;
  sha256: string;
  filename: string;
}

export interface IngestedAssetDto {
  id: string;
  sha256: string;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  url: string;
}

export interface StudioExportZip {
  export_id: string;
  filename: string;
  bytes: Buffer;
  sha256: string;
}

export interface StudioEventRow {
  seq: number;
  ts: number;
  project_id: string | null;
  type: string;
  ref_id: string | null;
  payload: unknown;
}

export interface StudioActiveJob {
  id: string;
  project_id: string;
  batch_id: string | null;
  slot_id: string | null;
  candidate_id: string | null;
  kind: string;
  state: string;
  progress: number;
}

export interface StudioCandidateReplyMatch {
  candidate_id: string;
  seq: number;
  label: string;
  created_at: number;
  preview_url: string | null;
}

export interface StudioRefReplyMatch {
  ref_id: string;
  label: string;
  created_at: number;
  preview_url: string | null;
}

export interface StudioArtReplyMatch {
  updated_at: number;
  preview_url: string | null;
}

export interface StudioAdapter {
  readonly mode: BridgeMode;
  readonly schemaVersion: number;

  dispatch(req: StudioDispatchRequest): Promise<StudioDispatchResponse>;

  /** Resolve a Studio `/api/media/:pid/:sha` URL into bytes + mime for GCS hydration. */
  readAssetFile(projectId: string, sha256: string, kind?: string): Promise<StudioAssetBytes | null>;

  /** Ingest a downloaded mobile upload into Studio's CAS (validating magic bytes). */
  ingestUploadedFile(projectId: string, tempFilePath: string, kind: 'ref' | 'master'): Promise<IngestedAssetDto>;

  /** Resolve a ready export ZIP into bytes + sha256 (verified <= 100 MiB via O_NOFOLLOW). */
  resolveExportZip(exportId: string): Promise<StudioExportZip | null>;

  /** Resolve primary visual attachment bytes for Agent feedback requests. */
  resolveSlotAttachment(projectId: string, slotId: string, candidateId?: string): Promise<StudioAssetBytes | null>;
  resolveMasterAttachment(projectId: string, targetRefId?: string): Promise<StudioAssetBytes | null>;
  resolveAlbumArtAttachment(projectId: string, albumId: string, artRole: string): Promise<StudioAssetBytes | null>;

  /** Resolve base candidate metadata for recording a new thread. */
  resolveSlotBaseCandidate(projectId: string, slotId: string, candidateId?: string): Promise<{ candidate_id: string | null; seq: number }>;

  /** Event & change queries used by `sync/tailer.ts`. */
  getEventsBounds(): Promise<{ min_seq: number; max_seq: number }>;
  queryEventsSince(sinceSeq: number, limit: number): Promise<StudioEventRow[]>;
  queryActiveJobs(): Promise<StudioActiveJob[]>;
  findSlotReplyCandidate(projectId: string, slotId: string, baseSeq: number, sentAt: number): Promise<StudioCandidateReplyMatch | null>;
  findMasterReplyRef(projectId: string, targetRefId: string | null, sentAt: number): Promise<StudioRefReplyMatch | null>;
  findArtReply(projectId: string, albumId: string, artRole: string, sentAt: number): Promise<StudioArtReplyMatch | null>;
  /** Check whether a replied slot thread's candidate is still pending adoption, already adopted, resolved, or deleted. */
  resolveSlotThreadCandidateState?(
    projectId: string,
    slotId: string,
    candidateId: string,
  ): Promise<AgentThreadResolution>;

  close(): Promise<void>;
}
