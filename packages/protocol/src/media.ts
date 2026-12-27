import { z } from 'zod';
import { OBJECT_RE } from './constants';

export const CLIENT_UPLOAD_MIMES: Readonly<Record<string, string>> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/heic': 'heic',
});

export const CAS_ALLOWED_MIMES: Readonly<Record<string, string>> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'application/json': 'json',
  'application/octet-stream': 'bin',
});

export const EXPORT_ALLOWED_MIMES: Readonly<Record<string, string>> = Object.freeze({
  'application/zip': 'zip',
});

export const MediaPurposeSchema = z.enum(['ref', 'annotation', 'cas_blob', 'export_zip']);
export type MediaPurpose = z.infer<typeof MediaPurposeSchema>;

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const PROJECT_ID_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const MediaSignPutReqSchema = z.object({
  purpose: MediaPurposeSchema,
  mime: z.string().min(3).max(128),
  bytes: z.number().int().positive(),
  project_id: z.string().regex(PROJECT_ID_SEGMENT_RE).optional(),
  sha256: z.string().regex(SHA256_HEX_RE).optional(),
  filename: z.string().max(160).optional(),
});
export type MediaSignPutReq = z.infer<typeof MediaSignPutReqSchema>;

export const MediaSignPutResSchema = z.object({
  object: z.string().regex(OBJECT_RE),
  already_exists: z.boolean(),
  put_url: z.string().url().optional(),
  headers: z.record(z.string()).optional(),
  expires_at: z.number().int().positive().optional(),
  get_url: z.string().url().optional(),
  get_expires_at: z.number().int().positive().optional(),
});
export type MediaSignPutRes = z.infer<typeof MediaSignPutResSchema>;

export const MediaSignGetReqSchema = z.object({
  object: z.string().regex(OBJECT_RE),
});
export type MediaSignGetReq = z.infer<typeof MediaSignGetReqSchema>;

export const MediaSignGetResSchema = z.object({
  object: z.string().regex(OBJECT_RE),
  url: z.string().url(),
  expires_at: z.number().int().positive(),
});
export type MediaSignGetRes = z.infer<typeof MediaSignGetResSchema>;
