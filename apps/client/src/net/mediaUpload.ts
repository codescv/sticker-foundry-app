import { httpMediaSignPut, type StudioApiClient } from './api';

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
  });

  return { refId: ref.id, url: ref.url || asset.url };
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
