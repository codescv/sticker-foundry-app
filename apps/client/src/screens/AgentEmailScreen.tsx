import { DEFECT_CHIPS, REFINE_CHIPS, type IntentTag } from '@sticker-foundry/protocol';
import { useMemo, useRef, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { formatChipLabel } from '../i18n/chips';
import { errorText } from '../i18n/errors';
import { pickImages } from '../native/camera';
import { isValidEmail, launchOfflineFeedbackEmail } from '../native/feedback';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { ApiError } from '../net/api';
import { fileToBase64, uploadSignedMedia } from '../net/mediaUpload';
import { useAuthStore } from '../store/authStore';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

interface AgentEmailScreenProps {
  scope: 'slot' | 'master';
  slotId?: string;
  candidateId?: string;
  targetRefId?: string;
}

const ALLOWED_CHIPS = new Set<string>([...DEFECT_CHIPS, ...REFINE_CHIPS]);

const INTENT_CHIPS: Array<{ id: IntentTag; labelKey: 's5IntentRedraw' | 's5IntentExpression' | 's5IntentMatte' | 's5IntentProp' }> = [
  { id: 'redraw_keyframe', labelKey: 's5IntentRedraw' },
  { id: 'refine_expression', labelKey: 's5IntentExpression' },
  { id: 'clean_edge', labelKey: 's5IntentMatte' },
  { id: 'simplify_details', labelKey: 's5IntentProp' },
];

export function AgentEmailScreen({
  scope,
  slotId,
  candidateId,
  targetRefId,
}: AgentEmailScreenProps) {
  const t = useT();
  const popSubScreen = useUiStore((s) => s.popSubScreen);
  const pushSubScreen = useUiStore((s) => s.pushSubScreen);
  const showToast = useUiStore((s) => s.showToast);

  const relayOrigin = useAuthStore((s) => s.relayOrigin);
  const deviceToken = useAuthStore((s) => s.deviceToken);
  const agentEmail = useAuthStore((s) => s.agentEmail);
  const emailRelayEnabled = useAuthStore((s) => s.emailRelayEnabled);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const masterStudio = useStudioStore((s) => s.masterStudio);
  const slots = useStudioStore((s) => s.slots);
  const threads = useStudioStore((s) => s.threads);
  const refreshThreads = useStudioStore((s) => s.refreshThreads);

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const slot = slots.find((s) => s.id === slotId);
  const masterCandidates = masterStudio?.candidates ?? masterStudio?.refs ?? [];
  const targetRef =
    masterCandidates.find((r) => r.id === targetRefId) ??
    masterCandidates.find((r) => r.id === masterStudio?.locked_master_id || Boolean(r.locked) || r.is_master) ??
    masterCandidates[0];

  const defaultSubject = useMemo(() => {
    const pName = activeProject?.name || 'Sticker Pack';
    if (scope === 'master') {
      return `[${pName}] Master Character Refinement`;
    }
    const ord = String(slot?.ordinal ?? slot?.ord ?? 1).padStart(2, '0');
    return `[${pName}] #${ord} ${slot?.caption || ''} Revision Request`;
  }, [activeProject?.name, scope, slot?.ordinal, slot?.ord, slot?.caption]);

  const [selectedIntents, setSelectedIntents] = useState<string[]>(['clean_edge']);
  const [note, setNote] = useState('');
  const [subject, setSubject] = useState(defaultSubject);
  const [attachmentObj, setAttachmentObj] = useState<string | null>(null);
  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);
  const [uploadingAtt, setUploadingAtt] = useState(false);
  const [sending, setSending] = useState(false);
  const sendLockRef = useRef(false);

  const rawDefects = [
    ...(slot?.qa_issues ?? []),
    ...(slot?.champion?.qa?.issues?.map((i) => i.code) ?? []),
  ];
  const defects = [...new Set(rawDefects)].filter((c) => ALLOWED_CHIPS.has(c));
  const repliedThread = threads.find((th) => th.status === 'replied') ?? threads[0] ?? null;

  const toggleIntent = (id: string) => {
    void hapticTap();
    setSelectedIntents((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleAttachImage = async () => {
    if (!activeProjectId || uploadingAtt) return;
    try {
      const files = await pickImages(1, { source: 'gallery' });
      const file = files[0];
      if (!file) return;
      setUploadingAtt(true);
      const uploaded = await uploadSignedMedia({
        relayOrigin,
        deviceToken,
        file,
        purpose: 'annotation',
        projectId: activeProjectId,
      });
      setAttachmentObj(uploaded.object);
      setAttachmentFile(file);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setUploadingAtt(false);
    }
  };

  const handleOfflineSend = async (overrideSubject?: string, overrideBody?: string) => {
    if (!isValidEmail(agentEmail)) {
      pushSubScreen({ type: 'settings' });
      return;
    }
    let attPayload: { name: string; mimeType: string; base64: string } | undefined;
    if (attachmentFile && attachmentFile.size <= 10 * 1024 * 1024) {
      const base64 = await fileToBase64(attachmentFile);
      attPayload = {
        name: attachmentFile.name,
        mimeType: attachmentFile.type || 'image/png',
        base64,
      };
    }
    const body =
      overrideBody ||
      [
        `Project: ${activeProject?.name || activeProjectId || ''}`,
        scope === 'slot' && slot ? `Slot: #${String(slot.ord).padStart(2, '0')} ${slot.caption}` : 'Scope: Master',
        selectedIntents.length > 0 ? `Intents: ${selectedIntents.join(', ')}` : '',
        '',
        note.trim(),
      ]
        .filter(Boolean)
        .join('\n');

    await launchOfflineFeedbackEmail({
      email: agentEmail,
      subject: overrideSubject || subject,
      body,
      attachment: attPayload,
    });
    showToast(t('s5OfflineFallbackToast'), 'amber');
  };

  const handleSendViaBridge = async () => {
    if (!activeProjectId || sending || sendLockRef.current) return;
    if (!note.trim() && selectedIntents.length === 0) {
      showToast(t('s5NeedNoteOrChip'), 'amber');
      return;
    }

    sendLockRef.current = true;
    setSending(true);
    try {
      await getRuntime().api.sendAgentEmail({
        project_id: activeProjectId,
        scope,
        ...(scope === 'slot' && slotId ? { slot_id: slotId } : {}),
        ...(scope === 'slot' && candidateId ? { candidate_id: candidateId } : {}),
        ...(scope === 'master' && targetRef?.id ? { target_ref_id: targetRef.id } : {}),
        chips: defects,
        intent_tags: selectedIntents,
        note: note.trim(),
        subject: subject.trim() || defaultSubject,
        ...(isValidEmail(agentEmail) ? { recipient: agentEmail.trim() } : {}),
        ...(attachmentObj ? { attachment_media_object: attachmentObj } : {}),
        include_current_asset: true,
      });
      void hapticSuccess();
      showToast(t('s5SentSuccess'), 'mint');
      setNote('');
      await refreshThreads(activeProjectId);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 503 || err.code === 'EMAIL_BRIDGE_UNAVAILABLE')) {
        const body = err.body as { fallback_payload?: { subject?: string; body?: string } } | undefined;
        await handleOfflineSend(body?.fallback_payload?.subject, body?.fallback_payload?.body);
      } else {
        showToast(errorText(err, t), 'danger');
      }
    } finally {
      sendLockRef.current = false;
      setSending(false);
    }
  };

  const previewImgUrl =
    scope === 'master'
      ? targetRef?.thumb_url || targetRef?.url
      : slot?.gif240_url || slot?.thumb240_url || slot?.champion?.gif240_url || slot?.champion?.thumb240_url;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }} data-testid="screen-agent-email">
      {/* Sub-Nav */}
      <div className="sub-nav">
        <div className="sub-nav-left">
          <button
            type="button"
            className="icon-btn sm"
            onClick={() => popSubScreen()}
            aria-label={t('back')}
            data-testid="email-back-btn"
          >
            <Icon name="chevron-left" size={16} />
          </button>
          <span className="sub-nav-title">{t('s5Title')}</span>
        </div>
        <span className="soft-pill white">
          <span>{t('s5ThreadsCount')}</span>
          <span className="num-font" style={{ color: 'var(--mint-deep)' }}>
            {threads.length}
          </span>
        </span>
      </div>

      <div className="sf-scroll sub-screen">
        {/* Selected Target Summary Card */}
        <section className="card" style={{ padding: 12, display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            className="dot-mat"
            style={{
              width: 66,
              height: 66,
              borderRadius: 16,
              border: '1px solid #EAE0D2',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <CachedStickerImg
              src={previewImgUrl}
              alt={slot?.caption || targetRef?.label || 'Target'}
              className="sticker-img"
              style={{ width: 56, height: 56 }}
            />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 15, fontWeight: 700 }}>
              {scope === 'master'
                ? targetRef?.label || t('s5MasterScopeTag')
                : `#${String(slot?.ordinal ?? slot?.ord ?? 1).padStart(2, '0')} ${slot?.caption || ''} · v${slot?.champion?.seq ?? 1}`}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--taupe)', marginTop: 2 }}>
              {activeProject?.name || ''}
            </div>
            <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {scope === 'master' && <span className="info-pill">{t('s5MasterScopeTag')}</span>}
              {defects.map((defect) => (
                <span key={defect} className="warn-pill">
                  <Icon name="alert" size={10} />
                  <span>{formatChipLabel(defect, t)}</span>
                </span>
              ))}
            </div>
          </div>
        </section>

        {/* Multi-Select Intent Chips */}
        <section style={{ marginTop: 14 }}>
          <div className="sec-row">
            <span className="sec-label">{t('s5IntentTitle')}</span>
            <span className="sec-meta">{t('s5IntentSelected', { count: selectedIntents.length })}</span>
          </div>
          <div className="intent-grid">
            {INTENT_CHIPS.map((chip) => {
              const selected = selectedIntents.includes(chip.id);
              return (
                <button
                  key={chip.id}
                  type="button"
                  className={`intent-chip${selected ? ' selected' : ''}`}
                  data-testid={`intent-chip-${chip.id}`}
                  onClick={() => toggleIntent(chip.id)}
                >
                  {selected && <Icon name="check" size={12} strokeWidth={2.8} />}
                  <span>{t(chip.labelKey)}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Feedback Composer */}
        <section style={{ marginTop: 14 }}>
          <div className="sec-row" style={{ marginBottom: 6 }}>
            <span className="sec-label">{t('s5NoteTitle')}</span>
            <span className="sec-meta">{t('s5NoteHint')}</span>
          </div>
          <div className="card" style={{ padding: '12px 13px 10px' }}>
            <textarea
              className="sf-textarea"
              style={{ border: 'none', background: 'transparent', padding: 0, minHeight: 72 }}
              maxLength={4000}
              placeholder={t('s5NotePlaceholder')}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              data-testid="email-note-input"
            />
            <div
              className="sec-row"
              style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed #ECE4D9', fontSize: 10.5, color: 'var(--taupe-soft)' }}
            >
              <span>{t('s5NoteFooter')}</span>
              <span className="num-font">{note.length} / 4000</span>
            </div>
          </div>

          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={uploadingAtt}
              onClick={() => void handleAttachImage()}
              data-testid="email-attach-btn"
            >
              <Icon name="paperclip" size={13} color="var(--persimmon)" />
              <span>
                {uploadingAtt
                  ? t('s5AttachUploading')
                  : attachmentObj
                    ? t('s5AttachReady')
                    : t('s5AttachScreenshot')}
              </span>
            </button>
            {attachmentObj && (
              <button
                type="button"
                className="soft-pill"
                onClick={() => {
                  setAttachmentObj(null);
                  setAttachmentFile(null);
                }}
              >
                {t('s5AttachRemove')}
              </button>
            )}
          </div>
        </section>

        {/* Airmail Route Preview Card */}
        <section className="mail-card" data-testid="airmail-preview-card">
          <div className="airmail-stripe" />
          <div style={{ padding: '12px 14px 13px' }}>
            <div className="sec-row" style={{ marginBottom: 8 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700 }}>
                <Icon name="mail" size={14} color="var(--sky)" />
                <span>{t('s5MailPreviewTitle')}</span>
              </span>
              <span className="info-pill">{t('s5RouteAutoTicket')}</span>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '7px 0',
                borderTop: '1px solid #F3EDE4',
                fontSize: 12,
              }}
            >
              <span style={{ width: 38, color: 'var(--taupe)', fontWeight: 600 }}>{t('s5MailTo')}</span>
              {agentEmail ? (
                <span
                  className="num-font"
                  style={{
                    padding: '2px 9px',
                    borderRadius: 8,
                    background: 'var(--washi)',
                    border: '1px solid #E6DDD0',
                    fontSize: 11.5,
                    color: 'var(--ink-2)',
                  }}
                  data-testid="airmail-recipient"
                >
                  {agentEmail}
                </span>
              ) : (
                <button
                  type="button"
                  className="warn-pill"
                  onClick={() => pushSubScreen({ type: 'settings' })}
                >
                  {t('s5MailNoRecipient')}
                </button>
              )}
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '7px 0',
                borderTop: '1px solid #F3EDE4',
                fontSize: 12,
              }}
            >
              <span style={{ width: 38, color: 'var(--taupe)', fontWeight: 600 }}>{t('s5MailSubject')}</span>
              <input
                type="text"
                className="sf-input"
                style={{ padding: '5px 8px', fontSize: 12, fontWeight: 600 }}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                data-testid="email-subject-input"
              />
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '7px 0 0',
                borderTop: '1px solid #F3EDE4',
                fontSize: 12,
              }}
            >
              <span style={{ width: 38, color: 'var(--taupe)', fontWeight: 600 }}>{t('s5MailAttachment')}</span>
              <span className="safe-pill">
                <Icon name="paperclip" size={11} />
                <span>{attachmentObj ? t('s5AttachReady') : t('s5MailAttachDefault')}</span>
              </span>
            </div>
          </div>
        </section>

        {/* Live Replied Thread Card */}
        {repliedThread && (
          <section className="thread-card" data-testid="replied-thread-card">
            <div
              style={{
                position: 'relative',
                width: 44,
                height: 44,
                borderRadius: 13,
                background: '#FFFFFF',
                border: '1px solid var(--mint-ring)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              {repliedThread.preview_url ? (
                <CachedStickerImg
                  src={repliedThread.preview_url}
                  alt={repliedThread.subject}
                  style={{ width: 38, height: 38, objectFit: 'contain' }}
                />
              ) : (
                <Icon name="mail" size={18} color="var(--mint)" />
              )}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 11.8, fontWeight: 700, color: '#105A44' }}>
                {repliedThread.status === 'replied'
                  ? t('s5ThreadRepliedTitle', {
                      ord: String(repliedThread.slot_ord ?? 1).padStart(2, '0'),
                      caption: repliedThread.slot_caption || '',
                      seq: repliedThread.new_seq ?? 2,
                    })
                  : t('s5ThreadPendingTitle', { subject: repliedThread.subject })}
              </div>
              {repliedThread.summary && (
                <div style={{ fontSize: 10.5, color: '#3E7B68', marginTop: 2 }}>
                  {repliedThread.summary}
                </div>
              )}
            </div>
            {repliedThread.status === 'replied' && repliedThread.slot_id && (
              <button
                type="button"
                className="btn btn-mint btn-sm"
                data-testid="thread-go-pk-btn"
                onClick={() =>
                  pushSubScreen({
                    type: 'version-pk',
                    slotId: repliedThread.slot_id!,
                    leftId: repliedThread.base_candidate_id || undefined,
                    rightId: repliedThread.new_candidate_id || undefined,
                  })
                }
              >
                <span>{t('s5GoPkAdopt')}</span>
                <Icon name="chevron-right" size={12} />
              </button>
            )}
          </section>
        )}
      </div>

      {/* Bottom Action Bar */}
      <div className="bottom-bar">
        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%', height: 50, fontSize: 14.5, borderRadius: 17 }}
          disabled={sending}
          onClick={() => void handleSendViaBridge()}
          data-testid="send-agent-email-btn"
        >
          <Icon name="send" size={16} />
          <span>
            {sending
              ? t('s5Sending')
              : emailRelayEnabled
                ? t('s5SendRelayBtn')
                : t('s5SendRelayBtn')}
          </span>
        </button>
        <div style={{ textAlign: 'center', marginTop: 7, fontSize: 10.8, color: 'var(--taupe-soft)' }}>
          {t('s5SendFooter')}
        </div>
      </div>
    </div>
  );
}
