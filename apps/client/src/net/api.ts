import type {
  AgentEmailThread,
  AlbumArtItem,
  AlbumMeta,
  AlbumSummary,
  AlbumValidation,
  AtlasResponse,
  BatchSummary,
  BridgeConfig,
  CharacterRef,
  DesignerProfile,
  EngineStatusResponse,
  ExportRecord,
  ForkRequestBody,
  JobRecord,
  MasterStudioState,
  PairRedeemResponse,
  ProjectSummary,
  SignedDownloadResult,
  SignPutResponse,
  SlotCandidate,
  SlotComment,
  StickerSlot,
} from './types';
import { recordWebDiag } from '../native/webDiagLog';
import type { RelayWsClient, RpcRequestPayload } from './wsClient';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function unwrapRpcBody<T>(status: number, body: unknown): T {
  const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (status >= 400 || (obj && obj.ok === false)) {
    const errObj = (obj?.error && typeof obj.error === 'object'
      ? (obj.error as Record<string, unknown>)
      : obj) as Record<string, unknown> | null;
    const code = typeof errObj?.code === 'string' ? errObj.code : `HTTP_${status}`;
    const message =
      typeof errObj?.message === 'string'
        ? errObj.message
        : typeof errObj?.error === 'string'
          ? errObj.error
          : `Request failed (${status})`;
    throw new ApiError(status, code, message, body);
  }
  if (obj && 'ok' in obj && 'data' in obj) {
    return obj.data as T;
  }
  return body as T;
}

export async function httpGetEngineStatus(relayOrigin: string): Promise<EngineStatusResponse> {
  const res = await fetch(`${relayOrigin}/engine/status`, { cache: 'no-store', credentials: 'omit' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    recordWebDiag('API_ERR', `GET /engine/status -> ${res.status} ENGINE_STATUS_FAILED`);
    throw new ApiError(res.status, 'ENGINE_STATUS_FAILED', `Engine status failed (${res.status})`, body);
  }
  return body as EngineStatusResponse;
}

export async function httpRedeemPair(
  relayOrigin: string,
  code: string,
  device: { platform: string; model?: string; name?: string },
): Promise<PairRedeemResponse> {
  const res = await fetch(`${relayOrigin}/pair`, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, device }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const codeStr =
      typeof (body as Record<string, unknown>)?.code === 'string'
        ? String((body as Record<string, unknown>).code)
        : typeof (body as Record<string, unknown>)?.error === 'string'
          ? String((body as Record<string, unknown>).error)
          : `HTTP_${res.status}`;
    recordWebDiag('API_ERR', `POST /pair -> ${res.status} ${codeStr}`);
    throw new ApiError(res.status, codeStr, `Pair failed (${res.status})`, body);
  }
  return body as PairRedeemResponse;
}

