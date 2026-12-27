import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LIMITS, type AgentThreadResolution } from '@sticker-foundry/protocol';
import { resolveStudioDir, type LiveStudioProcess } from './procGuard';
import { verifySchemaVersion } from './schemaGuard';
import type {
  IngestedAssetDto,
  StudioActiveJob,
  StudioAdapter,
  StudioArtReplyMatch,
  StudioAssetBytes,
  StudioCandidateReplyMatch,
  StudioDispatchRequest,
  StudioDispatchResponse,
  StudioEventRow,
  StudioExportZip,
  StudioRefReplyMatch,
} from './types';

function canonicalArtRole(role: string): string {
  if (role === 'tip') return 'reward_guide';
  if (role === 'thanks') return 'reward_thanks';
  return role;
}

interface StudioDbLike {
  schemaVersion: number;
  get(sql: string, params?: unknown[]): Record<string, unknown> | undefined;
  all(sql: string, params?: unknown[]): Record<string, unknown>[];
  run(sql: string, params?: unknown[]): unknown;
  close(): void;
}

interface StudioSchedulerLike {
  registerExecutor(...args: unknown[]): void;
  schedulePump(): void;
  pump(): Promise<void>;
  propagateDeps(jobId: string): unknown;
  maybeFinalizeBatch(batchId: string): unknown;
  cancelJob(jobId: string): Promise<unknown>;
  cancelBatch(batchId: string): Promise<unknown>;
  resumeGenLanes(): void;
  getStatus(): Record<string, unknown>;
  close(): void;
}

/**
 * Passive-mode scheduler wrapper verified against Studio's `server/jobs.mjs`:
 * - Immediately closes `rawScheduler` (clearing its 1500ms tickTimer) and NEVER registers executors.
 * - `schedulePump()` and `pump()` are strict no-ops (the live desktop runner executes jobs).
 * - `propagateDeps`, `maybeFinalizeBatch`, `cancelJob`, `cancelBatch`, `resumeGenLanes` remain DB-safe.
 * - `getStatus()` queries SQLite live `running` rows by lane.
 */
export function createPassiveSchedulerAdapter(rawScheduler: StudioSchedulerLike, db: StudioDbLike): StudioSchedulerLike {
  rawScheduler.close();

  return {
    registerExecutor() {
      throw new Error('PASSIVE_MODE_NO_EXECUTORS');
    },
    schedulePump() {},
    async pump() {},
    propagateDeps: (jobId: string) => rawScheduler.propagateDeps(jobId),
    maybeFinalizeBatch: (batchId: string) => rawScheduler.maybeFinalizeBatch(batchId),
    cancelJob: (jobId: string) => rawScheduler.cancelJob(jobId),
    cancelBatch: (batchId: string) => rawScheduler.cancelBatch(batchId),
    resumeGenLanes: () => rawScheduler.resumeGenLanes(),
    getStatus() {
      const running: Record<string, number> = { llm: 0, image: 0, video: 0, cpu: 0, io: 0 };
      const rows = db.all("SELECT lane, COUNT(*) AS c FROM jobs WHERE state = 'running' GROUP BY lane");
      for (const row of rows) {
        const lane = String(row.lane ?? '');
        if (Object.prototype.hasOwnProperty.call(running, lane)) {
          running[lane] = Number(row.c ?? 0);
        }
      }
      return {
        running,
        gen_paused: false,
        paused_reason: null,
        quota_halved: false,
      };
    },
    close() {
      rawScheduler.close();
    },
  };
}

export interface PassiveAdapterOptions {
  dataDir: string;
  studioBackendDir?: string;
  procScanFn?: (dataDir: string) => LiveStudioProcess;
}

export interface PassiveStudioHandle {
  adapter: StudioAdapter;
  studioDir: string;
  schemaVersion: number;
  mainMjsMtimeMs: number;
  liveProcess: LiveStudioProcess;
  loopbackPort: number;
}

async function importStudioModule<T = Record<string, any>>(studioDir: string, relPath: string): Promise<T> {
  const full = path.join(studioDir, relPath);
  return (await import(pathToFileURL(full).href)) as T;
}

