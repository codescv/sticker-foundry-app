import { useEffect, useRef, useState } from 'react';
import { AtlasPlayer } from '../components/AtlasPlayer';
import { Icon } from '../components/Icons';
import { errorText } from '../i18n/errors';
import { hapticSuccess } from '../native/haptics';
import { getSlotName } from '../net/slotLabels';
import type { AtlasResponse, SlotCandidate } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

interface VersionPkModalProps {
  slotId: string;
  leftId?: string;
  rightId?: string;
}

export function VersionPkModal({ slotId, leftId, rightId }: VersionPkModalProps) {
  const t = useT();
  const popSubScreen = useUiStore((s) => s.popSubScreen);
  const showToast = useUiStore((s) => s.showToast);

  const slots = useStudioStore((s) => s.slots);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const slot = slots.find((s) => s.id === slotId);

  const [candidates, setCandidates] = useState<SlotCandidate[]>(slot?.candidates ?? []);
  const [leftAtlas, setLeftAtlas] = useState<AtlasResponse | null>(null);
  const [rightAtlas, setRightAtlas] = useState<AtlasResponse | null>(null);
  const [playing, setPlaying] = useState(true);
  const [busy, setBusy] = useState(false);
  const actionLockRef = useRef(false);
  const [syncEpoch] = useState(() => performance.now());

  useEffect(() => {
    let cancelled = false;
    void getRuntime()
      .api.getSlotCandidates(slotId)
      .then((list) => {
        if (!cancelled) setCandidates(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [slotId]);

  const leftCand =
    candidates.find((c) => c.id === leftId) ??
    candidates.find((c) => c.id === slot?.champion_id || c.is_champion) ??
    candidates[0] ??
    null;

  const rightCand =
    candidates.find((c) => c.id === rightId && c.id !== leftCand?.id) ??
    [...candidates]
      .filter((c) => c.id !== leftCand?.id && c.status !== 'rejected' && c.state !== 'rejected')
      .sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))[0] ??
    null;

  useEffect(() => {
    let cancelled = false;
    const api = getRuntime().api;
    if (leftCand?.id) {
      void api
        .getCandidateAtlas(leftCand.id, 480)
        .then((res) => {
          if (!cancelled && res.status === 'ready') setLeftAtlas(res);
        })
        .catch(() => undefined);
    }
    if (rightCand?.id) {
      void api
        .getCandidateAtlas(rightCand.id, 480)
        .then((res) => {
          if (!cancelled && res.status === 'ready') setRightAtlas(res);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [leftCand?.id, rightCand?.id]);

  const handleAdopt = async (winner: SlotCandidate, loser?: SlotCandidate | null) => {
    if (busy || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy(true);
    try {
      const api = getRuntime().api;
      let pkId: string | undefined;
      try {
        const contenders = [winner.id, ...(loser?.id ? [loser.id] : [])];
        if (contenders.length >= 2) {
          const res = await api.submitPkVote(slotId, {
            contenders,
            verdict: 'win',
            winner_id: winner.id,
            promote: true,
          });
          pkId = res?.match_id || res?.pk_id || res?.id;
        } else {
          await api.promoteCandidate(slotId, winner.id);
        }
      } catch {
        await api.promoteCandidate(slotId, winner.id);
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

  const handleReject = async (cand: SlotCandidate) => {
    if (busy || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy(true);
    try {
      await getRuntime().api.rejectCandidate(cand.id);
      await refreshProjectData();
      popSubScreen();
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      actionLockRef.current = false;
      setBusy(false);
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
            {t('pkTitle')} {slot ? `· #${String(slot.ordinal ?? slot.ord ?? 1).padStart(2, '0')} ${getSlotName(slot)}` : ''}
          </span>
        </div>

        <button
          type="button"
          className="icon-btn sm"
          onClick={() => setPlaying((p) => !p)}
          aria-label={playing ? 'Pause' : 'Play'}
        >
          <Icon name={playing ? 'pause' : 'play'} size={13} />
        </button>
      </div>

      <div className="sf-scroll sub-screen">
        {!leftCand || !rightCand ? (
          <div className="card" style={{ padding: 24, textAlign: 'center', color: 'var(--taupe)' }}>
            {t('pkNoChallenger')}
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            {[
              { side: 'left', role: t('pkChampion'), cand: leftCand, atlas: leftAtlas, accent: 'var(--taupe)' },
              { side: 'right', role: t('pkChallenger'), cand: rightCand, atlas: rightAtlas, accent: 'var(--mint-deep)' },
            ].map((item) => (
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
                  className="dot-mat"
                  style={{
                    height: 150,
                    borderRadius: 15,
                    border: '1px solid #ECE3D7',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <AtlasPlayer
                    atlas={item.atlas}
                    fallbackUrl={item.cand.gif480_url || item.cand.gif240_url || item.cand.thumb240_url}
                    alt={`v${item.cand.seq}`}
                    size={132}
                    playing={playing}
                    syncEpochMs={syncEpoch}
                  />
                </div>
                <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--ink-2)', fontWeight: 600 }}>
                  {item.cand.label || `v${item.cand.seq}`}
                </div>
                {typeof item.cand.bytes_240 === 'number' && (
                  <div className="num-font" style={{ fontSize: 10.5, color: 'var(--taupe-soft)', marginTop: 2 }}>
                    {Math.round(item.cand.bytes_240 / 1024)} KB
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {leftCand && rightCand && (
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
              <span>{t('pkAdoptLeft')} (v{leftCand.seq})</span>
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
              <span>{t('pkAdoptRight')} (v{rightCand.seq})</span>
            </button>
          </div>
          <button
            type="button"
            className="btn btn-danger-soft btn-sm"
            style={{ width: '100%' }}
            disabled={busy}
            onClick={() => void handleReject(rightCand)}
            data-testid="pk-reject-right-btn"
          >
            {t('pkRejectRight')} (v{rightCand.seq})
          </button>
        </div>
      )}
    </div>
  );
}
