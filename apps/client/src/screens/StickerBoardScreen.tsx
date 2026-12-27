import { useMemo, useRef, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { SwipeDismissBanner } from '../components/SwipeDismissBanner';
import { formatChipLabel } from '../i18n/chips';
import { errorText } from '../i18n/errors';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { getSlotCaption, getSlotName, hasDistinctCaption, isTextlessSlot } from '../net/slotLabels';
import type { SlotComment, StickerSlot } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

type BoardFilter = 'all' | 'pass' | 'warn' | 'gen';

interface SlotCommentWithSlot extends SlotComment {
  slot: StickerSlot;
}

function slotStatus(slot: StickerSlot): 'pass' | 'warn' | 'gen' {
  const st =
    slot.status ||
    slot.state ||
    slot.champion?.status ||
    slot.champion?.state ||
    slot.latest_candidate?.status ||
    slot.latest_candidate?.state;
  if (st === 'queued' || st === 'running' || st === 'building') return 'gen';
  const qa =
    slot.qa_status ||
    slot.champion?.effective_qa_verdict ||
    slot.champion?.qa_verdict ||
    slot.champion?.qa_status ||
    slot.latest_candidate?.effective_qa_verdict;
  const issueCount =
    (slot.qa_issues?.length ?? 0) + (slot.champion?.qa?.issues?.length ?? 0);
  if (qa === 'warn' || qa === 'fail' || issueCount > 0) return 'warn';
  return 'pass';
}

function getSlotThumbUrl(slot: StickerSlot): string | undefined {
  const champion = slot.champion ?? slot.latest_candidate ?? slot.awaiting_picks?.[0];
  return (
    slot.gif240_url ||
    slot.thumb240_url ||
    champion?.gif240_url ||
    champion?.thumb240_url ||
    champion?.thumb_url ||
    champion?.gif480_url ||
    slot.gif480_url ||
    slot.nocap_url
  );
}

export function StickerBoardScreen() {
  const t = useT();
  const pushSubScreen = useUiStore((s) => s.pushSubScreen);
  const showToast = useUiStore((s) => s.showToast);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const slots = useStudioStore((s) => s.slots);
  const batches = useStudioStore((s) => s.batches);
  const threads = useStudioStore((s) => s.threads);
  const dismissedNotices = useStudioStore((s) => s.dismissedNotices);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const refreshSlotsOnly = useStudioStore((s) => s.refreshSlotsOnly);
  const refreshThreads = useStudioStore((s) => s.refreshThreads);
  const adjustSlotOpenCommentsLocal = useStudioStore((s) => s.adjustSlotOpenCommentsLocal);
  const dismissNotice = useStudioStore((s) => s.dismissNotice);

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const latestBatch = batches[0] ?? null;

  const [filter, setFilter] = useState<BoardFilter>('all');

  // Lightweight per-sticker comment modal
  const [commentTargetSlot, setCommentTargetSlot] = useState<StickerSlot | null>(null);
  const [commentText, setCommentText] = useState('');
  const [slotComments, setSlotComments] = useState<SlotComment[]>([]);
  const [loadingSlotComments, setLoadingSlotComments] = useState(false);
  const [savingComment, setSavingComment] = useState(false);

  // Header pending comments inbox + 1-tap send-all modal
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxComments, setInboxComments] = useState<SlotCommentWithSlot[]>([]);
  const [sendingBatchComments, setSendingBatchComments] = useState(false);
  const sendBatchLockRef = useRef(false);

  const counts = useMemo(() => {
    let pass = 0;
    let warn = 0;
    let gen = 0;
    let openComments = 0;
    for (const s of slots) {
      const k = slotStatus(s);
      if (k === 'pass') pass += 1;
      else if (k === 'warn') warn += 1;
      else gen += 1;
      openComments += s.open_comments ?? 0;
    }
    return { all: slots.length, pass, warn, gen, openComments };
  }, [slots]);

  const filteredSlots = useMemo(() => {
    if (filter === 'all') return slots;
    return slots.filter((s) => slotStatus(s) === filter);
  }, [slots, filter]);

  const repliedThreads = threads.filter((th) => th.status === 'replied' && th.scope === 'slot');
  const jobCountsTotal = latestBatch?.job_counts
    ? Object.values(latestBatch.job_counts).reduce((a, b) => a + b, 0)
    : 0;
  const batchTotal = latestBatch
    ? latestBatch.total ?? (jobCountsTotal > 0 ? jobCountsTotal : slots.length)
    : slots.length;
  const batchDone = latestBatch
    ? latestBatch.done ??
      (latestBatch.job_counts && jobCountsTotal > 0
        ? (latestBatch.job_counts.succeeded ?? 0)
        : counts.pass)
    : counts.pass;
  const batchCompleted =
    latestBatch?.state === 'completed' ||
    latestBatch?.state === 'done' ||
    latestBatch?.state === 'failed' ||
    latestBatch?.state === 'cancelled';
  const pct =
    batchTotal > 0 ? Math.min(100, Math.round((Math.min(batchDone, batchTotal) / batchTotal) * 100)) : 0;

  const batchNoticeKey = latestBatch ? `batch:${latestBatch.id}:${latestBatch.state}` : '';
  const showBatchBanner = Boolean(
    latestBatch && (!batchCompleted || !dismissedNotices.includes(batchNoticeKey)),
  );

  const stageOrder = ['keyframe', 'video', 'matte', 'qa'] as const;
  const activeStageIdx = latestBatch?.stage
    ? Math.max(0, stageOrder.indexOf(latestBatch.stage as (typeof stageOrder)[number]))
    : 3;

  const openSlotCommentModal = async (slot: StickerSlot) => {
    void hapticTap();
    setCommentTargetSlot(slot);
    setCommentText('');
    setSlotComments([]);
    setLoadingSlotComments(true);
    try {
      const list = await getRuntime().api.getSlotComments(slot.id);
      setSlotComments(list.filter((c) => c.status === 'open'));
    } catch {
      setSlotComments([]);
    } finally {
      setLoadingSlotComments(false);
    }
  };

  const handleSaveSlotComment = async () => {
    if (!commentTargetSlot || savingComment) return;
    const trimmed = commentText.trim();
    if (!trimmed) {
      showToast(t('s3CommentNeedText'), 'amber');
      return;
    }
    setSavingComment(true);
    try {
      const champId =
        commentTargetSlot.champion_id ||
        commentTargetSlot.champion_candidate_id ||
        commentTargetSlot.champion?.id ||
        undefined;
      await getRuntime().api.createSlotComment(commentTargetSlot.id, {
        candidate_id: champId,
        text: trimmed,
        chips: [],
        author: 'user',
      });
      adjustSlotOpenCommentsLocal(commentTargetSlot.id, 1);
      void hapticSuccess();
      showToast(t('s3CommentSavedToast'), 'mint');
      setCommentText('');
      setCommentTargetSlot(null);
      void refreshSlotsOnly(activeProjectId ?? undefined);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setSavingComment(false);
    }
  };

  const handleDeleteComment = async (commentId: string, slotId: string) => {
    try {
      await getRuntime().api.deleteComment(commentId);
      setSlotComments((prev) => prev.filter((c) => c.id !== commentId));
      setInboxComments((prev) => prev.filter((c) => c.id !== commentId));
      adjustSlotOpenCommentsLocal(slotId, -1);
      void hapticTap();
      void refreshSlotsOnly(activeProjectId ?? undefined);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    }
  };

  const openCommentsInbox = async () => {
    void hapticTap();
    setInboxOpen(true);
    setInboxLoading(true);
    try {
      const candidateSlots = slots.filter((s) => (s.open_comments ?? 0) > 0);
      const targets = candidateSlots.length > 0 ? candidateSlots : [];
      const fetched = await Promise.all(
        targets.map(async (slot) => {
          const list = await getRuntime().api.getSlotComments(slot.id).catch(() => [] as SlotComment[]);
          return list
            .filter((c) => c.status === 'open')
            .map((c): SlotCommentWithSlot => ({ ...c, slot }));
        }),
      );
      setInboxComments(fetched.flat());
    } finally {
      setInboxLoading(false);
    }
  };

  const handleSendAllCommentsToAi = async () => {
    if (!activeProjectId || inboxComments.length === 0 || sendingBatchComments || sendBatchLockRef.current) {
      return;
    }
    sendBatchLockRef.current = true;
    setSendingBatchComments(true);
    try {
      const slotIds = [...new Set(inboxComments.map((c) => c.slot_id))];
      const commentIds = inboxComments.map((c) => c.id);
      await getRuntime().api.sendAgentEmail({
        project_id: activeProjectId,
        scope: 'batch_comments',
        slot_ids: slotIds,
        comment_ids: commentIds,
        include_current_asset: true,
      });
      void hapticSuccess();
      showToast(
        t('s3CommentsSentToast', { slots: slotIds.length, count: commentIds.length }),
        'mint',
      );
      setInboxComments([]);
      setInboxOpen(false);
      await Promise.all([
        refreshSlotsOnly(activeProjectId),
        refreshThreads(activeProjectId),
      ]);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      sendBatchLockRef.current = false;
      setSendingBatchComments(false);
    }
  };

  const handleQuickFixQa = async () => {
    if (!activeProjectId) return;
    try {
      await getRuntime().api.quickFixProjectQa(activeProjectId);
      showToast(t('s3QuickFixBtn'), 'mint');
      await refreshProjectData(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    }
  };

  return (
    <div className="sf-scroll" data-testid="screen-board">
      <header className="app-header">
        <div className="app-title-group">
          <div className="app-title-row">
            <span className="app-title">{t('s3Title')}</span>
            {activeProject && <span className="soft-pill">{activeProject.name}</span>}
          </div>
          <span className="app-sub">{t('s3Subtitle')}</span>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="icon-btn"
            aria-label={t('s3CommentsInboxTitle')}
            data-testid="board-comments-btn"
            onClick={() => void openCommentsInbox()}
          >
            <Icon name="comment" size={17} />
            {counts.openComments > 0 && (
              <span className="badge-dot" data-testid="board-comments-badge">
                {counts.openComments}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* Swipe-Dismissible Batch Progress Banner */}
      {showBatchBanner && latestBatch && (
        <SwipeDismissBanner
          canDismiss={Boolean(batchCompleted)}
          onDismiss={() => dismissNotice(batchNoticeKey)}
          dismissLabel={t('dismissNotice')}
          swipeHint={t('swipeToDismissHint')}
          testId="batch-progress-banner"
          dismissBtnTestId="dismiss-batch-progress-btn"
        >
          <div className="sec-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, fontWeight: 700 }}>
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background: batchCompleted ? 'var(--mint)' : 'var(--persimmon)',
                  boxShadow:
                    batchCompleted
                      ? '0 0 0 3px rgba(22, 160, 122, 0.18)'
                      : '0 0 0 3px rgba(240, 90, 55, 0.2)',
                }}
              />
              <span>
                {batchCompleted
                  ? t('s3BannerIdle', { done: batchDone, total: batchTotal })
                  : t('s3BannerRunning', { done: batchDone, total: batchTotal })}
              </span>
            </div>
            <span className="safe-pill">
              <Icon name="shield" size={10} strokeWidth={2.5} />
              <span>{t('s3SafeRunning')}</span>
            </span>
          </div>

          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>

          <div className="stages">
            {[
              { id: 'keyframe', label: t('s3StageKeyframe') },
              { id: 'video', label: t('s3StageVideo') },
              { id: 'matte', label: t('s3StageMatte') },
              { id: 'qa', label: t('s3StageQa') },
            ].map((st, idx) => {
              const cls =
                batchCompleted || idx < activeStageIdx
                  ? 'done'
                  : idx === activeStageIdx
                    ? 'active'
                    : 'todo';
              return (
                <span key={st.id} className={`stage-pill ${cls}`}>
                  {cls === 'done' && <Icon name="check" size={10} strokeWidth={3} />}
                  {cls === 'active' && <Icon name="spinner" size={10} strokeWidth={2.5} />}
                  <span>{st.label}</span>
                </span>
              );
            })}
          </div>
        </SwipeDismissBanner>
      )}

      {/* QA Filter Pills */}
      <div className="s3-filters">
        <button
          type="button"
          className={`filter-pill${filter === 'all' ? ' active' : ''}`}
          onClick={() => setFilter('all')}
        >
          {t('s3FilterAll', { count: counts.all })}
        </button>
        <button
          type="button"
          className={`filter-pill${filter === 'pass' ? ' active' : ''}`}
          onClick={() => setFilter('pass')}
        >
          {t('s3FilterPass', { count: counts.pass })}
        </button>
        <button
          type="button"
          className={`filter-pill warn${filter === 'warn' ? ' active' : ''}`}
          onClick={() => setFilter('warn')}
        >
          {t('s3FilterWarn', { count: counts.warn })}
        </button>
        <button
          type="button"
          className={`filter-pill info${filter === 'gen' ? ' active' : ''}`}
          onClick={() => setFilter('gen')}
        >
          {t('s3FilterGen', { count: counts.gen })}
        </button>
        {counts.warn > 0 && (
          <button
            type="button"
            className="filter-pill"
            style={{ borderColor: 'var(--persimmon-ring)', color: 'var(--persimmon-deep)' }}
            onClick={() => void handleQuickFixQa()}
          >
            {t('s3QuickFixBtn')}
          </button>
        )}
      </div>

      {/* 2-Column Sticker Grid */}
      {filteredSlots.length === 0 ? (
        <div className="card" style={{ marginTop: 12, padding: 24, textAlign: 'center', color: 'var(--taupe)' }}>
          {t('s3EmptyBoard')}
        </div>
      ) : (
        <div className="s3-grid">
          {filteredSlots.map((slot, idx) => {
            const st = slotStatus(slot);
            const champion = slot.champion ?? slot.latest_candidate ?? slot.awaiting_picks?.[0];
            const championId = slot.champion_id || slot.champion_candidate_id || champion?.id;
            const thumbUrl = getSlotThumbUrl(slot);
            const repliedThread = repliedThreads.find((th) => th.slot_id === slot.id);
            const hasChallenger = Boolean(
              repliedThread?.new_candidate_id ||
                slot.has_unread_challenger ||
                (slot.candidate_count ?? 0) > 1 ||
                (slot.candidates && slot.candidates.length > 1),
            );
            const firstQaIssue =
              slot.qa_issues?.[0] || slot.champion?.qa?.issues?.[0]?.code;
            const progress = Math.max(
              0,
              Math.min(100, Math.round((slot.progress ?? 0.65) * (slot.progress && slot.progress <= 1 ? 100 : 1))),
            );
            const openCount = slot.open_comments ?? 0;

            return (
              <div
                key={slot.id}
                className={`stk-card${st === 'warn' ? ' warn' : st === 'gen' ? ' gen' : ''}`}
                data-testid={`board-card-${slot.id}`}
              >
                <button
                  type="button"
                  className={`stk-mat ${st === 'gen' ? 'gen-mat' : 'dot-mat'}`}
                  onClick={() => {
                    void hapticTap();
                    pushSubScreen({
                      type: 'fine-tune',
                      slotId: slot.id,
                      candidateId: championId || undefined,
                    });
                  }}
                >
                  <span
                    className="num-font"
                    style={{ position: 'absolute', top: 6, left: 7, fontSize: 10, color: 'var(--taupe)' }}
                  >
                    #{String(slot.ordinal ?? slot.ord ?? idx + 1).padStart(2, '0')}
                  </span>

                  {st === 'pass' && (
                    <span className="qa-pill pass">
                      <Icon name="check" size={9} strokeWidth={3} />
                      <span>{t('s3QaPass')}</span>
                    </span>
                  )}
                  {st === 'warn' && (
                    <span className="qa-pill warn">
                      <Icon name="alert" size={9} strokeWidth={2.6} />
                      <span>{formatChipLabel(firstQaIssue, t)}</span>
                    </span>
                  )}
                  {st === 'gen' && (
                    <span className="qa-pill gen">{t('s3QaGen')}</span>
                  )}

                  {st === 'gen' ? (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
                      <svg width="42" height="42" viewBox="0 0 46 46">
                        <circle cx="23" cy="23" r="18" fill="none" stroke="#D5E5FC" strokeWidth="4.2" />
                        <circle
                          cx="23"
                          cy="23"
                          r="18"
                          fill="none"
                          stroke="#2E7CF6"
                          strokeWidth="4.2"
                          strokeLinecap="round"
                          strokeDasharray="113.1"
                          strokeDashoffset={113.1 - (113.1 * progress) / 100}
                          transform="rotate(-90 23 23)"
                        />
                      </svg>
                      <span className="num-font" style={{ fontSize: 10.5, color: 'var(--sky-deep)' }}>
                        {progress}%
                      </span>
                    </div>
                  ) : (
                    <CachedStickerImg
                      src={thumbUrl}
                      alt={getSlotName(slot)}
                      className="sticker-img"
                      style={{ width: 92, height: 92 }}
                    />
                  )}
                </button>

                <div style={{ padding: '7px 4px 2px' }}>
                  <div className="sec-row">
                    <span
                      style={{
                        fontSize: 13,
                        fontWeight: 700,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {getSlotName(slot)}
                    </span>
                    <span className="num-font" style={{ fontSize: 10, color: 'var(--taupe-soft)' }}>
                      v{champion?.seq ?? 1}
                    </span>
                  </div>
                  {(isTextlessSlot(slot) || hasDistinctCaption(slot)) && (
                    <div
                      style={{
                        marginTop: 2,
                        fontSize: 10.5,
                        color: isTextlessSlot(slot) ? 'var(--taupe-soft)' : 'var(--persimmon-deep)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {isTextlessSlot(slot)
                        ? t('s2NoCaptionBadge')
                        : t('s2StickerTextBadge', { text: getSlotCaption(slot) })}
                    </div>
                  )}

                  {/* Icon-only Fine-Tune + optional PK + Comment Icon */}
                  <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                    <button
                      type="button"
                      className="soft-pill white"
                      style={{ flex: 1, justifyContent: 'center', padding: '5px 8px' }}
                      aria-label={t('s3ActionFineTune')}
                      data-testid={`finetune-btn-${slot.id}`}
                      onClick={() =>
                        pushSubScreen({
                          type: 'fine-tune',
                          slotId: slot.id,
                          candidateId: championId || undefined,
                        })
                      }
                    >
                      <Icon name="sliders" size={13} color="var(--persimmon)" />
                    </button>

                    {hasChallenger && (
                      <button
                        type="button"
                        className="safe-pill"
                        style={{ padding: '4px 6px', fontSize: 10, flexShrink: 0 }}
                        data-testid={`pk-btn-${slot.id}`}
                        onClick={() =>
                          pushSubScreen({
                            type: 'version-pk',
                            slotId: slot.id,
                            leftId: repliedThread?.base_candidate_id || championId || undefined,
                            rightId: repliedThread?.new_candidate_id || undefined,
                          })
                        }
                      >
                        {t('s3ActionPk', { seq: repliedThread?.new_seq ?? (champion?.seq ?? 1) + 1 })}
                      </button>
                    )}

                    <button
                      type="button"
                      className={openCount > 0 ? 'info-pill' : 'soft-pill white'}
                      style={{ flex: 1, justifyContent: 'center', padding: '5px 8px', gap: 4 }}
                      aria-label={t('s3CommentBtnLabel')}
                      data-testid={`comment-btn-${slot.id}`}
                      onClick={() => void openSlotCommentModal(slot)}
                    >
                      <Icon name="comment" size={13} color={openCount > 0 ? 'var(--sky-deep)' : 'var(--sky)'} />
                      {openCount > 0 && <span className="num-font" style={{ fontSize: 10.5 }}>{openCount}</span>}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Lightweight Per-Sticker Comment Modal (Comment input only, no intents/character meta) */}
      {commentTargetSlot && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('s3CommentModalTitle')}
          onClick={() => {
            if (!savingComment) setCommentTargetSlot(null);
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="slot-comment-modal"
          >
            <div className="sec-row" style={{ marginBottom: 12 }}>
              <span style={{ fontSize: 15.5, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <Icon name="comment" size={16} color="var(--sky)" />
                <span>
                  #{String(commentTargetSlot.ordinal ?? commentTargetSlot.ord ?? 1).padStart(2, '0')}{' '}
                  {getSlotName(commentTargetSlot)}
                </span>
              </span>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                disabled={savingComment}
                onClick={() => setCommentTargetSlot(null)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>

            <textarea
              rows={4}
              className="sf-textarea"
              style={{ minHeight: 104, fontSize: 13.5, lineHeight: 1.55 }}
              maxLength={4000}
              placeholder={t('s3CommentPlaceholder')}
              value={commentText}
              onChange={(e) => setCommentText(e.target.value)}
              data-testid="slot-comment-input"
            />

            <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={savingComment}
                onClick={() => setCommentTargetSlot(null)}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1.3 }}
                disabled={savingComment}
                onClick={() => void handleSaveSlotComment()}
                data-testid="slot-comment-save-btn"
              >
                <Icon name="check" size={15} strokeWidth={2.5} />
                <span>{savingComment ? t('loading') : t('s3CommentSaveBtn')}</span>
              </button>
            </div>

            {!loadingSlotComments && slotComments.length > 0 && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <div className="sec-label" style={{ marginBottom: 8 }}>
                  {t('s3ExistingCommentsTitle', { count: slotComments.length })}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {slotComments.map((cm) => (
                    <div
                      key={cm.id}
                      className="card"
                      style={{ padding: '8px 10px', display: 'flex', alignItems: 'flex-start', gap: 8 }}
                    >
                      <span style={{ flex: 1, fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.45 }}>
                        {cm.text}
                      </span>
                      <button
                        type="button"
                        aria-label={t('delete')}
                        style={{ color: 'var(--taupe-soft)', padding: 2 }}
                        onClick={() => void handleDeleteComment(cm.id, commentTargetSlot.id)}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Header Pending Comments Inbox & One-Tap Send All to AI Modal */}
      {inboxOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('s3CommentsInboxTitle')}
          onClick={() => {
            if (!sendingBatchComments) setInboxOpen(false);
          }}
        >
          <div
            className="modal-sheet"
            style={{ maxHeight: '86vh' }}
            onClick={(e) => e.stopPropagation()}
            data-testid="board-comments-modal"
          >
            <div className="sec-row" style={{ marginBottom: 12 }}>
              <span style={{ fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <Icon name="comment" size={17} color="var(--persimmon)" />
                <span>{t('s3CommentsInboxTitle')}</span>
                <span className="soft-pill num-font" style={{ fontSize: 11 }}>
                  {inboxComments.length}
                </span>
              </span>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                disabled={sendingBatchComments}
                onClick={() => setInboxOpen(false)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>

            {inboxLoading ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--taupe)', fontSize: 12.5 }}>
                {t('loading')}
              </div>
            ) : inboxComments.length === 0 ? (
              <div className="card" style={{ padding: 22, textAlign: 'center', color: 'var(--taupe)', fontSize: 12.5 }}>
                {t('s3CommentsEmpty')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {inboxComments.map((item) => (
                  <div
                    key={item.id}
                    className="card"
                    style={{ padding: '10px 11px', display: 'flex', alignItems: 'flex-start', gap: 10 }}
                    data-testid={`inbox-comment-${item.id}`}
                  >
                    <div
                      className="dot-mat"
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: 11,
                        border: '1px solid #EAE0D2',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <CachedStickerImg
                        src={getSlotThumbUrl(item.slot)}
                        alt={getSlotName(item.slot)}
                        style={{ width: 38, height: 38, objectFit: 'contain' }}
                      />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--ink)' }}>
                        #{String(item.slot.ordinal ?? item.slot.ord ?? 1).padStart(2, '0')} {getSlotName(item.slot)}
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--ink-2)', marginTop: 3, lineHeight: 1.45, wordBreak: 'break-word' }}>
                        {item.text}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={t('delete')}
                      style={{ color: 'var(--taupe-soft)', padding: 3 }}
                      onClick={() => void handleDeleteComment(item.id, item.slot_id)}
                      data-testid={`delete-inbox-comment-${item.id}`}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {inboxComments.length > 0 && (
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%', height: 46, marginTop: 14, fontSize: 14 }}
                disabled={sendingBatchComments}
                onClick={() => void handleSendAllCommentsToAi()}
                data-testid="send-all-comments-btn"
              >
                <Icon name={sendingBatchComments ? 'spinner' : 'send'} size={15} />
                <span>
                  {sendingBatchComments
                    ? t('s5Sending')
                    : t('s3SendAllCommentsBtn', { count: inboxComments.length })}
                </span>
              </button>
            )}

            {repliedThreads.length > 0 && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <div className="sec-label" style={{ marginBottom: 8 }}>
                  {t('s3RepliedReadyTitle', { count: repliedThreads.length })}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {repliedThreads.slice(0, 5).map((th) => (
                    <div key={th.id} className="thread-card" style={{ marginTop: 0, padding: '8px 10px' }}>
                      <div style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 700, color: '#105A44' }}>
                        {t('s5ThreadRepliedTitle', {
                          ord: String(th.slot_ord ?? 1).padStart(2, '0'),
                          caption: th.slot_caption || '',
                          seq: th.new_seq ?? 2,
                        })}
                      </div>
                      {th.slot_id && (
                        <button
                          type="button"
                          className="btn btn-mint btn-sm"
                          onClick={() => {
                            setInboxOpen(false);
                            pushSubScreen({
                              type: 'version-pk',
                              slotId: th.slot_id!,
                              leftId: th.base_candidate_id || undefined,
                              rightId: th.new_candidate_id || undefined,
                            });
                          }}
                        >
                          <span>{t('s5GoPkAdopt')}</span>
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
