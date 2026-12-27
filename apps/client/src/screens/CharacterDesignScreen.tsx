import { useEffect, useMemo, useRef, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { errorText } from '../i18n/errors';
import { pickImages } from '../native/camera';
import { isValidEmail } from '../native/feedback';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { ApiError } from '../net/api';
import { uploadReferencePhotoToProject } from '../net/mediaUpload';
import type { CharacterRef, MasterIdeationConcept, MasterRunDto } from '../net/types';
import { useAuthStore } from '../store/authStore';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

const STYLE_OPTIONS = [
  { id: 'flat_outline', labelKey: 's1StyleFlat' as const },
  { id: 'watercolor', labelKey: 's1StyleWatercolor' as const },
  { id: 'vinyl_3d', labelKey: 's1Style3d' as const },
];

const ACTIVE_JOB_STATES = new Set(['waiting', 'queued', 'running', 'gated', 'needs_consent']);

interface NormalizedStyleOption {
  id: string;
  title: string;
  description: string;
}

function summarizeRun(run: MasterRunDto): { done: number; total: number; active: boolean; pct: number } {
  const jobs = run.jobs ?? [];
  if (jobs.length === 0) {
    const done = run.state === 'succeeded' || run.state === 'done' ? 1 : 0;
    const active = Boolean(run.state && ACTIVE_JOB_STATES.has(run.state));
    const pct = typeof run.progress === 'number' ? Math.round(run.progress * (run.progress <= 1 ? 100 : 1)) : done * 100;
    return { done, total: 1, active, pct };
  }
  let done = 0;
  let active = false;
  let sumProg = 0;
  for (const j of jobs) {
    if (j.state === 'succeeded') {
      done += 1;
      sumProg += 1;
    } else if (ACTIVE_JOB_STATES.has(j.state)) {
      active = true;
      const p = typeof j.progress === 'number' ? (j.progress > 1 ? j.progress / 100 : j.progress) : 0.25;
      sumProg += Math.max(0.08, Math.min(0.98, p));
    } else if (j.state === 'failed' || j.state === 'cancelled') {
      done += 1;
      sumProg += 1;
    }
  }
  const total = jobs.length;
  const pct = Math.min(100, Math.round((sumProg / total) * 100));
  return { done, total, active, pct };
}

export function CharacterDesignScreen() {
  const t = useT();
  const pushSubScreen = useUiStore((s) => s.pushSubScreen);
  const setProjectModalOpen = useUiStore((s) => s.setProjectModalOpen);
  const showToast = useUiStore((s) => s.showToast);

  const relayOrigin = useAuthStore((s) => s.relayOrigin);
  const deviceToken = useAuthStore((s) => s.deviceToken);
  const agentEmail = useAuthStore((s) => s.agentEmail);
  const connectionState = useAuthStore((s) => s.connectionState);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const masterStudio = useStudioStore((s) => s.masterStudio);
  const threads = useStudioStore((s) => s.threads);
  const refreshMasterOnly = useStudioStore((s) => s.refreshMasterOnly);
  const refreshThreads = useStudioStore((s) => s.refreshThreads);
  const removeMasterRefLocal = useStudioStore((s) => s.removeMasterRefLocal);

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const refs = masterStudio?.refs ?? [];
  const candidates =
    masterStudio?.candidates && masterStudio.candidates.length > 0
      ? masterStudio.candidates
      : refs.filter((r) => r.role === 'master' || r.role === 'master_alt' || (r.kind && r.kind !== 'ref'));
  const uploadedRefs =
    masterStudio?.candidates && masterStudio.candidates.length > 0
      ? refs
      : refs.filter((r) => r.role === 'style_ref' || r.kind === 'ref');

  const lockedMasterId = masterStudio?.locked_master_id ?? masterStudio?.locked_ref_id;
  const lockedMaster =
    candidates.find((r) => r.id === lockedMasterId || Boolean(r.locked) || r.is_master) ??
    candidates[0] ??
    null;

  const initialStyle =
    masterStudio?.ideation?.art_style?.name ||
    masterStudio?.brief?.style ||
    masterStudio?.style ||
    'flat_outline';

  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [selectedStyle, setSelectedStyle] = useState<string>(initialStyle);
  const [customStyleInput, setCustomStyleInput] = useState<string>(
    STYLE_OPTIONS.some((o) => o.id === initialStyle) ? '' : initialStyle,
  );
  const [requirement, setRequirement] = useState('');
  const [ideatingStyle, setIdeatingStyle] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [locking, setLocking] = useState(false);
  const [confirmDeleteCandidate, setConfirmDeleteCandidate] = useState<CharacterRef | null>(null);
  const [deletingCandidateId, setDeletingCandidateId] = useState<string | null>(null);
  const generateLockRef = useRef(false);

  useEffect(() => {
    const serverStyle =
      masterStudio?.ideation?.art_style?.name ||
      masterStudio?.brief?.style ||
      masterStudio?.style;
    if (serverStyle) {
      setSelectedStyle(serverStyle);
      if (!STYLE_OPTIONS.some((o) => o.id === serverStyle)) {
        setCustomStyleInput(serverStyle);
      }
    }
  }, [activeProjectId, masterStudio?.ideation?.art_style?.name, masterStudio?.brief?.style, masterStudio?.style]);

  const heroCandidate =
    candidates.find((c) => c.id === selectedCandidateId) ?? lockedMaster;
  const altCandidates = candidates.filter((c) => c.id !== heroCandidate?.id);
  const isHeroLocked = Boolean(
    heroCandidate &&
      (heroCandidate.id === lockedMasterId ||
        Boolean(heroCandidate.locked) ||
        heroCandidate.is_master),
  );

  // Only show extracted palette when real project/master palette data exists (never fake hardcoded swatches).
  const realPalette = useMemo(() => {
    if (masterStudio?.palette && masterStudio.palette.length > 0) return masterStudio.palette;
    if (activeProject?.palette && activeProject.palette.length > 0) return activeProject.palette;
    const hexes = masterStudio?.ideation?.art_style?.palette_hex;
    if (Array.isArray(hexes) && hexes.length > 0) {
      return hexes.slice(0, 4).map((hex) => ({ name: hex, hex }));
    }
    return [];
  }, [masterStudio?.palette, activeProject?.palette, masterStudio?.ideation?.art_style?.palette_hex]);

  // AI-generated style / concept options from masterStudio.ideation
  const aiStyleOptions = useMemo<NormalizedStyleOption[]>(() => {
    const out: NormalizedStyleOption[] = [];
    const rawConcepts = masterStudio?.ideation?.concepts ?? [];
    rawConcepts.forEach((c, idx) => {
      if (typeof c === 'string') {
        const trimmed = c.trim();
        if (trimmed) out.push({ id: `ai_str_${idx}`, title: trimmed, description: '' });
      } else if (c && typeof c === 'object') {
        const obj = c as MasterIdeationConcept;
        const title = (obj.title || obj.description || '').trim();
        if (title) {
          out.push({
            id: obj.id || `ai_c_${idx}`,
            title,
            description: obj.title && obj.description ? obj.description : '',
          });
        }
      }
    });
    return out;
  }, [masterStudio?.ideation?.concepts]);

  // Character-tab live progress: active/recent Studio master runs + rear-Agent master threads
  const masterRuns = masterStudio?.runs ?? [];
  const activeRun = useMemo(() => {
    const running = masterRuns.find((r) => summarizeRun(r).active);
    return running ?? masterRuns[0] ?? null;
  }, [masterRuns]);
  const activeRunSummary = activeRun ? summarizeRun(activeRun) : null;

  const masterThreads = useMemo(
    () => threads.filter((th) => th.scope === 'master'),
    [threads],
  );
  const pendingMasterThreads = masterThreads.filter((th) => th.status === 'pending');
  const latestMasterThread = masterThreads[0] ?? null;
  const repliedCount = threads.filter((th) => th.status === 'replied').length;

  const resolveEffectiveStyleLabel = (): string => {
    const custom = customStyleInput.trim();
    if (custom) return custom;
    const preset = STYLE_OPTIONS.find((o) => o.id === selectedStyle);
    return preset ? t(preset.labelKey) : selectedStyle;
  };

  const persistStyleToStudio = async (styleValue: string, extraText?: string) => {
    if (!activeProjectId) return;
    const briefRev = masterStudio?.brief_rev ?? 0;
    const ideationRev = masterStudio?.ideation_rev ?? 0;
    const prevBrief = masterStudio?.brief ?? {};
    const prevIdeation = masterStudio?.ideation ?? {};
    const prevArtStyle = prevIdeation.art_style ?? {};
    try {
      await getRuntime().api.updateMasterStudio(activeProjectId, {
        brief_rev: briefRev,
        ideation_rev: ideationRev,
        brief: {
          ...prevBrief,
          style: styleValue,
          ...(extraText !== undefined ? { extra: extraText } : {}),
        },
        ideation: {
          ...prevIdeation,
          art_style: {
            ...prevArtStyle,
            name: styleValue,
          },
          style_edited: true,
        },
      });
      void refreshMasterOnly(activeProjectId);
    } catch {
      // Keep local selection even if studio rev update fails.
    }
  };

  const handleUploadRef = async () => {
    if (!activeProjectId || uploading) return;
    try {
      const files = await pickImages(1, { source: 'gallery' });
      const file = files[0];
      if (!file) return;
      setUploading(true);
      await uploadReferencePhotoToProject({
        relayOrigin,
        deviceToken,
        api: getRuntime().api,
        projectId: activeProjectId,
        file,
      });
      void hapticSuccess();
      showToast(t('s1RefUploaded'), 'mint');
      await refreshMasterOnly(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setUploading(false);
    }
  };

  const handleStylePick = async (styleId: string) => {
    void hapticTap();
    setSelectedStyle(styleId);
    setCustomStyleInput('');
    await persistStyleToStudio(styleId);
  };

  const handleAiStyleOptionPick = async (opt: NormalizedStyleOption) => {
    void hapticTap();
    const label = opt.description ? `${opt.title} — ${opt.description}` : opt.title;
    setSelectedStyle(opt.title);
    setCustomStyleInput(opt.title);
    await persistStyleToStudio(label);
  };

  const handleAiIdeateStyles = async () => {
    if (!activeProjectId || ideatingStyle) return;
    void hapticTap();
    setIdeatingStyle(true);
    try {
      const api = getRuntime().api;
      const styleText = customStyleInput.trim() || resolveEffectiveStyleLabel();
      const extraText = [styleText, requirement.trim()].filter(Boolean).join(' / ');
      // Fetch latest revisions first so quick style edits never collide with 409 STALE_REVISION.
      let currentMaster = await api.getMasterStudio(activeProjectId).catch(() => masterStudio);

      // Save user's custom style/requirement into brief first so Studio ideation has context.
      if (extraText) {
        try {
          await api.updateMasterStudio(activeProjectId, {
            brief_rev: currentMaster?.brief_rev ?? 0,
            ideation_rev: currentMaster?.ideation_rev ?? 0,
            brief: {
              ...(currentMaster?.brief ?? {}),
              extra: extraText,
              style: styleText,
            },
          });
          currentMaster = await api.getMasterStudio(activeProjectId);
        } catch {
          currentMaster = await api.getMasterStudio(activeProjectId).catch(() => currentMaster);
        }
      }

      await api.ideateMasterStyles(activeProjectId, {
        brief_rev: currentMaster?.brief_rev ?? 0,
        ideation_rev: currentMaster?.ideation_rev ?? 0,
        count: 3,
        mode: 'fresh',
      });
      void hapticSuccess();
      showToast(t('s1StyleAiDone'), 'mint');
      await refreshMasterOnly(activeProjectId);
    } catch (err) {
      if (err instanceof ApiError && err.code.toUpperCase() === 'STALE_REVISION') {
        await refreshMasterOnly(activeProjectId);
      }
      showToast(errorText(err, t), 'danger');
    } finally {
      setIdeatingStyle(false);
    }
  };

  const handleGenerateCandidates = async () => {
    if (!activeProjectId || generating || generateLockRef.current) return;
    generateLockRef.current = true;
    setGenerating(true);
    try {
      const styleLabel = resolveEffectiveStyleLabel();
      const reqText = requirement.trim();
      const combinedNote = reqText || `${t('s1RefsHint')} (${styleLabel})`;

      await getRuntime().api.sendAgentEmail({
        project_id: activeProjectId,
        scope: 'master',
        style: styleLabel,
        note: combinedNote,
        ...(isValidEmail(agentEmail) ? { recipient: agentEmail.trim() } : {}),
        include_current_asset: true,
      });

      void hapticSuccess();
      setRequirement('');
      showToast(t('s1GenerateSubmittedToast'), 'mint');
      await refreshThreads(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      generateLockRef.current = false;
      setGenerating(false);
    }
  };

  const handleLockHero = async () => {
    if (!heroCandidate || locking) return;
    setLocking(true);
    try {
      await getRuntime().api.lockRef(heroCandidate.id);
      void hapticSuccess();
      showToast(t('s1MasterLockedToast'), 'mint');
      await refreshMasterOnly(activeProjectId ?? undefined);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setLocking(false);
    }
  };

  const handleConfirmDeleteCandidate = async () => {
    if (!activeProjectId || !confirmDeleteCandidate || deletingCandidateId) return;
    const target = confirmDeleteCandidate;
    setDeletingCandidateId(target.id);
    try {
      await getRuntime().api.deleteProjectRef(activeProjectId, target.id);
      removeMasterRefLocal(target.id);
      if (selectedCandidateId === target.id) {
        setSelectedCandidateId(null);
      }
      setConfirmDeleteCandidate(null);
      void hapticSuccess();
      showToast(t('s1CandidateDeletedToast'), 'mint');
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setDeletingCandidateId(null);
    }
  };

  const showProgressCard = Boolean(
    generating ||
      ideatingStyle ||
      (activeRunSummary && (activeRunSummary.active || masterRuns.length > 0)) ||
      masterThreads.length > 0,
  );

  return (
    <div className="sf-scroll" data-testid="screen-character">
      {/* Header */}
      <header className="app-header">
        <button
          type="button"
          className="app-title-group"
          style={{ textAlign: 'left' }}
          onClick={() => setProjectModalOpen(true)}
          data-testid="project-switcher-trigger"
        >
          <div className="app-title-row">
            <span className="app-title">{activeProject?.name || t('noProject')}</span>
            <span className={`online-dot${connectionState === 'online' ? '' : ' warn'}`} />
            <Icon name="chevron-down" size={16} color="var(--taupe)" strokeWidth={2.4} />
          </div>
          <span className="app-sub">{t('s1Subtitle')}</span>
        </button>

        <div className="header-actions">
          <button
            type="button"
            className="icon-btn"
            aria-label={t('s5Title')}
            data-testid="header-mail-btn"
            onClick={() =>
              pushSubScreen({
                type: 'agent-email',
                scope: 'master',
                targetRefId: heroCandidate?.id,
              })
            }
          >
            <Icon name="sparkle" size={17} />
            {repliedCount > 0 && <span className="badge-dot">{repliedCount}</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('settings')}
            data-testid="header-settings-btn"
            onClick={() => pushSubScreen({ type: 'settings' })}
          >
            <Icon name="settings" size={17} />
          </button>
        </div>
      </header>

      {/* Character Generation & Agent Progress Card */}
      {showProgressCard && (
        <section className="s3-banner" style={{ marginBottom: 12 }} data-testid="master-progress-card">
          <div className="sec-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 700 }}>
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background:
                    generating || ideatingStyle || activeRunSummary?.active || pendingMasterThreads.length > 0
                      ? 'var(--persimmon)'
                      : 'var(--mint)',
                }}
              />
              <span>{t('s1ProgressTitle')}</span>
            </div>
            {activeRunSummary && (
              <span className={activeRunSummary.active ? 'warn-pill' : 'safe-pill'}>
                {activeRunSummary.active
                  ? t('s1ProgressRunning', { done: activeRunSummary.done, total: activeRunSummary.total })
                  : t('s1ProgressDone', { done: activeRunSummary.done, total: activeRunSummary.total })}
              </span>
            )}
          </div>

          {(activeRunSummary || generating || ideatingStyle) && (
            <div className="progress-track" style={{ marginTop: 8 }}>
              <div
                className="progress-fill"
                style={{
                  width: `${
                    generating || ideatingStyle
                      ? 35
                      : activeRunSummary
                        ? Math.max(8, activeRunSummary.pct)
                        : 100
                  }%`,
                }}
              />
            </div>
          )}

          {pendingMasterThreads.length > 0 ? (
            <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--persimmon-deep)', fontWeight: 600 }}>
              <Icon name="spinner" size={12} />
              <span>{t('s1ProgressAgentPending')}</span>
            </div>
          ) : latestMasterThread?.status === 'replied' ? (
            <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--mint-deep)', fontWeight: 600 }}>
              <Icon name="check" size={12} strokeWidth={2.8} />
              <span>
                {t('s1ProgressAgentReplied', {
                  label: latestMasterThread.new_label || latestMasterThread.summary || 'v2',
                })}
              </span>
            </div>
          ) : null}
        </section>
      )}

      {/* Reference Photo Upload Strip */}
      <section className="card s1-ref-card">
        <div className="sec-row">
          <span className="sec-label">
            {t('s1RefsTitle')} · <span className="num-font">{uploadedRefs.length}/4</span>
          </span>
          <span className="sec-meta">{t('s1RefsHint')}</span>
        </div>

        <div className="s1-ref-strip">
          <button
            type="button"
            className="s1-upload-tile"
            disabled={uploading || !activeProjectId}
            onClick={() => void handleUploadRef()}
            data-testid="upload-ref-btn"
          >
            <Icon name="plus" size={16} strokeWidth={2.3} />
            <span>{uploading ? '...' : t('s1UploadTile')}</span>
          </button>

          {uploadedRefs.map((ref, idx) => (
            <div key={ref.id} className="s1-ref-thumb">
              <CachedStickerImg src={ref.thumb_url || ref.url} alt={ref.label || `Ref ${idx + 1}`} />
              <span className="mini-tag">{ref.label || `#${idx + 1}`}</span>
            </div>
          ))}

          {realPalette.length > 0 && (
            <div className="s1-palette-box">
              <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--taupe)' }}>
                {t('s1PaletteTitle')}
              </div>
              <div className="s1-palette-dots">
                {realPalette.slice(0, 3).map((swatch, idx) => (
                  <span key={`${swatch.hex}-${idx}`} className="s1-pal-item">
                    <span className="s1-pal-dot" style={{ background: swatch.hex }} />
                    <span>{swatch.name || swatch.hex}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Style Direction: Presets + Custom Free Input + AI Generate & Select */}
      <section style={{ marginTop: 12 }}>
        <div className="sec-row">
          <span className="sec-label">{t('s1StyleTitle')}</span>
          <span className="sec-meta">{t('s1StyleHint')}</span>
        </div>

        <div className="s1-pills">
          {STYLE_OPTIONS.map((opt) => {
            const active = !customStyleInput.trim() && selectedStyle === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`style-pill${active ? ' active' : ''}`}
                data-testid={`style-pill-${opt.id}`}
                onClick={() => void handleStylePick(opt.id)}
              >
                {active && <Icon name="check" size={13} strokeWidth={2.6} />}
                <span>{t(opt.labelKey)}</span>
              </button>
            );
          })}
        </div>

        <div style={{ marginTop: 8, display: 'flex', gap: 7, alignItems: 'center' }}>
          <input
            type="text"
            className="sf-input"
            style={{ flex: 1, padding: '8px 11px', fontSize: 12.5 }}
            placeholder={t('s1StyleCustomPlaceholder')}
            value={customStyleInput}
            onChange={(e) => {
              setCustomStyleInput(e.target.value);
              if (e.target.value.trim()) setSelectedStyle(e.target.value.trim());
            }}
            onBlur={() => {
              if (customStyleInput.trim()) {
                void persistStyleToStudio(customStyleInput.trim());
              }
            }}
            data-testid="custom-style-input"
          />
          <button
            type="button"
            className="btn btn-ink btn-sm"
            style={{ height: 38, flexShrink: 0 }}
            disabled={ideatingStyle || !activeProjectId}
            onClick={() => void handleAiIdeateStyles()}
            data-testid="ai-ideate-style-btn"
          >
            <Icon name="sparkle" size={13} color="#F78A68" />
            <span>{ideatingStyle ? t('s1StyleAiLoading') : t('s1StyleAiBtn')}</span>
          </button>
        </div>

        {aiStyleOptions.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--taupe)', marginBottom: 5 }}>
              {t('s1StyleAiOptionsTitle')}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {aiStyleOptions.map((opt) => {
                const isPicked =
                  customStyleInput.trim() === opt.title || selectedStyle === opt.title;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`intent-chip${isPicked ? ' selected' : ''}`}
                    style={{ textAlign: 'left', padding: '6px 10px', fontSize: 11.5 }}
                    data-testid={`ai-style-option-${opt.id}`}
                    onClick={() => void handleAiStyleOptionPick(opt)}
                  >
                    {isPicked && <Icon name="check" size={11} strokeWidth={2.8} />}
                    <span>{opt.title}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Locked Master Hero Card */}
      <section className="s1-hero-card" data-testid="master-hero-card">
        {heroCandidate ? (
          <>
            <div className="s1-hero-stage dot-mat">
              <span className="lock-badge" style={!isHeroLocked ? { background: 'var(--amber)' } : undefined}>
                <Icon name="lock" size={12} strokeWidth={2.4} />
                <span>{isHeroLocked ? t('s1MasterLocked') : t('s1MasterUnlocked')}</span>
              </span>
              <span className="ver-badge num-font">v{heroCandidate.epoch ?? heroCandidate.version ?? 1}</span>
              <CachedStickerImg
                src={heroCandidate.url || heroCandidate.thumb_url}
                alt={heroCandidate.label || 'Master'}
              />
              <span
                style={{
                  position: 'absolute',
                  bottom: 8,
                  right: 10,
                  fontSize: 9.5,
                  fontWeight: 600,
                  color: 'var(--taupe)',
                  background: 'rgba(255,255,255,0.82)',
                  padding: '2px 7px',
                  borderRadius: 6,
                  border: '1px solid #E8DFD3',
                }}
              >
                {t('s1MasterCornerNote')}
              </span>
            </div>

            <div className="sec-row" style={{ padding: '10px 6px 2px', gap: 8 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 14.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {heroCandidate.label || activeProject?.name}
                </div>
                {heroCandidate.style && (
                  <div style={{ fontSize: 11.5, color: 'var(--taupe)', marginTop: 2 }}>
                    {heroCandidate.style}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {isHeroLocked ? (
                  <span
                    style={{
                      padding: '5px 10px',
                      borderRadius: 999,
                      background: 'var(--persimmon-soft)',
                      border: '1px solid var(--persimmon-ring)',
                      color: 'var(--persimmon-deep)',
                      fontSize: 11,
                      fontWeight: 700,
                    }}
                  >
                    {t('s1MasterUsing')}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-mint btn-sm"
                    disabled={locking}
                    onClick={() => void handleLockHero()}
                    data-testid="lock-master-btn"
                  >
                    <Icon name="lock" size={12} />
                    <span>{t('s1MasterLockBtn')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={t('delete')}
                  data-testid={`delete-candidate-btn-${heroCandidate.id}`}
                  onClick={() => {
                    void hapticTap();
                    setConfirmDeleteCandidate(heroCandidate);
                  }}
                >
                  <Icon name="trash" size={14} color="var(--danger)" />
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="dot-mat" style={{ borderRadius: 17, padding: 28, textAlign: 'center' }}>
            <Icon name="character" size={34} color="var(--taupe-soft)" />
            <div style={{ fontWeight: 700, marginTop: 10 }}>{t('s1MasterEmptyTitle')}</div>
            <div style={{ fontSize: 12, color: 'var(--taupe)', marginTop: 4 }}>{t('s1MasterEmptyDesc')}</div>
          </div>
        )}
      </section>

      {/* Secondary Candidate Compare Strip */}
      {altCandidates.length > 0 && (
        <section style={{ marginTop: 12 }}>
          <div className="sec-label" style={{ marginBottom: 6 }}>
            {t('s1AltsTitle')}
          </div>
          <div className="s1-alts">
            {altCandidates.map((alt, idx) => (
              <div
                key={alt.id}
                className={`card s1-alt-card${selectedCandidateId === alt.id ? ' selected' : ''}`}
                data-testid={`master-alt-${alt.id}`}
                style={{ position: 'relative' }}
              >
                <button
                  type="button"
                  style={{ width: '100%', textAlign: 'left' }}
                  onClick={() => {
                    void hapticTap();
                    setSelectedCandidateId(alt.id);
                  }}
                >
                  <div className="s1-alt-stage dot-mat">
                    <span
                      className="num-font"
                      style={{
                        position: 'absolute',
                        top: 7,
                        left: 7,
                        fontSize: 9.5,
                        color: 'var(--taupe)',
                        background: 'rgba(255,255,255,0.88)',
                        padding: '1px 6px',
                        borderRadius: 6,
                      }}
                    >
                      {String.fromCharCode(66 + idx)}
                    </span>
                    <CachedStickerImg
                      src={alt.thumb_url || alt.url}
                      alt={alt.label || `Candidate ${idx + 2}`}
                      className="sticker-img"
                    />
                  </div>
                  <div className="sec-row" style={{ padding: '7px 4px 1px' }}>
                    <span style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {alt.label || `v${alt.version ?? idx + 2}`}
                    </span>
                    <span style={{ fontSize: 10, color: 'var(--taupe)' }}>{alt.style || ''}</span>
                  </div>
                </button>
                <button
                  type="button"
                  aria-label={t('delete')}
                  data-testid={`delete-candidate-btn-${alt.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void hapticTap();
                    setConfirmDeleteCandidate(alt);
                  }}
                  style={{
                    position: 'absolute',
                    top: 12,
                    right: 12,
                    width: 24,
                    height: 24,
                    borderRadius: 8,
                    background: 'rgba(255,255,255,0.92)',
                    border: '1px solid #E8DFD3',
                    color: 'var(--danger)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    zIndex: 4,
                  }}
                >
                  <Icon name="trash" size={12} />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Requirement Input + Unified Backend Agent Generation CTA */}
      <section className="card" style={{ marginTop: 14, padding: '11px 12px' }}>
        <div className="sec-row" style={{ marginBottom: 7 }}>
          <span className="sec-label">
            <Icon name="sparkle" size={13} color="var(--persimmon)" />
            <span>{t('s1RequirementTitle')}</span>
          </span>
        </div>
        <textarea
          className="sf-textarea"
          style={{ minHeight: 62, fontSize: 12.5, padding: '8px 10px' }}
          maxLength={2000}
          placeholder={t('s1RequirementPlaceholder')}
          value={requirement}
          onChange={(e) => setRequirement(e.target.value)}
          data-testid="master-requirement-input"
        />
        <div style={{ marginTop: 10, display: 'flex', gap: 9 }}>
          <button
            type="button"
            className="btn btn-primary"
            style={{ flex: 1.05, fontSize: 13 }}
            disabled={generating || !activeProjectId}
            onClick={() => void handleGenerateCandidates()}
            data-testid="generate-master-btn"
          >
            <Icon name="send" size={15} />
            <span>{generating ? t('s1Generating') : t('s1GenerateBtn')}</span>
          </button>
          {heroCandidate && (
            <button
              type="button"
              className="btn btn-secondary"
              style={{ flex: 1, fontSize: 12.2, padding: '0 10px' }}
              disabled={!activeProjectId}
              onClick={() =>
                pushSubScreen({
                  type: 'agent-email',
                  scope: 'master',
                  targetRefId: heroCandidate.id,
                })
              }
              data-testid="email-refine-master-btn"
            >
              <Icon name="sparkle" size={15} color="var(--persimmon)" />
              <span>{t('s1EmailRefineBtn')}</span>
            </button>
          )}
        </div>
      </section>

      {/* In-app Delete Candidate Confirmation Modal */}
      {confirmDeleteCandidate && (
        <div
          className="modal-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={t('s1DeleteCandidateTitle')}
          onClick={() => {
            if (!deletingCandidateId) setConfirmDeleteCandidate(null);
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="confirm-delete-candidate-modal"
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
              <div style={{ fontSize: 16, fontWeight: 700 }}>{t('s1DeleteCandidateTitle')}</div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <div
                className="dot-mat"
                style={{
                  width: 54,
                  height: 54,
                  borderRadius: 12,
                  border: '1px solid #EAE0D2',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <CachedStickerImg
                  src={confirmDeleteCandidate.thumb_url || confirmDeleteCandidate.url}
                  alt={confirmDeleteCandidate.label || 'Candidate'}
                  style={{ width: 46, height: 46, objectFit: 'contain' }}
                />
              </div>
              <p style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5 }}>
                {t('s1DeleteCandidateBody', {
                  label: confirmDeleteCandidate.label || confirmDeleteCandidate.id,
                })}
              </p>
            </div>

            {(confirmDeleteCandidate.id === lockedMasterId ||
              Boolean(confirmDeleteCandidate.locked) ||
              confirmDeleteCandidate.is_master) && (
              <div className="warn-pill" style={{ display: 'flex', marginBottom: 12, padding: '6px 10px', whiteSpace: 'normal' }}>
                <Icon name="alert" size={12} />
                <span>{t('s1DeleteLockedWarn')}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={Boolean(deletingCandidateId)}
                onClick={() => setConfirmDeleteCandidate(null)}
                data-testid="cancel-delete-candidate-btn"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger-soft"
                style={{ flex: 1.2, fontWeight: 700 }}
                disabled={Boolean(deletingCandidateId)}
                onClick={() => void handleConfirmDeleteCandidate()}
                data-testid="confirm-delete-candidate-btn"
              >
                <Icon name="trash" size={15} />
                <span>{deletingCandidateId ? t('s1DeletingCandidate') : t('delete')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
