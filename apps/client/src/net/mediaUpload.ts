import { ApiError, httpMediaSignPut, type StudioApiClient } from './api';
import type { CharacterRef } from './types';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);

function resolveMime(file: File): string {
  const raw = (file.type || '').toLowerCase();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_IMAGE_MIMES.has(raw)) return raw;
  const ext = file.name.split('.').pop()?.toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'heic' || ext === 'heif') return 'image/heic';
  return 'image/jpeg';
}

export async function uploadSignedMedia(options: {
  relayOrigin: string;
  deviceToken: string;
  file: File;
  purpose: 'ref' | 'annotation';
  projectId?: string;
}): Promise<{ object: string; getUrl?: string }> {
  const { relayOrigin, deviceToken, file, purpose, projectId } = options;
  if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`Upload file size invalid (${file.size} bytes)`);
  }
  const mime = resolveMime(file);
  const signed = await httpMediaSignPut(relayOrigin, deviceToken, {
    purpose,
    mime,
    bytes: file.size,
    ...(projectId ? { project_id: projectId } : {}),
    filename: file.name.slice(0, 80),
  });

  if (!signed.already_exists) {
    if (!signed.put_url) {
      throw new Error('sign-put did not return put_url');
    }
    const headers: Record<string, string> = {
      'Content-Type': mime,
      ...(signed.headers ?? {}),
    };
    const putRes = await fetch(signed.put_url, {
      method: 'PUT',
      credentials: 'omit',
      headers,
      body: file,
    });
    if (!putRes.ok) {
      throw new Error(`Direct media PUT failed (${putRes.status})`);
    }
  }

  return {
    object: signed.object,
    getUrl: signed.get_url,
  };
}

export async function uploadReferencePhotoToProject(options: {
  relayOrigin: string;
  deviceToken: string;
  api: StudioApiClient;
  projectId: string;
  file: File;
  label?: string;
  note?: string;
  aspects?: string[];
}): Promise<{ refId: string; url: string }> {
  const uploaded = await uploadSignedMedia({
    relayOrigin: options.relayOrigin,
    deviceToken: options.deviceToken,
    file: options.file,
    purpose: 'ref',
    projectId: options.projectId,
  });

  const asset = await options.api.ingestAssetFromMedia(options.projectId, {
    object: uploaded.object,
    kind: 'ref',
  });

  const ref = await options.api.addProjectRef(options.projectId, {
    asset_id: asset.id,
    sha256: asset.sha256,
    role: 'style_ref',
    label: options.label || options.file.name.slice(0, 32),
    ...(options.note !== undefined ? { note: options.note } : {}),
    ...(options.aspects ? { aspects: options.aspects } : {}),
  });

  return { refId: ref.id, url: ref.url || asset.url };
}

function extractDuplicateRefId(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const obj = body as Record<string, unknown>;
  const direct = obj.ref_id;
  if (typeof direct === 'string') return direct;
  const details = obj.details as Record<string, unknown> | undefined;
  if (details && typeof details.ref_id === 'string') return details.ref_id;
  const errObj = obj.error as Record<string, unknown> | undefined;
  const errDetails = errObj?.details as Record<string, unknown> | undefined;
  if (errDetails && typeof errDetails.ref_id === 'string') return errDetails.ref_id;
  return null;
}

function extractStaleOrderIds(body: unknown): string[] | null {
  if (!body || typeof body !== 'object') return null;
  const obj = body as Record<string, unknown>;
  const details = (obj.error as Record<string, unknown> | undefined)?.details ?? obj.details;
  if (details && typeof details === 'object') {
    const ids = (details as Record<string, unknown>).ids;
    if (Array.isArray(ids)) return ids.map(String);
  }
  return null;
}

async function bestEffortReorder(
  api: StudioApiClient,
  projectId: string,
  orderedIds: string[],
  insertedId: string,
  desiredIndex: number,
): Promise<void> {
  if (orderedIds.length <= 1) return;
  try {
    await api.reorderProjectRefs(projectId, orderedIds);
  } catch (err) {
    if (err instanceof ApiError && err.code.toUpperCase() === 'STALE_ORDER') {
      const current = extractStaleOrderIds(err.body);
      if (current && current.includes(insertedId) && current.length > 1) {
        const without = current.filter((id) => id !== insertedId);
        const clampedIdx = Math.max(0, Math.min(without.length, desiredIndex));
        without.splice(clampedIdx, 0, insertedId);
        await api.reorderProjectRefs(projectId, without).catch(() => undefined);
      }
    }
  }
}

/**
 * Replaces an existing style reference's image with a cropped/edited file while preserving its
 * label, note, aspects, `use` flag, and position in the reference strip.
 * Uploads & ingests the new asset BEFORE touching the old reference so network errors never lose data;
 * when at `max_refs` (`REF_LIMIT`), rolls back the original reference if re-insertion fails.
 */