export async function httpMediaSignPut(
  relayOrigin: string,
  deviceToken: string,
  req: {
    purpose: 'ref' | 'annotation';
    mime: string;
    bytes: number;
    project_id?: string;
    sha256?: string;
    filename?: string;
  },
): Promise<SignPutResponse> {
  const res = await fetch(`${relayOrigin}/media/sign-put`, {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${deviceToken}`,
    },
    body: JSON.stringify(req),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const codeStr =
      typeof (body as Record<string, unknown>)?.code === 'string'
        ? String((body as Record<string, unknown>).code)
        : typeof (body as Record<string, unknown>)?.error === 'string'
          ? String((body as Record<string, unknown>).error)
          : `HTTP_${res.status}`;
    recordWebDiag('API_ERR', `POST /media/sign-put -> ${res.status} ${codeStr}`);
    throw new ApiError(res.status, codeStr, `sign-put failed (${res.status})`, body);
  }
  return body as SignPutResponse;
}

export class StudioApiClient {
  private ws: RelayWsClient;

  constructor(ws: RelayWsClient) {
    this.ws = ws;
  }

  async call<T>(req: RpcRequestPayload): Promise<{ status: number; data: T }> {
    const res = await this.ws.rpc(req);
    try {
      const data = unwrapRpcBody<T>(res.status, res.body);
      return { status: res.status, data };
    } catch (err) {
      if (err instanceof ApiError) {
        const cleanPath = req.path.split('?')[0] ?? req.path;
        recordWebDiag('API_ERR', `${req.method} ${cleanPath} -> ${err.status} ${err.code}`);
      }
      throw err;
    }
  }

  // Global & Bridge Config
  async getBridgeConfig(): Promise<BridgeConfig> {
    const { data } = await this.call<BridgeConfig>({ method: 'GET', path: '/api/bridge/config' });
    return data;
  }

  async getProjects(): Promise<ProjectSummary[]> {
    const { data } = await this.call<ProjectSummary[] | { projects: ProjectSummary[] }>({
      method: 'GET',
      path: '/api/projects',
    });
    return Array.isArray(data) ? data : (data?.projects ?? []);
  }

  async getProject(pid: string): Promise<ProjectSummary> {
    const { data } = await this.call<ProjectSummary | { project: ProjectSummary }>({
      method: 'GET',
      path: `/api/projects/${encodeURIComponent(pid)}`,
    });
    return 'project' in data && data.project ? data.project : (data as ProjectSummary);
  }

  async createProject(payload: { name: string; theme?: string; style?: string }): Promise<ProjectSummary> {
    const { data } = await this.call<ProjectSummary | { project: ProjectSummary }>({
      method: 'POST',
      path: '/api/projects',
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: payload,
    });
    return 'project' in data && data.project ? data.project : (data as ProjectSummary);
  }

  async patchProject(pid: string, patch: Record<string, unknown>): Promise<ProjectSummary> {
    const { data } = await this.call<ProjectSummary | { project: ProjectSummary }>({
      method: 'PATCH',
      path: `/api/projects/${encodeURIComponent(pid)}`,
      body: patch,
    });
    return 'project' in data && data.project ? data.project : (data as ProjectSummary);
  }

  // Screen 01 Character Design
  async getMasterStudio(pid: string): Promise<MasterStudioState> {
    const { data } = await this.call<MasterStudioState>({
      method: 'GET',
      path: `/api/projects/${encodeURIComponent(pid)}/master/studio`,
    });
    return data;
  }

  async updateMasterStudio(pid: string, payload: Record<string, unknown>): Promise<MasterStudioState> {
    const { data } = await this.call<MasterStudioState>({
      method: 'PUT',
      path: `/api/projects/${encodeURIComponent(pid)}/master/studio`,
      body: payload,
    });
    return data;
  }

  async ideateMasterStyles(
    pid: string,
    payload: { brief_rev?: number; ideation_rev?: number; count?: number; mode?: 'fresh' | 'keep_edited' } = {},
  ): Promise<{ run_id?: string; batch_id?: string; job_id?: string; concepts?: unknown[] }> {
    const { data } = await this.call<{ run_id?: string; batch_id?: string; job_id?: string; concepts?: unknown[] }>({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/master/ideate`,
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: payload,
    });
    return data;
  }

  async dismissMasterRun(pid: string, runId: string): Promise<void> {
    await this.call({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/master/runs/${encodeURIComponent(runId)}/dismiss`,
      body: {},
    });
  }

  async getJob(jobId: string): Promise<JobRecord> {
    const { data } = await this.call<JobRecord>({
      method: 'GET',
      path: `/api/jobs/${encodeURIComponent(jobId)}`,
    });
    return data;
  }

  async generateMasterCandidates(pid: string, payload: { style?: string; prompt?: string; count?: number }): Promise<unknown> {
    const { data } = await this.call({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/master/generate`,
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: payload,
    });
    return data;
  }

  async deleteProjectRef(pid: string, rid: string): Promise<void> {
    await this.call({
      method: 'DELETE',
      path: `/api/projects/${encodeURIComponent(pid)}/refs/${encodeURIComponent(rid)}`,
    });
  }

  async ingestAssetFromMedia(
    pid: string,
    payload: { object: string; kind: 'ref' | 'master' },
  ): Promise<{ id: string; sha256: string; url: string }> {
    const { data } = await this.call<{ id: string; sha256: string; url: string }>({
      method: 'POST',
      path: `/api/bridge/projects/${encodeURIComponent(pid)}/assets/from-media`,
      body: payload,
    });
    return data;
  }

  async addProjectRef(
    pid: string,
    payload: { asset_id: string; sha256?: string; role?: string; label?: string; note?: string; aspects?: string[] },
  ): Promise<CharacterRef> {
    const { data } = await this.call<CharacterRef | { ref: CharacterRef }>({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/refs`,
      body: payload,
    });
    return 'ref' in data && data.ref ? data.ref : (data as CharacterRef);
  }

  async patchProjectRef(
    pid: string,
    rid: string,
    patch: { label?: string; note?: string; aspects?: string[]; use?: boolean },
  ): Promise<CharacterRef> {
    const { data } = await this.call<CharacterRef | { ref: CharacterRef }>({
      method: 'PATCH',
      path: `/api/projects/${encodeURIComponent(pid)}/refs/${encodeURIComponent(rid)}`,
      body: patch,
    });
    return 'ref' in data && data.ref ? data.ref : (data as CharacterRef);
  }

  async reorderProjectRefs(pid: string, orderedIds: string[]): Promise<void> {
    await this.call({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/refs/reorder`,
      body: { ordered_ids: orderedIds },
    });
  }

  async lockRef(rid: string): Promise<unknown> {
    const { data } = await this.call({
      method: 'POST',
      path: `/api/refs/${encodeURIComponent(rid)}/lock`,
      body: {},
    });
    return data;
  }

  // Screen 02 Idea & Slot Generator
  async getSlots(pid: string): Promise<StickerSlot[]> {
    const { data } = await this.call<StickerSlot[] | { slots: StickerSlot[] }>({
      method: 'GET',
      path: `/api/projects/${encodeURIComponent(pid)}/slots`,
    });
    return Array.isArray(data) ? data : (data?.slots ?? []);
  }

  async ideateSlots(
    pid: string,
    payload: { theme: string; count: number },
  ): Promise<{
    job_id?: string;
    proposals?: Array<{
      canon_key?: string;
      caption?: string;
      meaning_word?: string;
      action?: string;
      motion?: string;
      mood?: string;
      start_desc?: string;
      end_edit?: string;
      concept?: { motion?: string; mood?: string; start_desc?: string; end_edit?: string };
    }>;
  }> {
    const { data } = await this.call<{
      job_id?: string;
      proposals?: Array<{
        canon_key?: string;
        caption?: string;
        meaning_word?: string;
        action?: string;
        motion?: string;
        mood?: string;
        start_desc?: string;
        end_edit?: string;
        concept?: { motion?: string; mood?: string; start_desc?: string; end_edit?: string };
      }>;
    }>({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/ideate`,
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: payload,
    });
    return data;
  }

  async createSlot(
    pid: string,
    payload: {
      meaning_word?: string;
      caption: string;
      concept?: { motion?: string; mood?: string; start_desc?: string; end_edit?: string; [key: string]: unknown };
    },
  ): Promise<StickerSlot> {
    const { data } = await this.call<StickerSlot | { slot: StickerSlot }>({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/slots`,
      body: payload,
    });
    return 'slot' in data && data.slot ? data.slot : (data as StickerSlot);
  }

  async bulkCreateSlots(
    pid: string,
    slots: Array<{
      canon_key?: string;
      caption: string;
      meaning_word?: string;
      concept?: { motion?: string; mood?: string; start_desc?: string; end_edit?: string; [key: string]: unknown };
    }>,
  ): Promise<StickerSlot[]> {
    const { data } = await this.call<StickerSlot[] | { slots: StickerSlot[] }>({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/slots/bulk`,
      body: { slots },
    });
    return Array.isArray(data) ? data : (data?.slots ?? []);
  }

  async patchSlot(
    sid: string,
    patch: {
      meaning_word?: string;
      caption?: string;
      concept?: { motion?: string; mood?: string; start_desc?: string; end_edit?: string; [key: string]: unknown };
    },
  ): Promise<StickerSlot> {
    const { data } = await this.call<StickerSlot | { slot: StickerSlot }>({
      method: 'PATCH',
      path: `/api/slots/${encodeURIComponent(sid)}`,
      body: patch,
    });
    return 'slot' in data && data.slot ? data.slot : (data as StickerSlot);
  }

  async deleteSlot(sid: string): Promise<void> {
    await this.call({
      method: 'DELETE',
      path: `/api/slots/${encodeURIComponent(sid)}`,
    });
  }

  async reorderSlots(pid: string, slotIds: string[]): Promise<void> {
    await this.call({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/slots/reorder`,
      body: { slot_ids: slotIds },
    });
  }

  // Screen 03 Batch Generation & Board
  async startBatchRun(
    pid: string,
    slotIds: string[],
    mode: string = 'full',
  ): Promise<{ batch_id?: string; batch?: BatchSummary }> {
    const { data } = await this.call<{ batch_id?: string; batch?: BatchSummary }>({
      method: 'POST',
      path: '/api/runs',
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: { project_id: pid, slot_ids: slotIds, mode },
    });
    return data;
  }

  async getBatches(pid: string): Promise<BatchSummary[]> {
    const { data } = await this.call<BatchSummary[] | { batches: BatchSummary[] }>({
      method: 'GET',
      path: '/api/batches',
      query: { pid },
    });
    return Array.isArray(data) ? data : (data?.batches ?? []);
  }

  async cancelBatch(batchId: string): Promise<void> {
    await this.call({
      method: 'POST',
      path: `/api/batches/${encodeURIComponent(batchId)}/cancel`,
      body: {},
    });
  }

  async cancelJob(jobId: string): Promise<void> {
    await this.call({
      method: 'POST',
      path: `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
      body: {},
    });
  }

  async acceptTopKeyframes(batchId: string): Promise<unknown> {
    const { data } = await this.call({
      method: 'POST',
      path: `/api/batches/${encodeURIComponent(batchId)}/keyframes/accept-top`,
      body: {},
    });
    return data;
  }

  async selectKeyframe(candidateId: string, payload: { index?: number; asset_id?: string }): Promise<unknown> {
    const { data } = await this.call({
      method: 'POST',
      path: `/api/candidates/${encodeURIComponent(candidateId)}/keyframes/select`,
      body: payload,
    });
    return data;
  }

  async quickFixProjectQa(pid: string): Promise<unknown> {
    const { data } = await this.call({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/quick-fix-qa`,
      body: {},
    });
    return data;
  }

  // Screen 04 Fine-Tune WYSIWYG
  async getSlotDetail(sid: string): Promise<StickerSlot> {
    const { data } = await this.call<StickerSlot | { slot: StickerSlot }>({
      method: 'GET',
      path: `/api/slots/${encodeURIComponent(sid)}`,
    });
    return 'slot' in data && data.slot ? data.slot : (data as StickerSlot);
  }

  async getCandidate(cid: string): Promise<SlotCandidate> {
    const { data } = await this.call<SlotCandidate | { candidate: SlotCandidate }>({
      method: 'GET',
      path: `/api/candidates/${encodeURIComponent(cid)}`,
    });
    return 'candidate' in data && data.candidate ? data.candidate : (data as SlotCandidate);
  }

  /**
   * Loads candidate atlas at requested px (default 480).
   * Handles 202 pending, and automatically retries ONCE with `?retry=1` on 422 ATLAS_UNAVAILABLE.
   */
  async getCandidateAtlas(cid: string, px = 480, forceRetry = false): Promise<AtlasResponse> {
    const query: Record<string, string> = { px: String(px) };
    if (forceRetry) query.retry = '1';

    try {
      const res = await this.ws.rpc({
        method: 'GET',
        path: `/api/candidates/${encodeURIComponent(cid)}/atlas`,
        query,
      });
      if (res.status === 202) {
        const parsed = unwrapRpcBody<{ job_id?: string }>(202, res.body);
        return { status: 'pending', job_id: parsed?.job_id };
      }
      const data = unwrapRpcBody<AtlasResponse>(res.status, res.body);
      return { ...data, status: 'ready' };
    } catch (err) {
      if (
        !forceRetry &&
        err instanceof ApiError &&
        err.status === 422 &&
        err.code === 'ATLAS_UNAVAILABLE'
      ) {
        return this.getCandidateAtlas(cid, px, true);
      }
      throw err;
    }
  }

  async forkCandidate(
    cid: string,
    payload: ForkRequestBody,
  ): Promise<{ candidate_id: string; seq: number; job_ids?: string[] }> {
    const { data } = await this.call<{ candidate_id: string; seq: number; job_ids?: string[] }>({
      method: 'POST',
      path: `/api/candidates/${encodeURIComponent(cid)}/fork`,
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: payload,
    });
    return data;
  }

  // Version PK
  async getSlotCandidates(sid: string): Promise<SlotCandidate[]> {
    const { data } = await this.call<SlotCandidate[] | { candidates: SlotCandidate[] }>({
      method: 'GET',
      path: `/api/slots/${encodeURIComponent(sid)}/candidates`,
    });
    return Array.isArray(data) ? data : (data?.candidates ?? []);
  }

  async submitPkVote(
    sid: string,
    payload: {
      contenders: string[];
      verdict: 'win' | 'tie' | 'all_bad';
      winner_id?: string;
      promote?: boolean;
      override_qa?: boolean;
    },
  ): Promise<{ match_id?: string; pk_id?: string; id?: string }> {
    const { data } = await this.call<{ match_id?: string; pk_id?: string; id?: string }>({
      method: 'POST',
      path: `/api/slots/${encodeURIComponent(sid)}/pk`,
      body: payload,
    });
    return data;
  }

  async promoteCandidate(
    sid: string,
    candidateId: string,
    opts?: { override_qa?: boolean },
  ): Promise<unknown> {
    const { data } = await this.call({
      method: 'POST',
      path: `/api/slots/${encodeURIComponent(sid)}/promote`,
      body: {
        candidate_id: candidateId,
        ...(opts?.override_qa !== undefined ? { override_qa: opts.override_qa } : {}),
      },
    });
    return data;
  }

  async rejectCandidate(cid: string): Promise<unknown> {
    const { data } = await this.call({
      method: 'POST',
      path: `/api/candidates/${encodeURIComponent(cid)}/reject`,
      body: {},
    });
    return data;
  }

  async deleteCandidate(cid: string): Promise<{ deleted: boolean; candidate_id: string }> {
    const { data } = await this.call<{ deleted: boolean; candidate_id: string }>({
      method: 'DELETE',
      path: `/api/candidates/${encodeURIComponent(cid)}`,
    });
    return data;
  }

  async undoPk(pkId: string): Promise<unknown> {
    const { data } = await this.call({
      method: 'POST',
      path: `/api/pk/${encodeURIComponent(pkId)}/undo`,
      body: {},
    });
    return data;
  }

  // Screen 05 Comments & Agent Dispatch
  async getSlotComments(sid: string): Promise<SlotComment[]> {
    const { data } = await this.call<SlotComment[] | { comments: SlotComment[] }>({
      method: 'GET',
      path: `/api/slots/${encodeURIComponent(sid)}/comments`,
    });
    return Array.isArray(data) ? data : (data?.comments ?? []);
  }

  async createSlotComment(
    sid: string,
    payload: { candidate_id?: string; text: string; chips?: string[]; author?: string },
  ): Promise<SlotComment> {
    const { data } = await this.call<SlotComment>({
      method: 'POST',
      path: `/api/slots/${encodeURIComponent(sid)}/comments`,
      body: payload,
    });
    return data;
  }

  async deleteComment(commentId: string): Promise<void> {
    await this.call({
      method: 'DELETE',
      path: `/api/comments/${encodeURIComponent(commentId)}`,
    });
  }

  async sendAgentEmail(payload: {
    project_id: string;
    scope: 'slot' | 'master' | 'art' | 'batch_comments' | 'batch_generate';
    slot_id?: string;
    slot_ids?: string[];
    comment_ids?: string[];
    apply_all?: boolean;
    candidate_id?: string;
    target_ref_id?: string;
    album_id?: string;
    art_role?: string;
    style?: string;
    chips?: string[];
    intent_tags?: string[];
    note?: string;
    subject?: string;
    recipient?: string;
    attachment_media_object?: string;
    include_current_asset?: boolean;
  }): Promise<{
    thread_id: string;
    sent: boolean;
    mode: string;
    recipient: string;
    subject: string;
    attachment_name?: string | null;
  }> {
    const { data } = await this.call<{
      thread_id: string;
      sent: boolean;
      mode: string;
      recipient: string;
      subject: string;
      attachment_name?: string | null;
    }>({
      method: 'POST',
      path: '/api/bridge/agent-email',
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: { note: '', ...payload },
    });
    return data;
  }

  async getAgentThreads(pid: string): Promise<AgentEmailThread[]> {
    const { data } = await this.call<AgentEmailThread[] | { threads: AgentEmailThread[] }>({
      method: 'GET',
      path: '/api/bridge/agent-threads',
      query: { pid },
    });
    return Array.isArray(data) ? data : (data?.threads ?? []);
  }

  async cancelAgentThreads(payload: {
    project_id: string;
    scope?: 'slot' | 'master' | 'art';
    thread_ids?: string[];
    slot_ids?: string[];
  }): Promise<{ cancelled_count: number; cancelled_ids: string[] }> {
    const { data } = await this.call<{ cancelled_count: number; cancelled_ids: string[] }>({
      method: 'POST',
      path: '/api/bridge/agent-threads/cancel',
      body: payload,
    });
    return data;
  }

  // Screen 06 Export WeChat Release ZIP & Album Management
  async getDesignerProfile(pid: string): Promise<DesignerProfile> {
    const { data } = await this.call<DesignerProfile>({
      method: 'GET',
      path: `/api/projects/${encodeURIComponent(pid)}/designer`,
    });
    return data;
  }

  async updateDesignerProfile(
    pid: string,
    payload: { name: string; bio: string; rev?: number },
  ): Promise<DesignerProfile> {
    const { data } = await this.call<DesignerProfile>({
      method: 'PUT',
      path: `/api/projects/${encodeURIComponent(pid)}/designer`,
      body: payload,
    });
    return data;
  }

  async getAlbums(pid: string): Promise<AlbumSummary[]> {
    const { data } = await this.call<AlbumSummary[] | { albums: AlbumSummary[] }>({
      method: 'GET',
      path: `/api/projects/${encodeURIComponent(pid)}/albums`,
    });
    return Array.isArray(data) ? data : (data?.albums ?? []);
  }

  async createAlbum(
    pid: string,
    payload: { title: string; capacity: 16 | 24; meta?: AlbumMeta },
  ): Promise<AlbumSummary> {
    const { data } = await this.call<AlbumSummary | { album: AlbumSummary }>({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/albums`,
      body: payload,
    });
    return 'album' in data && data.album ? data.album : (data as AlbumSummary);
  }

  async patchAlbum(
    aid: string,
    payload: { rev?: number; title?: string; capacity?: 16 | 24; meta?: AlbumMeta },
  ): Promise<AlbumSummary> {
    const { data } = await this.call<AlbumSummary | { album: AlbumSummary }>({
      method: 'PATCH',
      path: `/api/albums/${encodeURIComponent(aid)}`,
      body: payload,
    });
    return 'album' in data && data.album ? data.album : (data as AlbumSummary);
  }

  async updateAlbumItems(
    aid: string,
    payload: { rev?: number; items: Array<{ position: number; slot_id: string }> },
  ): Promise<{ album_id?: string; rev?: number; items?: Array<{ position: number; slot_id: string }> }> {
    const { data } = await this.call<{
      album_id?: string;
      rev?: number;
      items?: Array<{ position: number; slot_id: string }>;
    }>({
      method: 'PUT',
      path: `/api/albums/${encodeURIComponent(aid)}/items`,
      body: payload,
    });
    return data;
  }

  async copywriteAlbum(aid: string): Promise<{ job_id?: string }> {
    const { data } = await this.call<{ job_id?: string }>({
      method: 'POST',
      path: `/api/albums/${encodeURIComponent(aid)}/copywrite`,
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: {},
    });
    return data;
  }

  async generateForeignNote(
    aid: string,
    polishLlm = false,
  ): Promise<{ foreign_note?: string; job_id?: string; draft_note?: string }> {
    const { data } = await this.call<{ foreign_note?: string; job_id?: string; draft_note?: string }>({
      method: 'POST',
      path: `/api/albums/${encodeURIComponent(aid)}/foreign-note`,
      body: { polish_llm: polishLlm },
    });
    return data;
  }

  async splitAlbums(pid: string): Promise<AlbumSummary[]> {
    const { data } = await this.call<AlbumSummary[] | { albums: AlbumSummary[] }>({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(pid)}/albums/split`,
      body: {},
    });
    return Array.isArray(data) ? data : (data?.albums ?? []);
  }

  async getAlbumValidation(aid: string): Promise<AlbumValidation> {
    const { data } = await this.call<AlbumValidation>({
      method: 'GET',
      path: `/api/albums/${encodeURIComponent(aid)}/validation`,
    });
    return data;
  }

  async getAlbumArt(aid: string): Promise<AlbumArtItem[]> {
    const { data } = await this.call<AlbumArtItem[] | { art: AlbumArtItem[]; items?: AlbumArtItem[] }>({
      method: 'GET',
      path: `/api/albums/${encodeURIComponent(aid)}/art`,
    });
    if (Array.isArray(data)) return data;
    return data?.art ?? data?.items ?? [];
  }

  async renderAlbumArt(aid: string, role: string): Promise<{ job_id?: string }> {
    const { data } = await this.call<{ job_id?: string }>({
      method: 'POST',
      path: `/api/albums/${encodeURIComponent(aid)}/art/${encodeURIComponent(role)}/render`,
      body: {},
    });
    return data;
  }

  async getExports(pid: string): Promise<ExportRecord[]> {
    const { data } = await this.call<ExportRecord[] | { exports: ExportRecord[] }>({
      method: 'GET',
      path: `/api/projects/${encodeURIComponent(pid)}/exports`,
    });
    return Array.isArray(data) ? data : (data?.exports ?? []);
  }

  async createExport(projectId: string, albumId: string): Promise<ExportRecord> {
    const { data } = await this.call<ExportRecord | { export: ExportRecord }>({
      method: 'POST',
      path: '/api/exports',
      headers: { 'idempotency-key': newIdempotencyKey() },
      body: {
        project_id: projectId,
        album_ids: [albumId],
        kind: 'wechat_album',
        override_qa: true,
        allow_incomplete_meta: true,
      },
    });
    return 'export' in data && data.export ? data.export : (data as ExportRecord);
  }

  async getExport(exportId: string): Promise<ExportRecord> {
    const { data } = await this.call<ExportRecord | { export: ExportRecord }>({
      method: 'GET',
      path: `/api/exports/${encodeURIComponent(exportId)}`,
    });
    return 'export' in data && data.export ? data.export : (data as ExportRecord);
  }

  async getSignedExportDownload(exportId: string): Promise<SignedDownloadResult> {
    const { data } = await this.call<SignedDownloadResult>({
      method: 'POST',
      path: `/api/bridge/exports/${encodeURIComponent(exportId)}/signed-download`,
      body: {},
    });
    return data;
  }
}
