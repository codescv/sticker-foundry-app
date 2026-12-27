import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CancelAgentThreadsReqSchema,
  CLIENT_UPLOAD_OBJECT_RE,
  FromMediaReqSchema,
  LIMITS,
  type AgentThreadDto,
} from '@sticker-foundry/protocol';
import type { EmailSender } from './email/sender';
import type { ThreadStore } from './email/threads';
import type { MediaSignerClient } from './media/hydrator';
import type { BridgeRouteContext, BridgeRouteHandler } from './rpc/dispatcher';
import type { StudioAdapter } from './studio/types';

const FROM_MEDIA_PATH_RE = /^\/api\/bridge\/projects\/([A-Za-z0-9_-]{1,64})\/assets\/from-media$/;
const EXPORT_DOWNLOAD_PATH_RE = /^\/api\/bridge\/exports\/([A-Za-z0-9_-]{1,64})\/signed-download$/;

function sniffUploadImageMagic(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export interface BridgeRoutesDeps {
  studio: StudioAdapter;
  threads: ThreadStore;
  emailSender: EmailSender;
  signer: MediaSignerClient;
  bridgeVersion: string;
  agentEmail?: string;
  isRunnerAlive: () => boolean;
  isRelayConnected: () => boolean;
  paidCapHourly: number;
  getPaidCallsLastHour: () => number;
  startedAtMs: number;
}

/**
 * Reconcile pending email threads against Studio DB/adapter to detect new Agent replies.
 */
export async function reconcilePendingThreads(
  studio: StudioAdapter,
  threads: ThreadStore,
): Promise<AgentThreadDto[]> {
  const newlyReplied: AgentThreadDto[] = [];
  for (const t of threads.listPending()) {
    if (t.scope === 'slot' && t.slot_id) {
      const match = await studio.findSlotReplyCandidate(t.project_id, t.slot_id, t.base_seq, t.sent_at);
      if (match) {
        const updated = threads.markReplied(t.id, {
          replied_at: match.created_at,
          new_candidate_id: match.candidate_id,
          new_seq: match.seq,
          new_label: match.label,
          preview_url: match.preview_url,
        });
        if (updated) newlyReplied.push(updated);
      }
    } else if (t.scope === 'master') {
      const match = await studio.findMasterReplyRef(t.project_id, t.target_ref_id ?? null, t.sent_at);
      if (match) {
        const updated = threads.markReplied(t.id, {
          replied_at: match.created_at,
          new_ref_id: match.ref_id,
          new_label: match.label,
          preview_url: match.preview_url,
        });
        if (updated) newlyReplied.push(updated);
      }
    } else if (t.scope === 'art' && t.album_id && t.art_role) {
      const match = await studio.findArtReply(t.project_id, t.album_id, t.art_role, t.sent_at);
      if (match) {
        const updated = threads.markReplied(t.id, {
          replied_at: match.updated_at,
          new_label: t.art_role,
          preview_url: match.preview_url,
        });
        if (updated) newlyReplied.push(updated);
      }
    }
  }
  return newlyReplied;
}

/**
 * Implements the 6 allowlisted `/api/bridge/*` routes:
 * 1. `GET /api/bridge/config`
 * 2. `GET /api/bridge/status`
 * 3. `POST /api/bridge/projects/:pid/assets/from-media`
 * 4. `POST /api/bridge/agent-email`
 * 5. `GET /api/bridge/agent-threads`
 * 6. `POST /api/bridge/exports/:id/signed-download`
 */
export function createBridgeRoutes(deps: BridgeRoutesDeps): BridgeRouteHandler {
  return async (ctx: BridgeRouteContext): Promise<{ status: number; body: unknown }> => {
    if (ctx.method === 'GET' && ctx.pathname === '/api/bridge/config') {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            // Host rear-Agent email is strictly internal to the bridge and never exposed to clients.
            agent_email: null,
            email_relay_enabled: deps.emailSender.isEnabled,
            mode: deps.studio.mode,
            runner_alive: deps.isRunnerAlive(),
            bridge_version: deps.bridgeVersion,
          },
        },
      };
    }

    if (ctx.method === 'GET' && ctx.pathname === '/api/bridge/status') {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            mode: deps.studio.mode,
            runner_alive: deps.isRunnerAlive(),
            bridge_version: deps.bridgeVersion,
            relay_connected: deps.isRelayConnected(),
            schema_version: deps.studio.schemaVersion,
            uptime_s: Number(((Date.now() - deps.startedAtMs) / 1000).toFixed(1)),
            paid_cap_hourly: deps.paidCapHourly,
            paid_calls_last_hour: deps.getPaidCallsLastHour(),
          },
        },
      };
    }

    if (ctx.method === 'POST' && ctx.pathname === '/api/bridge/agent-email') {
      return deps.emailSender.send(ctx.deviceId, ctx.body);
    }

    if (ctx.method === 'GET' && ctx.pathname === '/api/bridge/agent-threads') {
      await reconcilePendingThreads(deps.studio, deps.threads);
      const pid = ctx.query.pid || undefined;
      const rawThreads = deps.threads.list(pid);
      const threads = deps.studio.resolveSlotThreadCandidateState
        ? await Promise.all(
            rawThreads.map(async (th) => {
              if (th.scope === 'slot' && th.status === 'replied' && th.slot_id && th.new_candidate_id) {
                const resolution = await deps.studio.resolveSlotThreadCandidateState!(
                  th.project_id,
                  th.slot_id,
                  th.new_candidate_id,
                );
                return { ...th, resolution };
              }
              return th;
            }),
          )
        : rawThreads;
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            threads,
          },
        },
      };
    }

    if (ctx.method === 'POST' && ctx.pathname === '/api/bridge/agent-threads/cancel') {
      const parsed = CancelAgentThreadsReqSchema.safeParse(ctx.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            ok: false,
            error: {
              code: 'BAD_REQUEST',
              message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            },
          },
        };
      }
      const cancelledIds = deps.threads.cancelPending({
        projectId: parsed.data.project_id,
        scope: parsed.data.scope,
        threadIds: parsed.data.thread_ids,
        slotIds: parsed.data.slot_ids,
      });
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            cancelled_count: cancelledIds.length,
            cancelled_ids: cancelledIds,
          },
        },
      };
    }

    const fromMediaMatch = FROM_MEDIA_PATH_RE.exec(ctx.pathname);
    if (ctx.method === 'POST' && fromMediaMatch) {
      const pid = fromMediaMatch[1];
      const parsed = FromMediaReqSchema.safeParse(ctx.body);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            ok: false,
            error: {
              code: 'BAD_REQUEST',
              message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            },
          },
        };
      }
      const { object, kind } = parsed.data;
      if (!CLIENT_UPLOAD_OBJECT_RE.test(object)) {
        return {
          status: 400,
          body: { ok: false, error: { code: 'BAD_REQUEST', message: 'object must be under media/uploads/' } },
        };
      }

      const signed = await deps.signer.signGet(object);
      const resp = await fetch(signed.url);
      if (!resp.ok) {
        return {
          status: 404,
          body: { ok: false, error: { code: 'NOT_FOUND', message: `Uploaded media object not found (${resp.status})` } },
        };
      }

      const declared = Number(resp.headers.get('content-length') ?? NaN);
      if (Number.isFinite(declared) && declared > LIMITS.CLIENT_MEDIA_MAX_BYTES) {
        return {
          status: 413,
          body: { ok: false, error: { code: 'TOO_LARGE', message: 'Uploaded media exceeds 25 MiB cap' } },
        };
      }

      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-ingest-'));
      await fsp.chmod(tmpDir, 0o700);
      const tmpPath = path.join(tmpDir, 'upload.bin');
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        if (resp.body) {
          const reader = resp.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > LIMITS.CLIENT_MEDIA_MAX_BYTES) {
              await reader.cancel().catch(() => undefined);
              return {
                status: 413,
                body: { ok: false, error: { code: 'TOO_LARGE', message: 'Uploaded media exceeds 25 MiB cap' } },
              };
            }
            chunks.push(Buffer.from(value));
          }
        }
        const buf = Buffer.concat(chunks);
        const sniffed = sniffUploadImageMagic(buf);
        if (!sniffed) {
          return {
            status: 415,
            body: { ok: false, error: { code: 'UNSUPPORTED_MEDIA', message: 'Uploaded file is not a valid PNG, JPEG, or WebP image' } },
          };
        }
        await fsp.writeFile(tmpPath, buf, { mode: 0o600 });
        const ingested = await deps.studio.ingestUploadedFile(pid, tmpPath, kind);
        return {
          status: 201,
          body: { ok: true, data: ingested },
        };
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const exportMatch = EXPORT_DOWNLOAD_PATH_RE.exec(ctx.pathname);
    if (ctx.method === 'POST' && exportMatch) {
      const exportId = exportMatch[1];
      const zip = await deps.studio.resolveExportZip(exportId);
      if (!zip) {
        return {
          status: 404,
          body: { ok: false, error: { code: 'NOT_FOUND', message: `Ready export ZIP not found: ${exportId}` } },
        };
      }
      if (zip.bytes.length > LIMITS.EXPORT_ZIP_MAX_BYTES) {
        return {
          status: 413,
          body: { ok: false, error: { code: 'TOO_LARGE', message: 'Export ZIP exceeds 100 MiB cap' } },
        };
      }

      const ticket = await deps.signer.signPut({
        purpose: 'export_zip',
        sha256: zip.sha256,
        mime: 'application/zip',
        bytes: zip.bytes.length,
        filename: zip.filename,
      });

      if (!ticket.already_exists) {
        if (!ticket.put_url) {
          return {
            status: 500,
            body: { ok: false, error: { code: 'INTERNAL', message: 'Relay did not return put_url for export ZIP' } },
          };
        }
        const putResp = await fetch(ticket.put_url, {
          method: 'PUT',
          headers: {
            ...(ticket.headers ?? {}),
            'Content-Type': 'application/zip',
          },
          body: new Uint8Array(zip.bytes),
        });
        if (!putResp.ok) {
          return {
            status: 502,
            body: { ok: false, error: { code: 'INTERNAL', message: `Failed to upload export ZIP (${putResp.status})` } },
          };
        }
      }

      let downloadUrl = ticket.get_url;
      let expiresAt = ticket.get_expires_at;
      if (!downloadUrl || !expiresAt) {
        const signed = await deps.signer.signGet(ticket.object);
        downloadUrl = signed.url;
        expiresAt = signed.expires_at;
      }

      return {
        status: 200,
        body: {
          ok: true,
          data: {
            export_id: zip.export_id,
            filename: zip.filename,
            bytes: zip.bytes.length,
            sha256: zip.sha256,
            download_url: downloadUrl,
            expires_at: expiresAt,
          },
        },
      };
    }

    return {
      status: 404,
      body: { ok: false, error: { code: 'NOT_FOUND', message: `Unknown bridge route: ${ctx.pathname}` } },
    };
  };
}
