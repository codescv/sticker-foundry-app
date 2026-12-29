import { useEffect, useMemo, useRef, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { ModalPortal } from '../components/ModalPortal';
import { SwipeDismissBanner } from '../components/SwipeDismissBanner';
import { errorText } from '../i18n/errors';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { resolveBatchCommentsPlan } from '../net/batchComments';
import {
  getAdoptedChampionId,
  isBatchCompleted,
  isBoardBatch,
  isPendingAdoptionThread,
  resolveBatchStageIndex,
  resolveBoardSlotStatus,
  resolveSlotChallengerState,
  resolveSlotProgressPct,
  resolveSlotStageKey,
} from '../net/batchProgress';
import { getSlotCaption, getSlotName, hasDistinctCaption, isTextlessSlot } from '../net/slotLabels';
import type { SlotComment, StickerSlot } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

type BoardFilter = 'all' | 'ready' | 'gen' | 'draft';

interface SlotCommentWithSlot extends SlotComment {
  slot: StickerSlot;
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
  const boardBatches = useMemo(() => batches.filter(isBoardBatch), [batches]);
  const latestBatch = boardBatches[0] ?? null;

  const [filter, setFilter] = useState<BoardFilter>('all');

  // Header pending comments inbox + global comment + modify-all modal
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxComments, setInboxComments] = useState<SlotCommentWithSlot[]>([]);
  const [deletingCommentIds, setDeletingCommentIds] = useState<Set<string>>(() => new Set());
  const deletingCommentIdsRef = useRef<Set<string>>(new Set());
  const inboxFetchSeqRef = useRef(0);
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const [globalComment, setGlobalComment] = useState('');
  const [applyAllSlots, setApplyAllSlots] = useState(false);
  const [sendingBatchComments, setSendingBatchComments] = useState(false);
  const sendBatchLockRef = useRef(false);
  const [confirmCancelKind, setConfirmCancelKind] = useState<'batch' | 'agent' | null>(null);
  const [cancellingTask, setCancellingTask] = useState(false);

  useEffect(() => {
    inboxFetchSeqRef.current += 1;
    deletingCommentIdsRef.current.clear();
    setDeletingCommentIds(new Set());
    setInboxOpen(false);
    setInboxLoading(false);
    setInboxComments([]);
    setGlobalComment('');
    setApplyAllSlots(false);
  }, [activeProjectId]);

  const batchPlan = useMemo(
    () =>
      resolveBatchCommentsPlan({
        slots,
        comments: inboxComments,
        globalComment,
        applyAll: applyAllSlots,
      }),
    [slots, inboxComments, globalComment, applyAllSlots],
  );

  const pendingSlotThreads = useMemo(
    () => threads.filter((th) => th.scope === 'slot' && th.status === 'pending'),
    [threads],
  );
  const pendingSlotIds = useMemo(() => {
    const set = new Set<string>();
    for (const th of pendingSlotThreads) {
      if (th.slot_id) set.add(th.slot_id);
    }
    return set;
  }, [pendingSlotThreads]);

  const agentBatchProgress = useMemo(() => {
    if (pendingSlotThreads.length === 0) return null;
    const activeSubjects = new Set(pendingSlotThreads.map((th) => th.subject));
    const latestSentAt = Math.max(...pendingSlotThreads.map((th) => Number(th.sent_at) || 0));
    const groupThreads = threads.filter(
      (th) => th.scope === 'slot' && th.status !== 'cancelled' && activeSubjects.has(th.subject),
    );
    const total = Math.max(pendingSlotThreads.length, groupThreads.length);
    const pending = pendingSlotThreads.length;
    const done = Math.max(0, total - pending);
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    return { total, done, pending, pct, latestSentAt };
  }, [pendingSlotThreads, threads]);

  useEffect(() => {
    if (!activeProjectId || pendingSlotThreads.length === 0) return;
    const timer = setInterval(() => {
      void Promise.all([
        refreshThreads(activeProjectId),
        refreshSlotsOnly(activeProjectId),
      ]);
    }, 10_000);
    return () => clearInterval(timer);
  }, [activeProjectId, pendingSlotThreads.length, refreshSlotsOnly, refreshThreads]);

  const counts = useMemo(() => {
    let ready = 0;
    let gen = 0;
    let draft = 0;
    let openComments = 0;
    for (const s of slots) {
      const k = resolveBoardSlotStatus(s, pendingSlotIds);
      if (k === 'ready') ready += 1;
      else if (k === 'gen') gen += 1;
      else draft += 1;
      openComments += s.open_comments ?? 0;
    }
    return { all: slots.length, ready, gen, draft, openComments };
  }, [slots, pendingSlotIds]);

  const filteredSlots = useMemo(() => {
    if (filter === 'all') return slots;
    return slots.filter((s) => {
      const k = resolveBoardSlotStatus(s, pendingSlotIds);
      if (filter === 'draft') return k === 'draft' || k === 'failed';
      return k === filter;
    });
  }, [slots, filter, pendingSlotIds]);

  const slotById = useMemo(() => new Map(slots.map((s) => [s.id, s])), [slots]);
  const pendingAdoptionThreads = useMemo(() => {
    const seenSlots = new Set<string>();
    const out: typeof threads = [];
    for (const th of threads) {
      if (!th.slot_id || seenSlots.has(th.slot_id)) continue;
      if (!isPendingAdoptionThread(th, slotById.get(th.slot_id))) continue;
      seenSlots.add(th.slot_id);
      out.push(th);
    }
    return out;
  }, [threads, slotById]);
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
        : counts.ready)
    : counts.ready;
  const batchCancelled = latestBatch?.state === 'cancelled';
  const batchCompleted = latestBatch ? isBatchCompleted(latestBatch) : false;
  const pct =
    batchCompleted && latestBatch?.state === 'succeeded'
      ? 100
      : batchTotal > 0
        ? Math.min(100, Math.round((Math.min(batchDone, batchTotal) / batchTotal) * 100))
        : 0;

  const batchNoticeKey = latestBatch ? `batch:${latestBatch.id}:${latestBatch.state}` : '';
  const showBatchBanner = Boolean(
    latestBatch && (!batchCompleted || !dismissedNotices.includes(batchNoticeKey)),
  );

  const activeStageIdx = latestBatch ? resolveBatchStageIndex(latestBatch, slots) : 0;

  const closeCommentsInbox = () => {
    if (sendingBatchComments) return;
    inboxFetchSeqRef.current += 1;
    setInboxLoading(false);
    setInboxOpen(false);
  };

  const handleDeleteComment = async (commentId: string, slotId: string) => {
    if (sendingBatchComments || deletingCommentIdsRef.current.has(commentId)) return;
    deletingCommentIdsRef.current.add(commentId);
    setDeletingCommentIds(new Set(deletingCommentIdsRef.current));
    try {
      await getRuntime().api.deleteComment(commentId);
      setInboxComments((prev) => prev.filter((c) => c.id !== commentId));
      adjustSlotOpenCommentsLocal(slotId, -1);
      void hapticTap();
      void refreshSlotsOnly(activeProjectId ?? undefined);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      deletingCommentIdsRef.current.delete(commentId);
      setDeletingCommentIds(new Set(deletingCommentIdsRef.current));
    }
  };

  const openCommentsInbox = async () => {
    void hapticTap();
    const reqSeq = ++inboxFetchSeqRef.current;
    const reqPid = activeProjectId;
    setApplyAllSlots(false);
    setInboxOpen(true);
    setInboxLoading(true);
    try {
      const candidateSlots = slots.filter((s) => (s.open_comments ?? 0) > 0);
      let failedCount = 0;
      const fetched = await Promise.all(
        candidateSlots.map(async (slot) => {
          try {
            const list = await getRuntime().api.getSlotComments(slot.id);
            return list
              .filter((c) => c.status === 'open')
              .map((c): SlotCommentWithSlot => ({ ...c, slot }));
          } catch {
            failedCount += 1;
            return [] as SlotCommentWithSlot[];
          }
        }),
      );
      if (inboxFetchSeqRef.current !== reqSeq || activeProjectIdRef.current !== reqPid) return;
      setInboxComments(fetched.flat());
      if (failedCount > 0) {
        showToast(t('errGeneric'), 'amber');
      }
    } finally {
      if (inboxFetchSeqRef.current === reqSeq && activeProjectIdRef.current === reqPid) {
        setInboxLoading(false);
      }
    }
  };

  const handleSendAllCommentsToAi = async () => {
    if (!activeProjectId || !batchPlan.canSubmit || sendingBatchComments || sendBatchLockRef.current) {
      return;
    }
    sendBatchLockRef.current = true;
    setSendingBatchComments(true);
    try {
      await getRuntime().api.sendAgentEmail({
        project_id: activeProjectId,
        scope: 'batch_comments',
        slot_ids: batchPlan.targetSlotIds,
        comment_ids: batchPlan.commentIds,
        ...(batchPlan.hasGlobalComment ? { note: batchPlan.trimmedGlobalComment } : {}),
        ...(applyAllSlots ? { apply_all: true } : {}),
        include_current_asset: true,
      });
      void hapticSuccess();
      if (batchPlan.commentIds.length > 0 && batchPlan.hasGlobalComment) {
        showToast(
          t('s3CommentsWithGlobalSentToast', {
            slots: batchPlan.targetSlotIds.length,
            count: batchPlan.commentIds.length,
          }),
          'mint',
        );
      } else if (batchPlan.commentIds.length === 0 && batchPlan.hasGlobalComment) {
        showToast(
          t('s3GlobalCommentSentToast', { slots: batchPlan.targetSlotIds.length }),
          'mint',
        );
      } else {
        showToast(
          t('s3CommentsSentToast', {
            slots: batchPlan.targetSlotIds.length,
            count: batchPlan.commentIds.length,
          }),
          'mint',
        );
      }
      setInboxComments([]);
      setGlobalComment('');
      setApplyAllSlots(false);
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

  const handleConfirmCancelTask = async () => {
    if (!activeProjectId || !confirmCancelKind || cancellingTask) return;
    setCancellingTask(true);
    try {
      const api = getRuntime().api;
      if (confirmCancelKind === 'batch' && latestBatch) {
        await api.cancelBatch(latestBatch.id);
        void hapticSuccess();
        showToast(t('s3CancelBatchDone'), 'mint');
        await refreshProjectData(activeProjectId);
      } else if (confirmCancelKind === 'agent') {
        await api.cancelAgentThreads({ project_id: activeProjectId, scope: 'slot' });
        void hapticSuccess();
        showToast(t('s3CancelAgentDone'), 'mint');
        await Promise.all([
          refreshThreads(activeProjectId),
          refreshSlotsOnly(activeProjectId),
        ]);
      }
      setConfirmCancelKind(null);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setCancellingTask(false);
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

      {/* Active Agent Generation / Revision Banner */}
      {agentBatchProgress && (
        <section
          className="card"
          style={{
            marginBottom: 10,
            padding: '12px 14px',
            borderColor: 'var(--persimmon-ring)',
            background: 'linear-gradient(180deg, #FFFDF9 0%, var(--persimmon-soft) 100%)',
          }}
          data-testid="agent-batch-banner"
        >
          <div className="sec-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>
              <Icon name="spinner" size={14} color="var(--persimmon)" />
              <span>
                {agentBatchProgress.done > 0
                  ? t('s3AgentBannerProgress', {
                      done: agentBatchProgress.done,
                      total: agentBatchProgress.total,
                    })
                  : t('s3AgentBannerPending', { count: agentBatchProgress.pending })}
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <span className="warn-pill num-font" style={{ fontSize: 10.5 }}>
                {t('s3AgentBannerRemaining', { count: agentBatchProgress.pending })}
              </span>
              <button
                type="button"
                className="btn btn-danger-soft btn-sm"
                style={{ height: 26, padding: '0 8px', fontSize: 11, borderRadius: 8 }}
                disabled={cancellingTask}
                onClick={() => {
                  void hapticTap();
                  setConfirmCancelKind('agent');
                }}
                data-testid="cancel-agent-batch-btn"
              >
                {t('s3CancelTaskBtn')}
              </button>
            </div>
          </div>
          <div className="progress-track" style={{ marginTop: 8 }}>
            <div
              className="progress-fill"
              style={{ width: `${Math.max(10, agentBatchProgress.pct)}%` }}
            />
          </div>
          <div style={{ marginTop: 7, fontSize: 11.5, color: 'var(--ink-2)', lineHeight: 1.45 }}>
            {t('s3AgentBannerDesc')}
          </div>
        </section>
      )}

      {/* Swipe-Dismissible Batch Progress Banner (Sticker batches only) */}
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
                  background: batchCancelled ? 'var(--taupe)' : batchCompleted ? 'var(--mint)' : 'var(--persimmon)',
                  boxShadow:
                    batchCancelled
                      ? 'none'
                      : batchCompleted
                        ? '0 0 0 3px rgba(22, 160, 122, 0.18)'
                        : '0 0 0 3px rgba(240, 90, 55, 0.2)',
                }}
              />
              <span>
                {batchCancelled
                  ? t('s3BannerCancelled')
                  : batchCompleted
                    ? t('s3BannerIdle', { done: batchDone, total: batchTotal })
                    : t('s3BannerRunning', { done: batchDone, total: batchTotal })}
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {!batchCompleted ? (
                <button
                  type="button"
                  className="btn btn-danger-soft btn-sm"
                  style={{ height: 26, padding: '0 9px', fontSize: 11, borderRadius: 8 }}
                  disabled={cancellingTask}
                  onClick={() => {
                    void hapticTap();
                    setConfirmCancelKind('batch');
                  }}
                  data-testid="cancel-batch-btn"
                >
                  {t('s3CancelBatch')}
                </button>
              ) : batchCancelled ? null : (
                <span className="safe-pill">
                  <Icon name="shield" size={10} strokeWidth={2.5} />
                  <span>{t('s3SafeRunning')}</span>
                </span>
              )}
            </div>
          </div>

          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>

          <div className="stages">
            {[
              { id: 'keyframe', label: t('s3StageKeyframe') },
              { id: 'video', label: t('s3StageVideo') },
              { id: 'matte', label: t('s3StageMatte') },
              { id: 'assemble', label: t('s3StageAssemble') },
            ].map((st, idx) => {
              const cls = batchCancelled
                ? 'todo'
                : batchCompleted || idx < activeStageIdx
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

      {/* Status Filter Pills */}
      <div className="s3-filters" data-testid="board-filters">
        <button
          type="button"
          className={`filter-pill${filter === 'all' ? ' active' : ''}`}
          onClick={() => setFilter('all')}
          data-testid="board-filter-all"
        >
          {t('s3FilterAll', { count: counts.all })}
        </button>
        <button
          type="button"
          className={`filter-pill${filter === 'ready' ? ' active' : ''}`}
          onClick={() => setFilter('ready')}
          data-testid="board-filter-ready"
        >
          {t('s3FilterReady', { count: counts.ready })}
        </button>
        <button
          type="button"
          className={`filter-pill info${filter === 'gen' ? ' active' : ''}`}
          onClick={() => setFilter('gen')}
          data-testid="board-filter-gen"
        >
          {t('s3FilterGen', { count: counts.gen })}
        </button>
        <button
          type="button"
          className={`filter-pill${filter === 'draft' ? ' active' : ''}`}
          onClick={() => setFilter('draft')}
          data-testid="board-filter-draft"
        >
          {t('s3FilterDraft', { count: counts.draft })}
        </button>
      </div>

      {/* 2-Column Clean Sticker Grid (tap any card for large GIF + Fine-Tune + Comment inside) */}
      {filteredSlots.length === 0 ? (
        <div className="card" style={{ marginTop: 12, padding: 24, textAlign: 'center', color: 'var(--taupe)' }}>
          {t('s3EmptyBoard')}
        </div>
      ) : (
        <div className="s3-grid">
          {filteredSlots.map((slot, idx) => {
            const isAgentPending = pendingSlotIds.has(slot.id);
            const st = resolveBoardSlotStatus(slot, pendingSlotIds);
            const champion = slot.champion ?? slot.latest_candidate ?? slot.awaiting_picks?.[0];
            const championId = slot.champion_id || slot.champion_candidate_id || champion?.id;
            const thumbUrl = getSlotThumbUrl(slot);
            const challenger = resolveSlotChallengerState(slot, pendingAdoptionThreads);
            const progress = resolveSlotProgressPct(slot);
            const stageKey = resolveSlotStageKey(slot);
            const stageLabel =
              stageKey === 'video'
                ? t('s3StageVideo')
                : stageKey === 'matte'
                  ? t('s3StageMatte')
                  : stageKey === 'assemble'
                    ? t('s3StageAssemble')
                    : t('s3StageKeyframe');
            const openCount = slot.open_comments ?? 0;

            const openDetail = () => {
              void hapticTap();
              pushSubScreen({
                type: 'fine-tune',
                slotId: slot.id,
                candidateId: championId || undefined,
              });
            };

            return (
              <div
                key={slot.id}
                className={`stk-card${st === 'gen' ? ' gen' : ''}`}
                data-testid={`board-card-${slot.id}`}
              >
                <button
                  type="button"
                  style={{ width: '100%', textAlign: 'left', display: 'block' }}
                  data-testid={`board-card-open-${slot.id}`}
                  onClick={openDetail}
                >
                  <div className={`stk-mat ${st === 'gen' ? 'gen-mat' : 'dot-mat'}`}>
                    <span
                      className="num-font"
                      style={{ position: 'absolute', top: 6, left: 7, fontSize: 10, color: 'var(--taupe)' }}
                    >
                      #{String(slot.ordinal ?? slot.ord ?? idx + 1).padStart(2, '0')}
                    </span>

                    {isAgentPending && st !== 'gen' && (
                      <span className="status-pill gen" data-testid={`card-agent-pending-${slot.id}`}>
                        <Icon name="spinner" size={9} />
                        <span>{t('s3AgentSlotPending')}</span>
                      </span>
                    )}
                    {st === 'gen' && (
                      <span className="status-pill gen">{t('s3StatusGen')}</span>
                    )}
                    {st === 'failed' && !isAgentPending && (
                      <span className="status-pill failed">{t('s3StatusFailed')}</span>
                    )}
                    {st === 'draft' && (
                      <span className="status-pill draft">{t('s3StatusDraft')}</span>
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
                          {isAgentPending && !slot.active_job
                            ? t('s3AgentSlotPending')
                            : `${stageLabel} · ${progress}%`}
                        </span>
                      </div>
                    ) : st === 'draft' || !thumbUrl ? (
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: 5,
                          color: 'var(--taupe-soft)',
                        }}
                      >
                        <Icon name="sparkle" size={22} color="#C7B9A8" />
                        <span style={{ fontSize: 10.5, fontWeight: 600 }}>{t('s3DraftMatHint')}</span>
                      </div>
                    ) : (
                      <CachedStickerImg
                        src={thumbUrl}
                        alt={getSlotName(slot)}
                        className="sticker-img"
                        style={{ width: 96, height: 96 }}
                      />
                    )}
                  </div>

                  <div style={{ padding: '7px 4px 2px' }}>
                    <div className="sec-row" style={{ gap: 4 }}>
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
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        {openCount > 0 && (
                          <span
                            className="info-pill num-font"
                            style={{ padding: '1px 5px', fontSize: 9.5, gap: 2 }}
                            data-testid={`card-comment-count-${slot.id}`}
                          >
                            <Icon name="comment" size={9} color="var(--sky-deep)" />
                            <span>{openCount}</span>
                          </span>
                        )}
                        {champion?.seq !== undefined && (
                          <span className="num-font" style={{ fontSize: 10, color: 'var(--taupe-soft)' }}>
                            v{champion.seq}
                          </span>
                        )}
                      </div>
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
                  </div>
                </button>

                {challenger.showPkAction && (
                  <div style={{ marginTop: 6, display: 'flex' }}>
                    <button
                      type="button"
                      className="safe-pill"
                      style={{ width: '100%', justifyContent: 'center', padding: '4px 8px', fontSize: 10.5 }}
                      data-testid={`pk-btn-${slot.id}`}
                      onClick={() =>
                        pushSubScreen({
                          type: 'version-pk',
                          slotId: slot.id,
                          leftId: challenger.adoptedChampionId || challenger.pendingThread?.base_candidate_id || undefined,
                          rightId: challenger.pendingThread?.new_candidate_id || undefined,
                        })
                      }
                    >
                      {challenger.pendingThread?.new_seq
                        ? t('s3ActionPk', { seq: challenger.pendingThread.new_seq })
                        : t('s3ActionPkVersions', { count: challenger.versionCount })}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Header Pending Comments Inbox & One-Tap Send All to AI Modal */}
      {inboxOpen && (
        <ModalPortal>
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('s3CommentsInboxTitle')}
          onClick={closeCommentsInbox}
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
                onClick={closeCommentsInbox}
              >
                <Icon name="close" size={14} />
              </button>
            </div>

            {inboxLoading ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--taupe)', fontSize: 12.5 }}>
                {t('loading')}
              </div>
            ) : (
              <>
                {/* Global Revision Comment + Modify All Stickers Toggle */}
                <div
                  className="card"
                  style={{
                    padding: '12px 13px',
                    marginBottom: 12,
                    borderColor: applyAllSlots || batchPlan.hasGlobalComment ? 'var(--persimmon-ring)' : 'var(--border)',
                    background: applyAllSlots
                      ? 'linear-gradient(180deg, #FFFDF9 0%, var(--persimmon-soft) 100%)'
                      : 'var(--card)',
                  }}
                  data-testid="global-comment-card"
                >
                  <div className="sec-row" style={{ marginBottom: 8 }}>
                    <span className="sec-label">
                      <Icon name="sparkle" size={13} color="var(--persimmon)" />
                      <span>{t('s3GlobalCommentTitle')}</span>
                    </span>
                    <span
                      className={applyAllSlots && batchPlan.allSlotIds.length > 0 ? 'warn-pill num-font' : 'soft-pill num-font'}
                      style={{ fontSize: 10.5 }}
                      data-testid="global-comment-scope-pill"
                    >
                      {applyAllSlots && batchPlan.allSlotIds.length > 0
                        ? t('s3GlobalCommentScopeAll', { count: batchPlan.targetSlotIds.length })
                        : batchPlan.commentedSlotIds.length > 0
                          ? t('s3GlobalCommentScopePending', { count: batchPlan.commentedSlotIds.length })
                          : t('s3GlobalCommentScopeNone')}
                    </span>
                  </div>

                  <textarea
                    className="sf-textarea"
                    style={{ minHeight: 74, background: '#FFFFFF' }}
                    maxLength={4000}
                    disabled={sendingBatchComments || batchPlan.allSlotIds.length === 0}
                    placeholder={t('s3GlobalCommentPlaceholder')}
                    value={globalComment}
                    onChange={(e) => setGlobalComment(e.target.value)}
                    data-testid="global-comment-input"
                  />

                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={applyAllSlots}
                    disabled={sendingBatchComments || batchPlan.allSlotIds.length === 0}
                    onClick={() => {
                      void hapticTap();
                      setApplyAllSlots((prev) => !prev);
                    }}
                    style={{
                      width: '100%',
                      marginTop: 10,
                      padding: '9px 10px',
                      borderRadius: 13,
                      border: `1.2px solid ${applyAllSlots ? 'var(--persimmon-ring)' : '#E7DEC9'}`,
                      background: applyAllSlots ? '#FFF9F5' : 'var(--washi)',
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 10,
                      textAlign: 'left',
                    }}
                    data-testid="modify-all-checkbox"
                  >
                    <span
                      className={`slot-check${applyAllSlots ? ' checked' : ''}`}
                      style={{ marginTop: 1 }}
                      aria-hidden="true"
                    >
                      {applyAllSlots && <Icon name="check" size={12} strokeWidth={3} />}
                    </span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: 'block', fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>
                        {t('s3ModifyAllLabel')}
                      </span>
                      <span style={{ display: 'block', fontSize: 11.5, color: 'var(--taupe)', marginTop: 2, lineHeight: 1.4 }}>
                        {batchPlan.allSlotIds.length > 0
                          ? t('s3ModifyAllHint', { total: batchPlan.allSlotIds.length })
                          : t('s3ModifyAllHintNoSlots')}
                      </span>
                    </span>
                  </button>
                </div>

                {/* Per-Sticker Pending Comments */}
                {inboxComments.length === 0 ? (
                  <div className="card" style={{ padding: 16, textAlign: 'center', color: 'var(--taupe)', fontSize: 12, lineHeight: 1.5 }}>
                    {t('s3CommentsEmpty')}
                  </div>
                ) : (
                  <>
                    <div className="sec-label" style={{ marginBottom: 8 }}>
                      {t('s3IndividualCommentsLabel', { count: inboxComments.length })}
                    </div>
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
                            disabled={sendingBatchComments || deletingCommentIds.has(item.id)}
                            style={{ color: 'var(--taupe-soft)', padding: 3 }}
                            onClick={() => void handleDeleteComment(item.id, item.slot_id)}
                            data-testid={`delete-inbox-comment-${item.id}`}
                          >
                            <Icon name={deletingCommentIds.has(item.id) ? 'spinner' : 'trash'} size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {batchPlan.disabledReason === 'need_apply_all_for_global' && (
                  <div
                    style={{
                      marginTop: 12,
                      padding: '8px 11px',
                      borderRadius: 12,
                      background: 'var(--amber-soft)',
                      border: '1px solid var(--amber-ring)',
                      color: 'var(--amber-deep)',
                      fontSize: 11.5,
                      fontWeight: 600,
                      lineHeight: 1.45,
                    }}
                    data-testid="batch-comments-hint"
                  >
                    {t('s3NeedApplyAllForGlobalHint', { total: batchPlan.allSlotIds.length })}
                  </div>
                )}

                {batchPlan.disabledReason === 'need_global_for_all' && (
                  <div
                    style={{
                      marginTop: 12,
                      padding: '8px 11px',
                      borderRadius: 12,
                      background: 'var(--amber-soft)',
                      border: '1px solid var(--amber-ring)',
                      color: 'var(--amber-deep)',
                      fontSize: 11.5,
                      fontWeight: 600,
                      lineHeight: 1.45,
                    }}
                    data-testid="batch-comments-hint"
                  >
                    {t('s3NeedGlobalForAllHint', { uncommented: batchPlan.uncommentedTargetCount })}
                  </div>
                )}

                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: '100%', height: 46, marginTop: 14, fontSize: 14 }}
                  disabled={sendingBatchComments || !batchPlan.canSubmit}
                  onClick={() => void handleSendAllCommentsToAi()}
                  data-testid="send-all-comments-btn"
                >
                  <Icon name={sendingBatchComments ? 'spinner' : 'send'} size={15} />
                  <span>
                    {sendingBatchComments
                      ? t('s5Sending')
                      : applyAllSlots && batchPlan.targetSlotIds.length > 0
                        ? t('s3SendModifyAllBtn', { slots: batchPlan.targetSlotIds.length })
                        : batchPlan.hasGlobalComment && batchPlan.targetSlotIds.length > 0
                          ? t('s3SendCommentsWithGlobalBtn', { slots: batchPlan.targetSlotIds.length })
                          : inboxComments.length > 0
                            ? t('s3SendAllCommentsBtn', { count: inboxComments.length })
                            : t('s3SendBatchBtnEmpty')}
                  </span>
                </button>
              </>
            )}

            {pendingAdoptionThreads.length > 0 && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <div className="sec-label" style={{ marginBottom: 8 }}>
                  {t('s3RepliedReadyTitle', { count: pendingAdoptionThreads.length })}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {pendingAdoptionThreads.map((th) => {
                    const targetSlot = th.slot_id ? slotById.get(th.slot_id) : undefined;
                    return (
                      <div key={th.id} className="thread-card">
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 700, color: '#105A44' }}>
                            {t('s5ThreadRepliedTitle', {
                              ord: String(th.slot_ord ?? targetSlot?.ordinal ?? targetSlot?.ord ?? 1).padStart(2, '0'),
                              caption: th.slot_caption || (targetSlot ? getSlotName(targetSlot) : '') || th.subject,
                              seq: th.new_seq ?? 2,
                            })}
                          </div>
                        </div>
                        {th.slot_id && (
                          <button
                            type="button"
                            className="btn btn-mint btn-sm"
                            disabled={sendingBatchComments}
                            onClick={() => {
                              closeCommentsInbox();
                              pushSubScreen({
                                type: 'version-pk',
                                slotId: th.slot_id!,
                                leftId: getAdoptedChampionId(targetSlot) || th.base_candidate_id || undefined,
                                rightId: th.new_candidate_id || undefined,
                              });
                            }}
                          >
                            {t('s5GoPkAdopt')}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
        </ModalPortal>
      )}
      {/* Confirm Cancel In-Progress Task Modal */}
      {confirmCancelKind && (
        <ModalPortal>
        <div
          className="modal-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={confirmCancelKind === 'batch' ? t('s3CancelBatchTitle') : t('s3CancelAgentTitle')}
          onClick={() => {
            if (!cancellingTask) setConfirmCancelKind(null);
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="confirm-cancel-task-modal"
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 13,
                  background: 'var(--danger-soft)',
                  border: '1px solid var(--danger-ring)',
                  color: 'var(--danger)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Icon name="alert" size={18} />
              </div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>
                {confirmCancelKind === 'batch' ? t('s3CancelBatchTitle') : t('s3CancelAgentTitle')}
              </div>
            </div>
            <p style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.55 }}>
              {confirmCancelKind === 'batch' ? t('s3CancelBatchBody') : t('s3CancelAgentBody')}
            </p>
            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={cancellingTask}
                onClick={() => setConfirmCancelKind(null)}
                data-testid="keep-task-btn"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger-soft"
                style={{ flex: 1.2, fontWeight: 700 }}
                disabled={cancellingTask}
                onClick={() => void handleConfirmCancelTask()}
                data-testid="confirm-cancel-task-btn"
              >
                <Icon name={cancellingTask ? 'spinner' : 'close'} size={15} />
                <span>{cancellingTask ? t('s3CancellingTask') : t('s3ConfirmCancelTaskBtn')}</span>
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
}
