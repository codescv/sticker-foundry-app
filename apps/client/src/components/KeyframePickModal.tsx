import { useEffect, useState } from 'react';
import { errorText } from '../i18n/errors';
import { getSlotName } from '../net/slotLabels';
import type { SlotCandidate } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';
import { CachedStickerImg } from './CachedStickerImg';
import { Icon } from './Icons';

interface KeyframePickModalProps {
  slotId: string;
  candidateId: string;
}

export function KeyframePickModal({ slotId, candidateId }: KeyframePickModalProps) {
  const t = useT();
  const popSubScreen = useUiStore((s) => s.popSubScreen);
  const showToast = useUiStore((s) => s.showToast);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const slots = useStudioStore((s) => s.slots);

  const slot = slots.find((s) => s.id === slotId);
  const [candidate, setCandidate] = useState<SlotCandidate | null>(null);
  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getRuntime()
      .api.getCandidate(candidateId)
      .then((c) => {
        if (cancelled) return;
        setCandidate(c);
        const rec = c.keyframes?.find((k) => k.recommended)?.index ?? c.keyframes?.[0]?.index ?? 0;
        setSelectedIdx(rec);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [candidateId]);

  const keyframes = candidate?.keyframes?.length
    ? candidate.keyframes
    : (candidate?.gate?.options ?? []).map((opt, idx) => ({
        index: idx,
        asset_id: opt.asset_id,
        url: opt.url,
        score: opt.score,
        recommended: idx === 0 || Boolean(opt.gate_ok),
      }));

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      const picked = keyframes.find((k) => k.index === selectedIdx);
      await getRuntime().api.selectKeyframe(candidateId, {
        index: selectedIdx,
        ...(picked?.asset_id ? { asset_id: picked.asset_id } : {}),
      });
      showToast(t('kfSelectedToast'), 'mint');
      await refreshProjectData();
      popSubScreen();
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }} data-testid="keyframe-pick-screen">
      <div className="sub-nav">
        <div className="sub-nav-left">
          <button type="button" className="icon-btn sm" onClick={() => popSubScreen()} aria-label={t('back')}>
            <Icon name="chevron-left" size={16} />
          </button>
          <span className="sub-nav-title">
            {t('kfTitle')} {slot ? `· #${String(slot.ordinal ?? slot.ord ?? 1).padStart(2, '0')} ${getSlotName(slot)}` : ''}
          </span>
        </div>
      </div>

      <div className="sf-scroll sub-screen">
        <p style={{ fontSize: 12.5, color: 'var(--taupe)', marginBottom: 12 }}>{t('kfSubtitle')}</p>
        <div className="s3-grid">
          {keyframes.map((kf) => {
            const active = selectedIdx === kf.index;
            return (
              <button
                key={kf.index}
                type="button"
                className="card"
                data-testid={`kf-option-${kf.index}`}
                style={{
                  padding: 8,
                  borderColor: active ? 'var(--persimmon)' : undefined,
                  boxShadow: active ? '0 0 0 2px rgba(240, 90, 55, 0.14)' : undefined,
                }}
                onClick={() => setSelectedIdx(kf.index)}
              >
                <div className="stk-mat dot-mat">
                  {kf.recommended && (
                    <span className="status-pill pass">
                      <Icon name="sparkle" size={10} />
                      TOP
                    </span>
                  )}
                  <CachedStickerImg
                    src={kf.url}
                    alt={`Frame ${kf.index + 1}`}
                    className="sticker-img"
                    style={{ width: 96, height: 96 }}
                  />
                </div>
                <div className="sec-row" style={{ marginTop: 8, padding: '0 4px' }}>
                  <span className="num-font" style={{ fontSize: 12 }}>
                    #{kf.index + 1}
                  </span>
                  {typeof kf.score === 'number' && (
                    <span className="sec-meta num-font">{Math.round(kf.score * 100)}%</span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="bottom-bar">
        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%' }}
          disabled={submitting || keyframes.length === 0}
          onClick={() => void handleConfirm()}
          data-testid="kf-confirm-btn"
        >
          <Icon name="check" size={16} />
          <span>{t('kfSelectBtn')}</span>
        </button>
      </div>
    </div>
  );
}
