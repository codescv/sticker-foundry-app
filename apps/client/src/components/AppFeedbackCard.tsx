import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { launchOfflineFeedbackEmail, type FeedbackAttachment } from '../native/feedback';
import { getPlatform, isNative } from '../native/platform';
import { APP_VERSION } from '../native/updater';
import { exportRecentWebLogs } from '../native/webDiagLog';
import {
  APP_FEEDBACK_EMAIL_PLACEHOLDER,
  APP_FEEDBACK_MAX_IMAGE_BYTES,
  buildAppFeedbackEmail,
  buildAppFeedbackSubject,
  deriveFeedbackSummary,
  isValidFeedbackEmail,
  readAppFeedbackAttachment,
  readAppFeedbackEmail,
  writeAppFeedbackEmail,
} from '../net/appFeedback';
import { useAuthStore } from '../store/authStore';
import { useT, useUiStore } from '../store/uiStore';
import { Icon } from './Icons';

function runtimeOsHint(): string | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const p = navigator.platform?.trim();
  return p || undefined;
}

/**
 * Settings card + modal sheet to configure a local App Feedback email and send
 * app bug reports / feature requests directly via the device's mail app.
 */
export function AppFeedbackCard() {
  const t = useT();
  const showToast = useUiStore((s) => s.showToast);
  const otaStatus = useAuthStore((s) => s.otaStatus);
  const activeVersion = otaStatus?.activeVersion || otaStatus?.bundledVersion || APP_VERSION;

  const [open, setOpen] = useState(false);
  const [savedEmail, setSavedEmail] = useState('');
  const [email, setEmail] = useState('');
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [attachment, setAttachment] = useState<FeedbackAttachment | undefined>(undefined);
  const [includeLogs, setIncludeLogs] = useState(true);
  const [readingImage, setReadingImage] = useState(false);
  const [sending, setSending] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const summaryInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let alive = true;
    void readAppFeedbackEmail().then((stored) => {
      if (!alive) return;
      setSavedEmail(stored);
      setEmail(stored);
    });
    return () => {
      alive = false;
    };
  }, []);

  const openSheet = async () => {
    const current = await readAppFeedbackEmail();
    setSavedEmail(current);
    setEmail(current);
    setEmailError(null);
    setSummaryError(null);
    setOpen(true);
  };

  const closeSheet = () => {
    setOpen(false);
    setEmailError(null);
    setSummaryError(null);
  };

  useEffect(() => {
    if (!open) return;
    const focusTimer = setTimeout(() => {
      const target = isValidFeedbackEmail(email) ? summaryInputRef.current : emailInputRef.current;
      target?.focus({ preventScroll: true });
    }, 40);
    return () => clearTimeout(focusTimer);
    // Focus only when the sheet transitions open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleSaveEmail = async () => {
    const trimmed = email.trim();
    if (trimmed === '') {
      await writeAppFeedbackEmail('');
      setSavedEmail('');
      setEmail('');
      setEmailError(null);
      showToast(t('appFeedbackEmailCleared'), 'ink');
      return;
    }
    if (!isValidFeedbackEmail(trimmed)) {
      setEmailError(t('appFeedbackEmailInvalid'));
      emailInputRef.current?.focus();
      return;
    }
    const persisted = await writeAppFeedbackEmail(trimmed);
    setSavedEmail(persisted);
    setEmail(persisted);
    setEmailError(null);
    showToast(t('appFeedbackEmailSaved'), 'mint');
  };

  const handleImageChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.type && !file.type.startsWith('image/')) {
      showToast(t('appFeedbackImageInvalid'), 'danger');
      return;
    }
    if (file.size > APP_FEEDBACK_MAX_IMAGE_BYTES) {
      showToast(t('appFeedbackImageTooLarge'), 'danger');
      return;
    }
    setReadingImage(true);
    try {
      const picked = await readAppFeedbackAttachment(file);
      setAttachment(picked);
      setSummaryError(null);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('errGeneric'), 'danger');
    } finally {
      setReadingImage(false);
    }
  };

  const handleSend = async () => {
    const trimmedEmail = email.trim();
    if (!isValidFeedbackEmail(trimmedEmail)) {
      setEmailError(t('appFeedbackEmailInvalid'));
      emailInputRef.current?.focus();
      return;
    }
    if (summary.trim().length === 0 && details.trim().length === 0 && !attachment) {
      setSummaryError(t('appFeedbackSummaryRequired'));
      summaryInputRef.current?.focus();
      return;
    }

    const persisted = await writeAppFeedbackEmail(trimmedEmail);
    setSavedEmail(persisted);
    setEmail(persisted);
    setEmailError(null);
    setSummaryError(null);

    const attachLogsInNative = isNative() && includeLogs;
    const composed = buildAppFeedbackEmail(
      {
        email: persisted,
        summary,
        details,
        version: activeVersion,
        platform: getPlatform(),
        os: runtimeOsHint(),
        includeLogs: attachLogsInNative,
        defaultSummary: t('appFeedbackDefaultSummary'),
      },
      attachment,
    );
    const webLogText = attachLogsInNative ? exportRecentWebLogs() : undefined;

    setSending(true);
    try {
      const result = await launchOfflineFeedbackEmail({
        email: composed.email,
        subject: composed.subject,
        body: composed.body,
        ...(composed.attachment ? { attachment: composed.attachment } : {}),
        includeLogs: attachLogsInNative,
        ...(webLogText ? { webLogText } : {}),
      });
      if (!result.ok) return;
      if (result.mode === 'share' && result.copiedRecipient) {
        showToast(t('appFeedbackShareCopied'), 'mint');
      } else if (result.attachmentDropped) {
        showToast(t('appFeedbackWebAttachmentNote'), 'ink');
      } else {
        showToast(t('appFeedbackLaunched'), 'mint');
      }
      setSummary('');
      setDetails('');
      setAttachment(undefined);
      closeSheet();
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      showToast(/no email app|no installed app/i.test(raw) ? t('appFeedbackNoMailApp') : t('errGeneric'), 'danger');
    } finally {
      setSending(false);
    }
  };

  const defaultSummary = t('appFeedbackDefaultSummary');
  const previewSummary = deriveFeedbackSummary(summary, details, defaultSummary);
  const previewSubject = buildAppFeedbackSubject(previewSummary, activeVersion, details, defaultSummary);

  const modalNode = open ? (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('appFeedbackDialogTitle')}
      onClick={closeSheet}
    >
      <div
        className="modal-sheet"
        onClick={(e) => e.stopPropagation()}
        data-testid="app-feedback-dialog"
      >
        <div className="sec-row" style={{ marginBottom: 14 }}>
          <span style={{ fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Icon name="mail" size={17} color="var(--persimmon)" />
            {t('appFeedbackDialogTitle')}
          </span>
          <button type="button" className="icon-btn sm" aria-label={t('close')} onClick={closeSheet}>
            <Icon name="close" size={14} />
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label htmlFor="sf-fb-email" style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
              {t('appFeedbackEmailLabel')}
            </label>
            <input
              id="sf-fb-email"
              ref={emailInputRef}
              type="email"
              autoComplete="email"
              className="sf-input"
              style={emailError ? { borderColor: 'var(--danger)' } : undefined}
              placeholder={APP_FEEDBACK_EMAIL_PLACEHOLDER}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (emailError) setEmailError(null);
              }}
              data-testid="app-feedback-email-input"
            />
            {emailError ? (
              <p style={{ fontSize: 11.5, color: 'var(--danger)', fontWeight: 600 }} role="alert" data-testid="app-feedback-email-error">
                {emailError}
              </p>
            ) : (
              <p style={{ fontSize: 11, color: 'var(--taupe)' }}>{t('appFeedbackEmailHelp')}</p>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label htmlFor="sf-fb-summary" style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
              {t('appFeedbackSummaryLabel')}
            </label>
            <input
              id="sf-fb-summary"
              ref={summaryInputRef}
              type="text"
              className="sf-input"
              style={summaryError ? { borderColor: 'var(--danger)' } : undefined}
              placeholder={t('appFeedbackSummaryPlaceholder')}
              value={summary}
              onChange={(e) => {
                setSummary(e.target.value);
                if (summaryError) setSummaryError(null);
              }}
              data-testid="app-feedback-summary-input"
            />
            {summaryError && (
              <p style={{ fontSize: 11.5, color: 'var(--danger)', fontWeight: 600 }} role="alert" data-testid="app-feedback-summary-error">
                {summaryError}
              </p>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label htmlFor="sf-fb-details" style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
              {t('appFeedbackDetailsLabel')}
            </label>
            <textarea
              id="sf-fb-details"
              rows={3}
              className="sf-textarea"
              placeholder={t('appFeedbackDetailsPlaceholder')}
              value={details}
              onChange={(e) => {
                setDetails(e.target.value);
                if (summaryError) setSummaryError(null);
              }}
              data-testid="app-feedback-details-input"
            />
            <p
              style={{
                fontSize: 11,
                color: 'var(--taupe)',
                wordBreak: 'break-all',
              }}
              data-testid="app-feedback-subject-preview"
            >
              {t('appFeedbackSubjectPreview', { subject: previewSubject })}
            </p>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="app-feedback-image">
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>{t('appFeedbackImageLabel')}</span>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => void handleImageChange(e)}
              data-testid="app-feedback-image-input"
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={readingImage || sending}
                onClick={() => imageInputRef.current?.click()}
                data-testid="app-feedback-add-image-btn"
              >
                <Icon name={attachment ? 'refresh' : 'image'} size={13} />
                {attachment ? t('appFeedbackChangeImage') : t('appFeedbackAddImage')}
              </button>
              {attachment && (
                <span className="soft-pill white" style={{ maxWidth: '100%' }}>
                  <span
                    style={{ maxWidth: 165, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    data-testid="app-feedback-image-name"
                    title={attachment.name}
                  >
                    {attachment.name}
                  </span>
                  <button
                    type="button"
                    aria-label={t('appFeedbackRemoveImage')}
                    onClick={() => setAttachment(undefined)}
                    data-testid="app-feedback-remove-image-btn"
                    style={{ display: 'inline-flex', alignItems: 'center', color: 'var(--taupe)' }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </span>
              )}
            </div>
            <p style={{ fontSize: 11, color: 'var(--taupe)' }}>{t('appFeedbackImageHelp')}</p>
          </div>

          <label
            className="card"
            style={{
              padding: '10px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              cursor: 'pointer',
            }}
            data-testid="app-feedback-include-logs-row"
          >
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink)' }}>{t('appFeedbackIncludeLogs')}</span>
              <span style={{ fontSize: 11, color: 'var(--taupe)' }}>{t('appFeedbackIncludeLogsHelp')}</span>
            </span>
            <input
              type="checkbox"
              checked={includeLogs}
              onChange={(e) => setIncludeLogs(e.target.checked)}
              aria-label={t('appFeedbackIncludeLogs')}
              data-testid="app-feedback-include-logs"
              style={{ width: 18, height: 18, accentColor: 'var(--persimmon)', flexShrink: 0 }}
            />
          </label>

          <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ flex: 1 }}
              onClick={() => void handleSaveEmail()}
              data-testid="save-app-feedback-email-btn"
            >
              {t('appFeedbackSaveEmail')}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ flex: 1.4 }}
              disabled={sending || readingImage}
              onClick={() => void handleSend()}
              data-testid="send-app-feedback-btn"
            >
              <Icon name="send" size={13} />
              {t('appFeedbackSendBtn')}
            </button>
          </div>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div className="card" style={{ padding: 14 }} data-testid="settings-app-feedback-card">
      <div className="sec-row" style={{ marginBottom: 6 }}>
        <span className="sec-label">
          <Icon name="mail" size={14} color="var(--persimmon)" />
          {t('appFeedbackTitle')}
        </span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void openSheet()}
          data-testid="open-app-feedback-btn"
        >
          <Icon name="send" size={12} />
          {t('appFeedbackOpenBtn')}
        </button>
      </div>
      <p style={{ fontSize: 11.5, color: 'var(--taupe)' }} data-testid="app-feedback-status">
        {savedEmail
          ? t('appFeedbackStatusConfigured', { email: savedEmail })
          : t('appFeedbackStatusUnconfigured')}
      </p>
      {modalNode && (typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode)}
    </div>
  );
}
