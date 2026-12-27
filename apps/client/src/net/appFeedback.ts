/**
 * Pure helpers, Capacitor Preferences email persistence, and image attachment reading
 * for Settings "App Feedback" (routes to the Vibe Coding / Agent email dispatcher).
 *
 * Uses `appPrefs` (SharedPreferences on Android, in-memory Map on Web) — zero Web Storage writes.
 */
import {
  buildMailtoUrl,
  isValidEmail,
  type FeedbackAttachment,
  type OfflineFeedbackEmail,
} from '../native/feedback';
import { appPrefs, PREF_KEYS } from '../native/preferences';

export const APP_FEEDBACK_EMAIL_PLACEHOLDER = 'agent@example.com';
export const APP_FEEDBACK_PROJECT_ALIAS = 'sticker-foundry';
export const APP_FEEDBACK_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface AppFeedbackEmailInput {
  readonly email: string;
  readonly summary: string;
  readonly details?: string;
  readonly version: string;
  readonly platform?: string;
  readonly os?: string;
  readonly attachmentName?: string;
  readonly includeLogs?: boolean;
  readonly defaultSummary?: string;
}

export interface ComposedAppFeedbackEmail extends OfflineFeedbackEmail {
  readonly mailtoUrl: string;
}

export function isValidFeedbackEmail(raw: string): boolean {
  return isValidEmail(raw);
}

export async function readAppFeedbackEmail(): Promise<string> {
  try {
    const raw = await appPrefs.get(PREF_KEYS.APP_FEEDBACK_EMAIL);
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

export async function writeAppFeedbackEmail(email: string): Promise<string> {
  const trimmed = email.trim();
  try {
    if (trimmed === '') {
      await appPrefs.remove(PREF_KEYS.APP_FEEDBACK_EMAIL);
    } else {
      await appPrefs.set(PREF_KEYS.APP_FEEDBACK_EMAIL, trimmed);
    }
  } catch {
    // Ignore restricted preference contexts.
  }
  return trimmed;
}

/** Strip path separators and control characters from an attachment file name. */
export function sanitizeAttachmentName(name?: string): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  let out = '';
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : base[i]!;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Derive a single-line summary from `summary`, falling back to `details` or `defaultSummary`. */
export function deriveFeedbackSummary(summary: string, details?: string, defaultSummary = 'App Feedback'): string {
  const inlineSummary = summary.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (inlineSummary.length > 0) return inlineSummary;
  const firstDetailLine = (details ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[\r\n\t]+/g, ' ').trim())
    .find((line) => line.length > 0);
  if (firstDetailLine) {
    return firstDetailLine.length > 60 ? `${firstDetailLine.slice(0, 60)}\u2026` : firstDetailLine;
  }
  return defaultSummary.replace(/[\r\n\t]+/g, ' ').trim() || 'App Feedback';
}

function normalizeVersion(version: string): string {
  return version.trim().replace(/^[vV]/, '') || '0.0.0';
}

/** Format the `sticker-foundry: [vX.Y.Z] <summary>` email subject routed by the email dispatcher. */
export function buildAppFeedbackSubject(
  summary: string,
  version: string,
  details?: string,
  defaultSummary = 'App Feedback',
): string {
  const ver = normalizeVersion(version);
  const cleanSummary = deriveFeedbackSummary(summary, details, defaultSummary);
  return `${APP_FEEDBACK_PROJECT_ALIAS}: [v${ver}] ${cleanSummary}`;
}

/** Build the plain-text email body with user feedback and compact version/platform diagnostics. */
export function buildAppFeedbackBody(input: Omit<AppFeedbackEmailInput, 'email'>): string {
  const ver = normalizeVersion(input.version);
  const cleanSummary = deriveFeedbackSummary(input.summary, input.details, input.defaultSummary);
  const cleanDetails = (input.details ?? '').trim();
  const sections: string[] = [];
  if (cleanDetails.length > 0 && cleanDetails !== cleanSummary) {
    if (input.summary.trim().length > 0) {
      sections.push(cleanSummary, '', cleanDetails);
    } else {
      sections.push(cleanDetails);
    }
  } else {
    sections.push(cleanSummary);
  }
  const metaLines = [`Project: ${APP_FEEDBACK_PROJECT_ALIAS}`, `App: Sticker Foundry v${ver}`];
  const envParts = [input.platform?.trim(), input.os?.trim()].filter(Boolean);
  if (envParts.length > 0) metaLines.push(`Platform: ${envParts.join(' · ')}`);
  const attachmentName = sanitizeAttachmentName(input.attachmentName);
  if (attachmentName) metaLines.push(`Attachment: ${attachmentName}`);
  if (input.includeLogs) metaLines.push('Diagnostic Logs: recent ~10 min attached');
  sections.push('', '---', ...metaLines);
  return sections.join('\n');
}

/** Compose recipient, subject, body, and `mailto:` URL (plus optional image) for one feedback email. */
export function buildAppFeedbackEmail(
  input: AppFeedbackEmailInput,
  attachment?: FeedbackAttachment,
): ComposedAppFeedbackEmail {
  const trimmedEmail = input.email.trim();
  if (!isValidFeedbackEmail(trimmedEmail)) {
    throw new Error('Invalid app feedback email address');
  }
  const includeLogs = input.includeLogs ?? true;
  const effectiveSummary = deriveFeedbackSummary(input.summary, input.details, input.defaultSummary);
  const subject = buildAppFeedbackSubject(effectiveSummary, input.version, input.details, input.defaultSummary);
  const body = buildAppFeedbackBody({
    ...input,
    summary: effectiveSummary,
    includeLogs,
    attachmentName: input.attachmentName ?? attachment?.name,
  });
  const mailtoUrl = buildMailtoUrl(trimmedEmail, subject, body);
  return attachment
    ? { email: trimmedEmail, subject, body, mailtoUrl, attachment, includeLogs }
    : { email: trimmedEmail, subject, body, mailtoUrl, includeLogs };
}

/** Read a picked image `File` into `{ name, mimeType, base64 }` (Base64 without the `data:` prefix). */
export function readAppFeedbackAttachment(file: File): Promise<FeedbackAttachment> {
  if (file.type && !file.type.startsWith('image/')) {
    return Promise.reject(new Error('Unsupported image type'));
  }
  if (file.size > APP_FEEDBACK_MAX_IMAGE_BYTES) {
    return Promise.reject(new Error('Image exceeds 10 MB limit'));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      const base64 = comma >= 0 ? result.slice(comma + 1) : result;
      resolve({
        name: sanitizeAttachmentName(file.name) || 'feedback-image',
        mimeType: file.type || 'image/*',
        base64,
      });
    };
    reader.readAsDataURL(file);
  });
}
