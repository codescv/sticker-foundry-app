import { useEffect, useMemo, useRef, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { ModalPortal } from '../components/ModalPortal';
import { errorText } from '../i18n/errors';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { resolveGifPreviewUrl } from '../net/batchProgress';
import { getSlotName } from '../net/slotLabels';
import type { SlotCandidate } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

interface VersionPkModalProps {
  slotId: string;
  leftId?: string;
  rightId?: string;
}

type BackdropMode = 'checker' | 'wechat_light' | 'wechat_dark';

export function VersionPkModal({ slotId, leftId, rightId }: VersionPkModalProps) {
  const t = useT();
  const popSubScreen = useUiStore((s) => s.popSubScreen);
  const showToast = useUiStore((s) => s.showToast);

  const slots = useStudioStore((s) => s.slots);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const slot = slots.find((s) => s.id === slotId);

  const [candidates, setCandidates] = useState<SlotCandidate[]>(slot?.candidates ?? []);
  const [loading, setLoading] = useState(true);
  const [selectedRightId, setSelectedRightId] = useState<string | null>(rightId ?? null);
  const [backdrop, setBackdrop] = useState<BackdropMode>('checker');
  const [busy, setBusy] = useState(false);
  const [confirmDeleteCand, setConfirmDeleteCand] = useState<SlotCandidate | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const actionLockRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void getRuntime()
      .api.getSlotCandidates(slotId)
      .then((list) => {
        if (!cancelled) setCandidates(list);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [slotId]);

  const sortedCandidates = useMemo(
    () => [...candidates].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0)),
    [candidates],
  );

  const adoptedChampionId =
    slot?.champion_id ||
    slot?.champion_candidate_id ||
    slot?.champion?.id ||
    sortedCandidates.find((c) => c.is_champion)?.id ||
    null;

  const isAdopted = (cand: SlotCandidate): boolean =>
    Boolean((adoptedChampionId && cand.id === adoptedChampionId) || cand.is_champion);

  const leftCand =
    sortedCandidates.find(isAdopted) ??
    sortedCandidates.find((c) => c.id === leftId) ??
    sortedCandidates.find((c) => c.id !== selectedRightId) ??
    sortedCandidates[0] ??
    null;

  const rightCand =
    (selectedRightId
      ? sortedCandidates.find((c) => c.id === selectedRightId && c.id !== leftCand?.id)
      : null) ??
    sortedCandidates.find(
      (c) => c.id !== leftCand?.id && c.status !== 'rejected' && c.state !== 'rejected',
    ) ??
    sortedCandidates.find((c) => c.id !== leftCand?.id) ??
    null;

  const backdropClass =
    backdrop === 'wechat_light'
      ? 'wysiwyg-bg-wechat-light'
      : backdrop === 'wechat_dark'
        ? 'wysiwyg-bg-wechat-dark'
        : 'wysiwyg-bg-checker';

  const handleAdopt = async (winner: SlotCandidate, loser?: SlotCandidate | null) => {
    if (busy || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy(true);
    try {
      const api = getRuntime().api;
      let pkId: string | undefined;
      try {
        const contenders = [...new Set([winner.id, ...(loser?.id ? [loser.id] : [])])];
        if (contenders.length >= 2) {
          const res = await api.submitPkVote(slotId, {
            contenders,
            verdict: 'win',
            winner_id: winner.id,
            promote: true,
            override_qa: true,
          });
          pkId = res?.match_id || res?.pk_id || res?.id;
        } else {
          await api.promoteCandidate(slotId, winner.id, { override_qa: true });
        }
      } catch {
        await api.promoteCandidate(slotId, winner.id, { override_qa: true });
      }

      void hapticSuccess();
      await refreshProjectData();

      showToast(t('pkAdoptedToast', { seq: winner.seq }), 'mint', {
        durationMs: 6000,
        ...(pkId
          ? {
              actionLabel: t('pkUndoAction', { sec: 6 }),
              onAction: () => {
                void api
                  .undoPk(pkId!)
                  .then(() => {
                    showToast(t('pkUndoneToast'), 'ink');
                    return refreshProjectData();
                  })
                  .catch(() => undefined);
              },
            }
          : {}),
      });
      popSubScreen();
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      actionLockRef.current = false;
      setBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDeleteCand || deletingId || isAdopted(confirmDeleteCand)) return;
    const target = confirmDeleteCand;
    setDeletingId(target.id);
    try {
      await getRuntime().api.deleteCandidate(target.id);
      setCandidates((prev) => prev.filter((c) => c.id !== target.id));
      if (selectedRightId === target.id) {
        setSelectedRightId(null);
      }
      setConfirmDeleteCand(null);
      void hapticSuccess();
      showToast(t('pkDeletedToast', { seq: target.seq }), 'mint');
      void refreshProjectData();
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }} data-testid="screen-version-pk">
      <div className="sub-nav">
        <div className="sub-nav-left">
          <button
            type="button"
            className="icon-btn sm"
            onClick={() => popSubScreen()}
            aria-label={t('back')}
            data-testid="pk-back-btn"
          >
            <Icon name="chevron-left" size={16} />
          </button>
          <span className="sub-nav-title">
            {t('pkTitle')}{' '}
            {slot ? `· #${String(slot.ordinal ?? slot.ord ?? 1).padStart(2, '0')} ${getSlotName(slot)}` : ''}
          </span>
        </div>

        <span className="soft-pill num-font" data-testid="pk-version-count">
          {t('pkVersionCount', { count: sortedCandidates.length })}
        </span>
      </div>

      <div className="sf-scroll sub-screen">
        {/* Backdrop Switcher for Dark/Light WeChat Edge Inspection */}
        <div className="sec-row" style={{ marginBottom: 10 }}>
          <div className="seg-toggle">
            {(
              [
                { id: 'checker', label: t('s4BgChecker') },
                { id: 'wechat_light', label: t('s4BgWechatLight') },
                { id: 'wechat_dark', label: t('s4BgWechatDark') },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`seg-opt${backdrop === opt.id ? ' active' : ''}`}
                data-testid={`pk-bg-${opt.id}`}
                onClick={() => setBackdrop(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Top Side-by-Side Live GIF PK Arena */}
        {loading && sortedCandidates.length === 0 ? (
          <div className="card" style={{ padding: 24, textAlign: 'center', color: 'var(--taupe)', fontSize: 13 }}>
            {t('loading')}
          </div>
        ) : leftCand && rightCand ? (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            {[
              {
                side: 'left' as const,
                role: isAdopted(leftCand) ? t('pkChampion') : t('pkComparingBadge'),
                cand: leftCand,
                accent: 'var(--persimmon-deep)',
              },
              {
                side: 'right' as const,
                role: isAdopted(rightCand) ? t('pkChampion') : t('pkChallenger'),
                cand: rightCand,
                accent: 'var(--mint-deep)',
              },
            ].map((item) => {
              const gifUrl = resolveGifPreviewUrl(item.cand);
              return (
                <div
                  key={item.cand.id}
                  className="card"
                  style={{
                    padding: 10,
                    borderColor: item.side === 'right' ? 'var(--mint-ring)' : undefined,
                  }}
                  data-testid={`pk-card-${item.side}`}
                >
                  <div className="sec-row" style={{ marginBottom: 8 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: item.accent }}>{item.role}</span>
                    <span className="soft-pill num-font">v{item.cand.seq}</span>
                  </div>
                  <div
                    className={backdropClass}
                    style={{
                      width: '100%',
                      aspectRatio: '1 / 1',
                      borderRadius: 15,
                      border: '1px solid #ECE3D7',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      overflow: 'hidden',
                    }}
                  >
                    <CachedStickerImg
                      src={gifUrl}
                      alt={`v${item.cand.seq}`}
                      className="sticker-img"
                      testId={`pk-gif-${item.side}`}
                      style={{ width: '92%', height: '92%', objectFit: 'contain' }}
                    />
                  </div>
                  <div
                    style={{
                      marginTop: 8,
                      fontSize: 11.5,
                      color: 'var(--ink-2)',
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {item.cand.label || `v${item.cand.seq}`}
                  </div>
                  {typeof item.cand.bytes_240 === 'number' && (
                    <div className="num-font" style={{ fontSize: 10.5, color: 'var(--taupe-soft)', marginTop: 2 }}>
                      {Math.round(item.cand.bytes_240 / 1024)} KB
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : leftCand && !isAdopted(leftCand) ? (
          <div className="card" style={{ padding: 12, borderColor: 'var(--mint-ring)' }} data-testid="pk-card-single-unadopted">
            <div className="sec-row" style={{ marginBottom: 8 }}>
              <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--mint-deep)' }}>{t('pkChallenger')}</span>
              <span className="soft-pill num-font">v{leftCand.seq}</span>
            </div>
            <div
              className={backdropClass}
              style={{
                width: '100%',
                maxWidth: 240,
                margin: '0 auto',
                aspectRatio: '1 / 1',
                borderRadius: 15,
                border: '1px solid #ECE3D7',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
              }}
            >
              <CachedStickerImg
                src={resolveGifPreviewUrl(leftCand)}
                alt={`v${leftCand.seq}`}
                className="sticker-img"
                testId="pk-gif-single"
                style={{ width: '92%', height: '92%', objectFit: 'contain' }}
              />
            </div>
          </div>
        ) : (
          <div className="card" style={{ padding: 18, textAlign: 'center', color: 'var(--taupe)', fontSize: 12.5 }}>
            {t('pkNoChallenger')}
          </div>
        )}

        {/* All Versions Full Live GIF Grid (with Delete button on every non-adopted version) */}
        {sortedCandidates.length > 0 && (
          <section style={{ marginTop: 16 }} data-testid="pk-all-versions">
            <div className="sec-row" style={{ marginBottom: 4 }}>
              <span className="sec-label">{t('pkAllVersionsTitle', { count: sortedCandidates.length })}</span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--taupe)', marginBottom: 10 }}>
              {t('pkAllVersionsHint')}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              {sortedCandidates.map((cand) => {
                const adopted = isAdopted(cand);
                const isRight = rightCand?.id === cand.id;
                const isLeft = leftCand?.id === cand.id;
                const isRejected = cand.status === 'rejected' || cand.state === 'rejected';
                const gifUrl = resolveGifPreviewUrl(cand);

                return (
                  <div
                    key={cand.id}
                    className="card"
                    style={{
                      padding: 9,
                      position: 'relative',
                      opacity: isRejected ? 0.72 : 1,
                      borderColor: adopted
                        ? 'var(--persimmon-ring)'
                        : isRight
                          ? 'var(--mint-ring)'
                          : undefined,
                    }}
                    data-testid={`pk-version-item-${cand.id}`}
                  >
                    <div className="sec-row" style={{ marginBottom: 6, gap: 4 }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                        <span className="soft-pill num-font" style={{ fontSize: 10.5 }}>
                          v{cand.seq}
                        </span>
                        {adopted && (
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 700,
                              color: 'var(--persimmon-deep)',
                              background: 'var(--persimmon-soft)',
                              border: '1px solid var(--persimmon-ring)',
                              padding: '1px 6px',
                              borderRadius: 999,
                            }}
                          >
                            {t('pkAdoptedBadge')}
                          </span>
                        )}
                        {!adopted && isRight && (
                          <span className="safe-pill" style={{ fontSize: 9.5, padding: '1px 6px' }}>
                            {t('pkComparingBadge')}
                          </span>
                        )}
                        {!adopted && !isRight && isRejected && (
                          <span className="soft-pill" style={{ fontSize: 9.5, padding: '1px 6px' }}>
                            {t('pkRejectedBadge')}
                          </span>
                        )}
                      </div>

                      {!adopted && (
                        <button
                          type="button"
                          aria-label={t('pkDeleteBtn')}
                          disabled={Boolean(deletingId) || busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            void hapticTap();
                            setConfirmDeleteCand(cand);
                          }}
                          data-testid={`pk-delete-ver-${cand.id}`}
                          style={{
                            width: 26,
                            height: 26,
                            borderRadius: 8,
                            background: 'var(--danger-soft)',
                            border: '1px solid var(--danger-ring)',
                            color: 'var(--danger)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                          }}
                        >
                          <Icon name="trash" size={12} />
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      style={{ width: '100%', textAlign: 'left', display: 'block' }}
                      onClick={() => {
                        void hapticTap();
                        if (!isLeft) {
                          setSelectedRightId(cand.id);
                        }
                      }}
                      data-testid={`pk-select-ver-${cand.id}`}
                    >
                      <div
                        className={backdropClass}
                        style={{
                          width: '100%',
                          aspectRatio: '1 / 1',
                          borderRadius: 13,
                          border: '1px solid #ECE3D7',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          overflow: 'hidden',
                        }}
                      >
                        <CachedStickerImg
                          src={gifUrl}
                          alt={`v${cand.seq}`}
                          className="sticker-img"
                          testId={`pk-ver-gif-${cand.id}`}
                          style={{ width: '90%', height: '90%', objectFit: 'contain' }}
                        />
                      </div>

                      <div
                        style={{
                          marginTop: 7,
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: 'var(--ink-2)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {cand.label || `v${cand.seq}`}
                      </div>
                      {typeof cand.bytes_240 === 'number' && (
                        <div className="num-font" style={{ fontSize: 10, color: 'var(--taupe-soft)', marginTop: 1 }}>
                          {Math.round(cand.bytes_240 / 1024)} KB
                        </div>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {/* Bottom Bar: Adopt Left / Adopt Right + Delete Non-Adopted Right Version */}
      {leftCand && rightCand ? (
        <div className="bottom-bar" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ flex: 1, height: 46 }}
              disabled={busy}
              onClick={() => void handleAdopt(leftCand, rightCand)}
              data-testid="pk-adopt-left-btn"
            >
              <span>
                {t('pkAdoptLeft')} (v{leftCand.seq})
              </span>
            </button>
            <button
              type="button"
              className="btn btn-mint"
              style={{ flex: 1.2, height: 46 }}
              disabled={busy}
              onClick={() => void handleAdopt(rightCand, leftCand)}
              data-testid="pk-adopt-right-btn"
            >
              <Icon name="check" size={15} strokeWidth={2.6} />
              <span>
                {t('pkAdoptRight')} (v{rightCand.seq})
              </span>
            </button>
          </div>
          {!isAdopted(rightCand) && (
            <button
              type="button"
              className="btn btn-danger-soft btn-sm"
              style={{ width: '100%' }}
              disabled={busy || Boolean(deletingId)}
              onClick={() => {
                void hapticTap();
                setConfirmDeleteCand(rightCand);
              }}
              data-testid="pk-delete-right-btn"
            >
              <Icon name="trash" size={13} />
              <span>
                {t('pkDeleteBtn')} (v{rightCand.seq})
              </span>
            </button>
          )}
        </div>
      ) : leftCand && !isAdopted(leftCand) ? (
        <div className="bottom-bar">
          <button
            type="button"
            className="btn btn-mint"
            style={{ width: '100%', height: 46 }}
            disabled={busy}
            onClick={() => void handleAdopt(leftCand, null)}
            data-testid="pk-adopt-single-btn"
          >
            <Icon name="check" size={15} strokeWidth={2.6} />
            <span>
              {t('pkAdoptRight')} (v{leftCand.seq})
            </span>
          </button>
        </div>
      ) : null}

      {/* In-App Delete Non-Adopted Version Confirmation Modal */}
      {confirmDeleteCand && (
        <ModalPortal>
        <div
          className="modal-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={t('pkDeleteConfirmTitle')}
          onClick={() => {
            if (!deletingId) setConfirmDeleteCand(null);
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="confirm-delete-ver-modal"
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
                <Icon name="trash" size={18} />
              </div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>{t('pkDeleteConfirmTitle')}</div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
              <div
                className={backdropClass}
                style={{
                  width: 56,
                  height: 56,
                  borderRadius: 12,
                  border: '1px solid #EAE0D2',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  overflow: 'hidden',
                }}
              >
                <CachedStickerImg
                  src={resolveGifPreviewUrl(confirmDeleteCand)}
                  alt={`v${confirmDeleteCand.seq}`}
                  style={{ width: 50, height: 50, objectFit: 'contain' }}
                />
              </div>
              <p style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5 }}>
                {t('pkDeleteConfirmBody', {
                  seq: confirmDeleteCand.seq,
                  label: confirmDeleteCand.label || `v${confirmDeleteCand.seq}`,
                })}
              </p>
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={Boolean(deletingId)}
                onClick={() => setConfirmDeleteCand(null)}
                data-testid="cancel-delete-ver-btn"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger-soft"
                style={{ flex: 1.2, fontWeight: 700 }}
                disabled={Boolean(deletingId)}
                onClick={() => void handleConfirmDelete()}
                data-testid="confirm-delete-ver-btn"
              >
                <Icon name="trash" size={15} />
                <span>{deletingId ? t('pkDeleting') : t('delete')}</span>
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
}