export async function replaceReferencePhotoInProject(options: {
  relayOrigin: string;
  deviceToken: string;
  api: StudioApiClient;
  projectId: string;
  existingRef: CharacterRef;
  currentRefIds: string[];
  file: File;
  label?: string;
  note?: string;
}): Promise<{ ref: CharacterRef; replaced: boolean }> {
  const uploaded = await uploadSignedMedia({
    relayOrigin: options.relayOrigin,
    deviceToken: options.deviceToken,
    file: options.file,
    purpose: 'ref',
    projectId: options.projectId,
  });

  const asset = await options.api.ingestAssetFromMedia(options.projectId, {
    object: uploaded.object,
    kind: 'ref',
  });

  const nextLabel = (options.label ?? options.existingRef.label ?? options.file.name).trim().slice(0, 80);
  const nextNote = (options.note ?? options.existingRef.note ?? '').trim().slice(0, 600);
  const aspects = Array.isArray(options.existingRef.meta?.aspects) ? options.existingRef.meta?.aspects : undefined;

  // Short-circuit self-duplicate before attempting add/delete (critical when at 12/12 REF_LIMIT).
  if (options.existingRef.asset_id && asset.id === options.existingRef.asset_id) {
    const patched = await options.api.patchProjectRef(options.projectId, options.existingRef.id, {
      ...(nextLabel ? { label: nextLabel } : {}),
      note: nextNote,
    });
    return { ref: patched, replaced: false };
  }

  const createPayload = {
    asset_id: asset.id,
    sha256: asset.sha256,
    role: 'style_ref' as const,
    ...(nextLabel ? { label: nextLabel } : {}),
    note: nextNote,
    ...(aspects ? { aspects } : {}),
  };

  const originalIndex = Math.max(0, options.currentRefIds.indexOf(options.existingRef.id));

  let created: CharacterRef;
  let oldDeleted = false;
  try {
    created = await options.api.addProjectRef(options.projectId, createPayload);
  } catch (err) {
    if (err instanceof ApiError && err.code.toUpperCase() === 'REF_DUPLICATE') {
      const dupId = extractDuplicateRefId(err.body);
      if (dupId === options.existingRef.id) {
        const patched = await options.api.patchProjectRef(options.projectId, options.existingRef.id, {
          ...(nextLabel ? { label: nextLabel } : {}),
          note: nextNote,
        });
        return { ref: patched, replaced: false };
      }
      throw err;
    }
    if (err instanceof ApiError && err.code.toUpperCase() === 'REF_LIMIT') {
      // Asset is already safely stored in CAS; remove old ref to free slot, then bind the new ref.
      await options.api.deleteProjectRef(options.projectId, options.existingRef.id);
      oldDeleted = true;
      try {
        created = await options.api.addProjectRef(options.projectId, createPayload);
      } catch (retryErr) {
        // Roll back original reference best-effort so the user never loses their original ref on retry failure.
        if (options.existingRef.asset_id) {
          try {
            const restored = await options.api.addProjectRef(options.projectId, {
              asset_id: options.existingRef.asset_id,
              role: 'style_ref',
              ...(options.existingRef.label ? { label: options.existingRef.label } : {}),
              note: options.existingRef.note ?? '',
              ...(aspects ? { aspects } : {}),
            });
            if (options.existingRef.meta?.use === false) {
              await options.api.patchProjectRef(options.projectId, restored.id, { use: false }).catch(() => undefined);
            }
            const rollbackOrder = options.currentRefIds.map((id) =>
              id === options.existingRef.id ? restored.id : id,
            );
            await bestEffortReorder(options.api, options.projectId, rollbackOrder, restored.id, originalIndex);
          } catch {
            // Rollback failed; rethrow original retry error.
          }
        }
        throw retryErr;
      }
    } else {
      throw err;
    }
  }

  if (options.existingRef.meta?.use === false) {
    const patchedUse = await options.api
      .patchProjectRef(options.projectId, created.id, { use: false })
      .catch(() => null);
    if (patchedUse) {
      created = patchedUse;
    }
  }

  if (!oldDeleted) {
    try {
      await options.api.deleteProjectRef(options.projectId, options.existingRef.id);
    } catch (delErr) {
      // If another client already removed the old ref while we were uploading, replacement still succeeded.
      if (!(delErr instanceof ApiError && (delErr.status === 404 || delErr.code.toUpperCase() === 'NOT_FOUND'))) {
        throw delErr;
      }
    }
  }

  const nextOrder: string[] = [];
  const seen = new Set<string>();
  for (const id of options.currentRefIds) {
    const mapped = id === options.existingRef.id ? created.id : id;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      nextOrder.push(mapped);
    }
  }
  if (!seen.has(created.id)) {
    nextOrder.push(created.id);
  }
  await bestEffortReorder(options.api, options.projectId, nextOrder, created.id, originalIndex);

  return { ref: created, replaced: true };
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('File read failed'));
    reader.readAsDataURL(file);
  });
}
