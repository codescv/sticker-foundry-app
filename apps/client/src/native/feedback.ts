import { registerPlugin } from '@capacitor/core';
import { isNative } from './platform';

export interface FeedbackAttachment {
  name: string;
  mimeType: string;
  base64: string;
}

export interface OfflineFeedbackEmail {
  email: string;
  subject: string;
  body: string;
  attachment?: FeedbackAttachment;
  includeLogs?: boolean;
  webLogText?: string;
}

export interface SendFeedbackEmailOptions {
  email: string;
  subject: string;
  body: string;
  fileName?: string;
  mimeType?: string;
  base64?: string;
  includeLogs?: boolean;
  webLogText?: string;
}

export interface SendFeedbackEmailResult {
  ok: boolean;
  mode?: 'email' | 'chooser' | 'share' | 'mailto' | 'cancelled';
  copiedRecipient?: boolean;
  attachmentDropped?: boolean;
}

export interface StickerFoundryFeedbackPlugin {
  sendFeedbackEmail(options: SendFeedbackEmailOptions): Promise<SendFeedbackEmailResult | void>;
}

export const NativeFeedback = registerPlugin<StickerFoundryFeedbackPlugin>('StickerFoundryFeedback');

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export function isValidEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254 || trimmed.startsWith('-')) return false;
  return EMAIL_RE.test(trimmed);
}

export function scrubSubject(raw: string): string {
  return raw.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 160);
}

export function buildMailtoUrl(email: string, subject: string, body: string): string {
  const safeEmail = email.trim();
  const safeSubj = scrubSubject(subject);
  const params = new URLSearchParams();
  if (safeSubj) params.set('subject', safeSubj);
  if (body) params.set('body', body);
  return `mailto:${encodeURIComponent(safeEmail)}?${params.toString()}`;
}

function isUnimplementedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 'UNIMPLEMENTED' || (typeof message === 'string' && /not implemented/i.test(message));
}

function triggerMailtoAnchor(mailtoUrl: string): void {
  if (typeof document === 'undefined') return;
  const anchor = document.createElement('a');
  anchor.href = mailtoUrl;
  anchor.rel = 'noopener noreferrer';
  anchor.click();
}

export async function launchOfflineFeedbackEmail(
  feedback: OfflineFeedbackEmail,
): Promise<SendFeedbackEmailResult> {
  if (!isValidEmail(feedback.email)) {
    throw new Error('Invalid recipient email address');
  }
  const safeSubject = scrubSubject(feedback.subject);

  if (isNative()) {
    try {
      const res = await NativeFeedback.sendFeedbackEmail({
        email: feedback.email.trim(),
        subject: safeSubject,
        body: feedback.body,
        ...(feedback.attachment
          ? {
              fileName: feedback.attachment.name,
              mimeType: feedback.attachment.mimeType,
              base64: feedback.attachment.base64,
            }
          : {}),
        includeLogs: feedback.includeLogs ?? false,
        ...(feedback.webLogText ? { webLogText: feedback.webLogText } : {}),
      });
      if (res && res.ok === false) {
        return { ok: false, mode: res.mode === 'cancelled' ? 'cancelled' : 'email' };
      }
      return {
        ok: true,
        mode: res?.mode ?? 'email',
        ...(res?.copiedRecipient ? { copiedRecipient: true } : {}),
        ...(res?.attachmentDropped ? { attachmentDropped: true } : {}),
      };
    } catch (error) {
      if (!isUnimplementedError(error)) {
        throw error;
      }
    }
  }

  const mailtoUrl = buildMailtoUrl(feedback.email, safeSubject, feedback.body);
  triggerMailtoAnchor(mailtoUrl);
  return {
    ok: true,
    mode: 'mailto',
    ...(feedback.attachment ? { attachmentDropped: true } : {}),
  };
}
