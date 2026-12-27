import { useMemo, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { formatChipLabel } from '../i18n/chips';
import { errorText } from '../i18n/errors';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { getSlotCaption, getSlotName, hasDistinctCaption, isTextlessSlot } from '../net/slotLabels';
import type { StickerSlot } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

type BoardFilter = 'all' | 'pass' | 'warn' | 'gen';

function slotStatus(slot: StickerSlot): 'pass' | 'warn' | 'awaiting_pick' | 'gen' {
  const st =
    slot.status ||
    slot.state ||
    slot.champion?.status ||
    slot.champion?.state ||
    slot.latest_candidate?.status ||
    slot.latest_candidate?.state;
  if (st === 'awaiting_pick' || slot.awaiting_pick_candidate_id || (slot.awaiting_picks && slot.awaiting_picks.length > 0)) {
    return 'awaiting_pick';
  }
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

export function StickerBoardScreen() {
  const t = useT();
  const pushSubScreen = useUiStore((s) => s.pushSubScreen);
  const showToast = useUiStore((s) => s.showToast);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const slots = useStudioStore((s) => s.slots);
  const batches = useStudioStore((s) => s.batches);
  const threads = useStudioStore((s) => s.threads);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const latestBatch = batches[0] ?? null;

  const [filter, setFilter] = useState<BoardFilter>('all');
  const [acceptingTop, setAcceptingTop] = useState(false);

  const counts = useMemo(() => {
    let pass = 0;
    let warn = 0;
    let gen = 0;
    let awaitingPick = 0;
    for (const s of slots) {
      const k = slotStatus(s);
      if (k === 'pass') pass += 1;
      else if (k === 'warn') warn += 1;
      else if (k === 'awaiting_pick') {
        awaitingPick += 1;
        gen += 1;
      } else {
        gen += 1;
      }
    }
    return { all: slots.length, pass, warn, gen, awaitingPick };
  }, [slots]);

  const filteredSlots = useMemo(() => {
    if (filter === 'all') return slots;
    return slots.filter((s) => {
      const k = slotStatus(s);
      if (filter === 'gen') return k === 'gen' || k === 'awaiting_pick';
      return k === filter;
    });
  }, [slots, filter]);

  const repliedThreads = threads.filter((th) => th.status === 'replied');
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
  const batchCompleted = latestBatch?.state === 'completed' || latestBatch?.state === 'done';
  const pct =
    batchTotal > 0 ? Math.min(100, Math.round((Math.min(batchDone, batchTotal) / batchTotal) * 100)) : 0;

  const stageOrder = ['keyframe', 'video', 'matte', 'qa'] as const;
  const activeStageIdx = latestBatch?.stage
    ? Math.max(0, stageOrder.indexOf(latestBatch.stage as (typeof stageOrder)[number]))
    : 3;

  const handleAcceptAllTop = async () => {
    if (!latestBatch || acceptingTop) return;
    setAcceptingTop(true);
    try {
      await getRuntime().api.acceptTopKeyframes(latestBatch.id);
      void hapticSuccess();
      showToast(t('s3AcceptTopDone'), 'mint');
      await refreshProjectData(activeProjectId ?? undefined);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setAcceptingTop(false);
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
            aria-label={t('s5Title')}
            onClick={() => {
              const target = slots[0];
              pushSubScreen({
                type: 'agent-email',
                scope: target ? 'slot' : 'master',
                slotId: target?.id,
                candidateId: target?.champion?.id || target?.champion_candidate_id || undefined,
              });
            }}
          >
            <Icon name="sparkle" size={17} />
            {repliedThreads.length > 0 && <span className="badge-dot">{repliedThreads.length}</span>}
          </button>
        </div>
      </header>

      {/* Live Batch Progress Banner */}
      {latestBatch && (
        <section className="s3-banner" data-testid="batch-progress-banner">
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
        </section>
      )}

      {/* Keyframe Gate CTA Banner */}
      {(counts.awaitingPick > 0 || (latestBatch?.awaiting_pick ?? 0) > 0 || (latestBatch?.job_counts?.gated ?? 0) > 0) && latestBatch && (
        <section
          className="card"
          style={{
            marginTop: 10,
            padding: '11px 13px',
            background: 'var(--amber-soft)',
            borderColor: 'var(--amber-ring)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
          data-testid="accept-top-banner"
        >
          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--amber-deep)' }}>
            {t('s3AcceptTopTitle', {
              count: Math.max(counts.awaitingPick, latestBatch.awaiting_pick ?? 0, latestBatch.job_counts?.gated ?? 0),
            })}
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={acceptingTop}
            onClick={() => void handleAcceptAllTop()}
            data-testid="accept-top-keyframes-btn"
          >
            <Icon name="check" size={13} strokeWidth={2.6} />
            <span>{t('s3AcceptTopBtn')}</span>
          </button>
        </section>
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
            const awaitingCandId = slot.awaiting_pick_candidate_id || slot.awaiting_picks?.[0]?.id || champion?.id;
            const thumbUrl =
              slot.gif240_url ||
              slot.thumb240_url ||
              champion?.gif240_url ||
              champion?.thumb240_url ||
              champion?.thumb_url ||
              champion?.gif480_url ||
              slot.gif480_url ||
              slot.nocap_url;
            const repliedThread = repliedThreads.find((th) => th.slot_id === slot.id);
            const hasChallenger = Boolean(
              repliedThread?.new_candidate_id ||
                slot.has_unread_challenger ||
                (slot.candidate_count ?? 0) > 1 ||
                (slot.candidates && slot.candidates.length > 1),
            );
            const firstQaIssue =
              slot.qa_issues?.[0] || slot.champion?.qa?.issues?.[0]?.code;
            const progress = Math.max(0, Math.min(100, Math.round((slot.progress ?? 0.65) * (slot.progress && slot.progress <= 1 ? 100 : 1))));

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
                    if (st === 'awaiting_pick' && awaitingCandId) {
                      pushSubScreen({
                        type: 'keyframe-pick',
                        slotId: slot.id,
                        candidateId: awaitingCandId,
                      });
                    } else {
                      pushSubScreen({
                        type: 'fine-tune',
                        slotId: slot.id,
                        candidateId: championId || undefined,
                      });
                    }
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
                  {st === 'awaiting_pick' && (
                    <span className="qa-pill warn">
                      <Icon name="sparkle" size={9} />
                      <span>{t('s3QaAwaiting')}</span>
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

                  <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'nowrap' }}>
                    {st === 'awaiting_pick' && awaitingCandId ? (
                      <button
                        type="button"
                        className="soft-pill"
                        style={{ flex: 1, justifyContent: 'center', padding: '4px 7px', fontSize: 10.5, background: 'var(--amber-soft)', color: 'var(--amber-deep)' }}
                        data-testid={`pick-frame-btn-${slot.id}`}
                        onClick={() =>
                          pushSubScreen({
                            type: 'keyframe-pick',
                            slotId: slot.id,
                            candidateId: awaitingCandId,
                          })
                        }
                      >
                        {t('s3ActionPickFrame')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="soft-pill white"
                        style={{ flex: 1, justifyContent: 'center', padding: '4px 6px', fontSize: 10.5, minWidth: 0 }}
                        data-testid={`finetune-btn-${slot.id}`}
                        onClick={() =>
                          pushSubScreen({
                            type: 'fine-tune',
                            slotId: slot.id,
                            candidateId: championId || undefined,
                          })
                        }
                      >
                        <Icon name="sliders" size={10} color="var(--persimmon)" />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{t('s3ActionFineTune')}</span>
                      </button>
                    )}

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
                      className="soft-pill white"
                      style={{ padding: '4px 6px', flexShrink: 0 }}
                      aria-label={t('s3ActionEmail')}
                      data-testid={`email-btn-${slot.id}`}
                      onClick={() =>
                        pushSubScreen({
                          type: 'agent-email',
                          scope: 'slot',
                          slotId: slot.id,
                          candidateId: championId || undefined,
                        })
                      }
                    >
                      <Icon name="sparkle" size={11} color="var(--sky)" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