/**
 * Mounts Sticker Foundry Studio in strict PASSIVE coexistence mode (§2.3, §2.4):
 * 1. Resolves canonical `studioDir` against live runner / `STUDIO_BACKEND_DIR` (fail closed on mismatch).
 * 2. Verifies `PRAGMA user_version` via read-only `DatabaseSync` BEFORE opening Studio DB (never migrates/backups).
 * 3. Creates closed SSE hub (0 timers, DB-only `emitState`) and `PassiveSchedulerAdapter` (0 timers, 0 executors).
 * 4. Registers ONLY the 8 allowlisted Studio route modules (omitting `feedback.mjs` and `imports.mjs`).
 * 5. Serves loopback `127.0.0.1:0` `createHttpKernel` with a 32-byte per-boot token and disabled `agentApiExec`.
 */
export async function createPassiveStudioAdapter(opts: PassiveAdapterOptions): Promise<PassiveStudioHandle> {
  const { studioDir, liveProcess } = resolveStudioDir(opts.studioBackendDir, opts.dataDir, opts.procScanFn);
  const { schemaVersion, mainMjsMtimeMs } = verifySchemaVersion(opts.dataDir, studioDir);

  const [
    configMod,
    dbMod,
    signerMod,
    sseMod,
    jobsMod,
    routerMod,
    kernelMod,
    casMod,
    pathsMod,
    albumsMod,
    exporterMod,
    regenPlannerMod,
    masterStudioMod,
    systemApi,
    projectsApi,
    masterApi,
    slotsApi,
    regenApi,
    arenaApi,
    jobsApi,
    publishApi,
  ] = await Promise.all([
    importStudioModule(studioDir, 'server/config.mjs'),
    importStudioModule(studioDir, 'server/db.mjs'),
    importStudioModule(studioDir, 'server/signer.mjs'),
    importStudioModule(studioDir, 'server/sse.mjs'),
    importStudioModule(studioDir, 'server/jobs.mjs'),
    importStudioModule(studioDir, 'server/router.mjs'),
    importStudioModule(studioDir, 'server/http_kernel.mjs'),
    importStudioModule(studioDir, 'server/cas.mjs'),
    importStudioModule(studioDir, 'server/paths.mjs'),
    importStudioModule(studioDir, 'server/wechat/albums.mjs'),
    importStudioModule(studioDir, 'server/wechat/exporter.mjs'),
    importStudioModule(studioDir, 'server/regen/planner_llm.mjs'),
    importStudioModule(studioDir, 'server/master/studio.mjs'),
    importStudioModule(studioDir, 'server/api/system.mjs'),
    importStudioModule(studioDir, 'server/api/projects.mjs'),
    importStudioModule(studioDir, 'server/api/master.mjs'),
    importStudioModule(studioDir, 'server/api/slots.mjs'),
    importStudioModule(studioDir, 'server/api/regen.mjs'),
    importStudioModule(studioDir, 'server/api/arena.mjs'),
    importStudioModule(studioDir, 'server/api/jobs.mjs'),
    importStudioModule(studioDir, 'server/api/publish.mjs'),
  ]);

  const startedAt = Date.now();
  const config = configMod.loadReadOnlyConfig(opts.dataDir);
  const db: StudioDbLike = dbMod.openDatabase(opts.dataDir);
  const signer = signerMod.createSigner(opts.dataDir);

  // Zero-timer closed SSE hub: `emitState()` still persists rows into SQLite `events`.
  const sse = sseMod.createSseHub(db);
  sse.close();

  // Zero-timer passive scheduler: NO executors, NO boot recovery, NO tickTimer.
  const rawScheduler: StudioSchedulerLike = jobsMod.createJobScheduler({
    dataDir: opts.dataDir,
    db,
    config,
    sse,
  });
  const scheduler = createPassiveSchedulerAdapter(rawScheduler, db);

  const albumService = albumsMod.createAlbumService({ dataDir: opts.dataDir, db });
  const exporterService = exporterMod.createExporterService({
    dataDir: opts.dataDir,
    db,
    config,
    sse,
    scheduler,
    albumService,
  });
  const regenPlanner = regenPlannerMod.createRegenPlanner({
    dataDir: opts.dataDir,
    db,
    config,
    sse,
    scheduler,
  });
  const masterStudio = masterStudioMod.createMasterStudio({
    dataDir: opts.dataDir,
    db,
    config,
    sse,
    signer,
    scheduler,
  });

  const router = routerMod.createRouter();
  const ctx = {
    dataDir: opts.dataDir,
    db,
    config,
    sse,
    signer,
    scheduler,
    albumService,
    exporterService,
    regenPlanner,
    masterStudio,
    startedAt,
  };

  // Register strictly the 8 allowlisted Studio route modules (omitting feedback.mjs & imports.mjs).
  systemApi.registerSystemRoutes(router, ctx);
  projectsApi.registerProjectRoutes(router, ctx);
  masterApi.registerMasterRoutes(router, ctx);
  slotsApi.registerSlotRoutes(router, ctx);
  regenApi.registerRegenRoutes(router, ctx);
  arenaApi.registerArenaRoutes(router, ctx);
  jobsApi.registerJobRoutes(router, ctx);
  publishApi.registerPublishRoutes(router, ctx);

  const perBootToken = randomBytes(32).toString('hex');
  const kernel = kernelMod.createHttpKernel({
    router,
    studioDir,
    config,
    token: perBootToken,
    devMode: false,
    agentApiExec: () => {
      throw new Error('AGENT_API_DISABLED');
    },
  });

  const server = http.createServer((req, res) => {
    kernel.handleRequest(req, res).then((handled: boolean) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not Found' } }));
      }
    }).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: false,
            error: { code: 'INTERNAL_ERROR', message: 'Internal Studio error' },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const loopbackBase = `http://127.0.0.1:${addr.port}`;

  const adapter: StudioAdapter = {
    mode: 'passive',
    schemaVersion,

    async dispatch(req: StudioDispatchRequest): Promise<StudioDispatchResponse> {
      const qs = req.query ? new URLSearchParams(req.query).toString() : '';
      const targetUrl = `${loopbackBase}${req.pathname}${qs ? `?${qs}` : ''}`;
      const headers: Record<string, string> = {
        'X-Sidecar-Token': perBootToken,
      };
      if (req.headers?.['idempotency-key']) {
        headers['idempotency-key'] = req.headers['idempotency-key'];
      }
      const hasBody = req.body !== undefined && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
      let bodyText: string | undefined;
      if (hasBody) {
        headers['content-type'] = 'application/json; charset=utf-8';
        bodyText = JSON.stringify(req.body);
      }

      const resp = await fetch(targetUrl, {
        method: req.method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });
      const text = await resp.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { ok: resp.ok, raw: text };
      }
      return {
        status: resp.status,
        body: parsed,
      };
    },

    async readAssetFile(projectId: string, sha256: string, kind?: string): Promise<StudioAssetBytes | null> {
      const row = kind
        ? db.get('SELECT * FROM assets WHERE project_id = ? AND sha256 = ? AND kind = ? LIMIT 1', [projectId, sha256, kind]) ??
          db.get('SELECT * FROM assets WHERE project_id = ? AND sha256 = ? LIMIT 1', [projectId, sha256])
        : db.get('SELECT * FROM assets WHERE project_id = ? AND sha256 = ? LIMIT 1', [projectId, sha256]);
      if (!row) return null;
      const fullPath = casMod.resolveAssetPath(opts.dataDir, row);
      const bytes: Buffer = await pathsMod.readFileNoFollow(fullPath, LIMITS.CAS_BLOB_MAX_BYTES);
      return {
        bytes,
        mime: String(row.mime || 'application/octet-stream'),
        sha256: String(row.sha256),
        filename: path.basename(fullPath),
      };
    },

    async ingestUploadedFile(projectId: string, tempFilePath: string, kind: 'ref' | 'master'): Promise<IngestedAssetDto> {
      const project = db.get('SELECT id FROM projects WHERE id = ?', [projectId]);
      if (!project) {
        throw Object.assign(new Error(`Project not found: ${projectId}`), { status: 404, code: 'NOT_FOUND' });
      }
      const asset = await casMod.ingestFileToCas({
        dataDir: opts.dataDir,
        db,
        projectId,
        srcPath: tempFilePath,
        kind,
        origin: 'upload',
      });
      return {
        id: String(asset.id),
        sha256: String(asset.sha256),
        mime: String(asset.mime),
        bytes: Number(asset.bytes),
        width: asset.width != null ? Number(asset.width) : null,
        height: asset.height != null ? Number(asset.height) : null,
        url: signer.signMediaUrl(projectId, asset.sha256, asset.kind),
      };
    },

    async resolveExportZip(exportId: string): Promise<StudioExportZip | null> {
      const exp = db.get('SELECT * FROM exports WHERE id = ?', [exportId]);
      if (!exp || exp.state !== 'ready' || !exp.zip_rel) return null;
      const exportsRoot = path.join(opts.dataDir, 'exports');
      const zipPath = pathsMod.resolveInside(exportsRoot, String(exp.zip_rel));
      const bytes: Buffer = await pathsMod.readFileNoFollow(zipPath, LIMITS.EXPORT_ZIP_MAX_BYTES);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {
        export_id: String(exp.id),
        filename: path.basename(zipPath),
        bytes,
        sha256,
      };
    },

    async resolveSlotAttachment(projectId: string, slotId: string, candidateId?: string): Promise<StudioAssetBytes | null> {
      const cand = candidateId
        ? db.get('SELECT * FROM candidates WHERE id = ? AND project_id = ?', [candidateId, projectId])
        : db.get(
            `SELECT c.* FROM slots s
             LEFT JOIN candidates c ON c.id = COALESCE(s.champion_id, (
               SELECT id FROM candidates WHERE slot_id = s.id AND status = 'ready' ORDER BY seq DESC LIMIT 1
             ))
             WHERE s.id = ? AND s.project_id = ?`,
            [slotId, projectId],
          );
      if (!cand) return null;
      const assetId = cand.gif240_asset_id ?? cand.gif480_asset_id ?? cand.thumb_asset_id ?? cand.nocap_asset_id;
      if (!assetId) return null;
      const asset = db.get('SELECT * FROM assets WHERE id = ? AND project_id = ?', [assetId, projectId]);
      if (!asset) return null;
      const fullPath = casMod.resolveAssetPath(opts.dataDir, asset);
      const bytes: Buffer = await pathsMod.readFileNoFollow(fullPath, LIMITS.EMAIL_ATTACHMENT_MAX_BYTES);
      return {
        bytes,
        mime: String(asset.mime || 'image/gif'),
        sha256: String(asset.sha256),
        filename: `slot_${slotId}${path.extname(fullPath) || '.gif'}`,
      };
    },

    async resolveMasterAttachment(projectId: string, targetRefId?: string): Promise<StudioAssetBytes | null> {
      const ref = targetRefId
        ? db.get('SELECT * FROM character_refs WHERE id = ? AND project_id = ?', [targetRefId, projectId])
        : db.get(
            `SELECT * FROM character_refs
             WHERE project_id = ? AND role = 'style_ref'
             ORDER BY sort_order ASC, created_at ASC LIMIT 1`,
            [projectId],
          ) ??
          db.get(
            `SELECT * FROM character_refs
             WHERE project_id = ? AND role IN ('master','master_alt')
             ORDER BY locked DESC, created_at DESC LIMIT 1`,
            [projectId],
          );
      if (!ref?.asset_id) return null;
      const asset = db.get('SELECT * FROM assets WHERE id = ? AND project_id = ?', [ref.asset_id, projectId]);
      if (!asset) return null;
      const fullPath = casMod.resolveAssetPath(opts.dataDir, asset);
      const bytes: Buffer = await pathsMod.readFileNoFollow(fullPath, LIMITS.EMAIL_ATTACHMENT_MAX_BYTES);
      return {
        bytes,
        mime: String(asset.mime || 'image/png'),
        sha256: String(asset.sha256),
        filename: `master_${String(ref.id)}${path.extname(fullPath) || '.png'}`,
      };
    },

    async resolveAlbumArtAttachment(projectId: string, albumId: string, artRole: string): Promise<StudioAssetBytes | null> {
      const role = canonicalArtRole(artRole);
      const asset = db.get(
        `SELECT a.* FROM album_art aa
         JOIN albums al ON al.id = aa.album_id
         JOIN assets a ON a.id = aa.asset_id
         WHERE aa.album_id = ? AND al.project_id = ? AND aa.role = ?
         LIMIT 1`,
        [albumId, projectId, role],
      );
      if (!asset) return null;
      const fullPath = casMod.resolveAssetPath(opts.dataDir, asset);
      const bytes: Buffer = await pathsMod.readFileNoFollow(fullPath, LIMITS.EMAIL_ATTACHMENT_MAX_BYTES);
      return {
        bytes,
        mime: String(asset.mime || 'image/png'),
        sha256: String(asset.sha256),
        filename: `art_${albumId}_${role}${path.extname(fullPath) || '.png'}`,
      };
    },

    async resolveSlotBaseCandidate(
      projectId: string,
      slotId: string,
      candidateId?: string,
    ): Promise<{ candidate_id: string | null; seq: number }> {
      const cand = candidateId
        ? db.get('SELECT id, seq FROM candidates WHERE id = ? AND project_id = ?', [candidateId, projectId])
        : db.get(
            `SELECT c.id, c.seq FROM slots s
             LEFT JOIN candidates c ON c.id = COALESCE(s.champion_id, (
               SELECT id FROM candidates WHERE slot_id = s.id AND status = 'ready' ORDER BY seq DESC LIMIT 1
             ))
             WHERE s.id = ? AND s.project_id = ?`,
            [slotId, projectId],
          );
      if (!cand?.id) return { candidate_id: null, seq: 0 };
      return { candidate_id: String(cand.id), seq: Number(cand.seq ?? 0) };
    },

    async getEventsBounds(): Promise<{ min_seq: number; max_seq: number }> {
      const row = db.get('SELECT COALESCE(MIN(seq), 0) AS min_seq, COALESCE(MAX(seq), 0) AS max_seq FROM events');
      return {
        min_seq: Number(row?.min_seq ?? 0),
        max_seq: Number(row?.max_seq ?? 0),
      };
    },

    async queryEventsSince(sinceSeq: number, limit: number): Promise<StudioEventRow[]> {
      const rows = db.all(
        'SELECT seq, ts, project_id, type, ref_id, payload_json FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?',
        [sinceSeq, limit],
      );
      return rows.map((r) => {
        let payload: unknown = {};
        try {
          payload = JSON.parse(String(r.payload_json || '{}'));
        } catch {
          payload = {};
        }
        return {
          seq: Number(r.seq),
          ts: Number(r.ts),
          project_id: r.project_id != null ? String(r.project_id) : null,
          type: String(r.type),
          ref_id: r.ref_id != null ? String(r.ref_id) : null,
          payload,
        };
      });
    },

    async queryActiveJobs(): Promise<StudioActiveJob[]> {
      const rows = db.all(
        "SELECT id, project_id, batch_id, slot_id, candidate_id, kind, state, progress FROM jobs WHERE state IN ('waiting','queued','running','gated')",
      );
      return rows.map((r) => ({
        id: String(r.id),
        project_id: String(r.project_id),
        batch_id: r.batch_id != null ? String(r.batch_id) : null,
        slot_id: r.slot_id != null ? String(r.slot_id) : null,
        candidate_id: r.candidate_id != null ? String(r.candidate_id) : null,
        kind: String(r.kind),
        state: String(r.state),
        progress: Number(r.progress ?? 0),
      }));
    },

    async findSlotReplyCandidate(
      projectId: string,
      slotId: string,
      baseSeq: number,
      sentAt: number,
    ): Promise<StudioCandidateReplyMatch | null> {
      const row = db.get(
        `SELECT * FROM candidates
         WHERE project_id = ? AND slot_id = ? AND status = 'ready' AND seq > ? AND created_at >= ?
         ORDER BY seq DESC LIMIT 1`,
        [projectId, slotId, baseSeq, sentAt],
      );
      if (!row) return null;
      const assetId = row.gif240_asset_id ?? row.gif480_asset_id ?? row.thumb_asset_id ?? row.nocap_asset_id;
      const asset = assetId ? db.get('SELECT sha256, kind FROM assets WHERE id = ?', [assetId]) : null;
      return {
        candidate_id: String(row.id),
        seq: Number(row.seq),
        label: String(row.label || `v${row.seq}`),
        created_at: Number(row.created_at),
        preview_url: asset ? signer.signMediaUrl(projectId, String(asset.sha256), String(asset.kind)) : null,
      };
    },

    async findMasterReplyRef(
      projectId: string,
      targetRefId: string | null,
      sentAt: number,
    ): Promise<StudioRefReplyMatch | null> {
      const row = targetRefId
        ? db.get(
            `SELECT * FROM character_refs
             WHERE project_id = ? AND role IN ('master','master_alt') AND (parent_ref_id = ? OR created_at > ?)
             ORDER BY created_at DESC LIMIT 1`,
            [projectId, targetRefId, sentAt],
          )
        : db.get(
            `SELECT * FROM character_refs
             WHERE project_id = ? AND role IN ('master','master_alt') AND created_at > ?
             ORDER BY created_at DESC LIMIT 1`,
            [projectId, sentAt],
          );
      if (!row || (targetRefId && String(row.id) === targetRefId)) return null;
      const asset = row.asset_id ? db.get('SELECT sha256, kind FROM assets WHERE id = ?', [row.asset_id]) : null;
      return {
        ref_id: String(row.id),
        label: String(row.label || 'Refined Master'),
        created_at: Number(row.created_at),
        preview_url: asset ? signer.signMediaUrl(projectId, String(asset.sha256), String(asset.kind)) : null,
      };
    },

    async findArtReply(
      projectId: string,
      albumId: string,
      artRole: string,
      sentAt: number,
    ): Promise<StudioArtReplyMatch | null> {
      const role = canonicalArtRole(artRole);
      const row = db.get(
        `SELECT aa.created_at, a.sha256
         FROM album_art aa
         JOIN albums al ON al.id = aa.album_id
         JOIN assets a ON a.id = aa.asset_id
         WHERE aa.album_id = ? AND al.project_id = ? AND aa.role = ? AND aa.created_at > ?
         LIMIT 1`,
        [albumId, projectId, role, sentAt],
      );
      if (!row) return null;
      return {
        updated_at: Number(row.created_at),
        preview_url: signer.signMediaUrl(projectId, String(row.sha256), 'static_art'),
      };
    },

    async resolveSlotThreadCandidateState(
      projectId: string,
      slotId: string,
      candidateId: string,
    ): Promise<AgentThreadResolution> {
      const slot = db.get('SELECT id, champion_id FROM slots WHERE id = ? AND project_id = ?', [slotId, projectId]);
      if (!slot) return 'missing';
      const cand = db.get(
        'SELECT id, seq, status FROM candidates WHERE id = ? AND slot_id = ? AND project_id = ?',
        [candidateId, slotId, projectId],
      );
      if (!cand) return 'missing';
      const champId = slot.champion_id != null ? String(slot.champion_id) : null;
      if (champId && champId === String(cand.id)) return 'adopted';
      const candStatus = String(cand.status || '').trim().toLowerCase();
      if (candStatus !== 'ready') return 'resolved';
      if (champId) {
        const champ = db.get('SELECT seq FROM candidates WHERE id = ?', [champId]);
        if (champ && Number(champ.seq) >= Number(cand.seq)) {
          return 'resolved';
        }
        const pkRows = db.all(
          'SELECT contenders_json, winner_id, prev_champ_id FROM pk_matches WHERE slot_id = ? AND undone = 0 ORDER BY created_at DESC',
          [slotId],
        );
        for (const r of pkRows) {
          if (String(r.winner_id || '') === champId && String(r.prev_champ_id || '') === candidateId) {
            return 'resolved';
          }
          try {
            const list = JSON.parse(String(r.contenders_json || '[]'));
            if (Array.isArray(list) && list.includes(candidateId) && list.includes(champId)) {
              return 'resolved';
            }
          } catch {
            /* ignore malformed contenders_json */
          }
        }
      }
      return 'pending_adoption';
    },

    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      scheduler.close();
      sse.close();
      db.close();
    },
  };

  return {
    adapter,
    studioDir,
    schemaVersion,
    mainMjsMtimeMs,
    liveProcess,
    loopbackPort: addr.port,
  };
}
