import { useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { pickImages } from '../native/camera';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { uploadReferencePhotoToProject } from '../net/mediaUpload';
import { useAuthStore } from '../store/authStore';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

const STYLE_OPTIONS = [
  { id: 'flat_outline', labelKey: 's1StyleFlat' as const },
  { id: 'watercolor', labelKey: 's1StyleWatercolor' as const },
  { id: 'vinyl_3d', labelKey: 's1Style3d' as const },
];

export function CharacterDesignScreen() {
  const t = useT();
  const pushSubScreen = useUiStore((s) => s.pushSubScreen);
  const setProjectModalOpen = useUiStore((s) => s.setProjectModalOpen);
  const showToast = useUiStore((s) => s.showToast);

  const relayOrigin = useAuthStore((s) => s.relayOrigin);
  const deviceToken = useAuthStore((s) => s.deviceToken);
  const connectionState = useAuthStore((s) => s.connectionState);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const masterStudio = useStudioStore((s) => s.masterStudio);
  const threads = useStudioStore((s) => s.threads);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);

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

  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [selectedStyle, setSelectedStyle] = useState<string>(
    masterStudio?.brief?.style || masterStudio?.style || 'flat_outline',
  );
  const [generating, setGenerating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [locking, setLocking] = useState(false);

  const heroCandidate =
    candidates.find((c) => c.id === selectedCandidateId) ?? lockedMaster;
  const altCandidates = candidates.filter((c) => c.id !== heroCandidate?.id);
  const isHeroLocked = Boolean(
    heroCandidate &&
      (heroCandidate.id === lockedMasterId ||
        Boolean(heroCandidate.locked) ||
        heroCandidate.is_master),
  );

  const repliedCount = threads.filter((th) => th.status === 'replied').length;
  const palette = masterStudio?.palette ?? activeProject?.palette ?? [
    { name: 'Cream', hex: '#F7BE7C' },
    { name: 'Mint', hex: '#8ADBB0' },
    { name: 'Cocoa', hex: '#5C3420' },
  ];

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
      await refreshProjectData(activeProjectId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
    } finally {
      setUploading(false);
    }
  };

  const handleStylePick = async (styleId: string) => {
    void hapticTap();
    setSelectedStyle(styleId);
    if (!activeProjectId) return;
    try {
      await getRuntime().api.updateMasterStudio(activeProjectId, { brief: { style: styleId } });
    } catch {
      // Keep local selection even if update fails.
    }
  };

  const handleGenerateCandidates = async () => {
    if (!activeProjectId || generating) return;
    setGenerating(true);
    try {
      await getRuntime().api.generateMasterCandidates(activeProjectId, {
        style: selectedStyle,
        count: 2,
      });
      void hapticSuccess();
      await refreshProjectData(activeProjectId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
    } finally {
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
      await refreshProjectData(activeProjectId ?? undefined);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
    } finally {
      setLocking(false);
    }
  };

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
            <Icon name="mail" size={17} />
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

          <div className="s1-palette-box">
            <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--taupe)' }}>
              {t('s1PaletteTitle')}
            </div>
            <div className="s1-palette-dots">
              {palette.slice(0, 3).map((swatch, idx) => (
                <span key={`${swatch.hex}-${idx}`} className="s1-pal-item">
                  <span className="s1-pal-dot" style={{ background: swatch.hex }} />
                  <span>{swatch.name || swatch.hex}</span>
                </span>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Style Direction Pills */}
      <section style={{ marginTop: 12 }}>
        <div className="sec-row">
          <span className="sec-label">{t('s1StyleTitle')}</span>
          <span className="sec-meta">{t('s1StyleHint')}</span>
        </div>
        <div className="s1-pills">
          {STYLE_OPTIONS.map((opt) => {
            const active = selectedStyle === opt.id;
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

            <div className="sec-row" style={{ padding: '10px 6px 2px' }}>
              <div>
                <div style={{ fontSize: 14.5, fontWeight: 700 }}>{heroCandidate.label || activeProject?.name}</div>
                <div style={{ fontSize: 11.5, color: 'var(--taupe)', marginTop: 2 }}>
                  {heroCandidate.style || t('s1StyleFlat')}
                </div>
              </div>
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
              <button
                key={alt.id}
                type="button"
                className={`card s1-alt-card${selectedCandidateId === alt.id ? ' selected' : ''}`}
                data-testid={`master-alt-${alt.id}`}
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
                  <span style={{ fontSize: 12.5, fontWeight: 700 }}>{alt.label || `v${alt.version ?? idx + 2}`}</span>
                  <span style={{ fontSize: 10, color: 'var(--taupe)' }}>{alt.style || ''}</span>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Primary Actions */}
      <div style={{ marginTop: 14, display: 'flex', gap: 9 }}>
        <button
          type="button"
          className="btn btn-primary"
          style={{ flex: 0.95, fontSize: 13 }}
          disabled={generating || !activeProjectId}
          onClick={() => void handleGenerateCandidates()}
          data-testid="generate-master-btn"
        >
          <Icon name="sparkle" size={15} />
          <span>{generating ? t('s1Generating') : t('s1GenerateBtn')}</span>
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          style={{ flex: 1.25, fontSize: 12.2, padding: '0 10px' }}
          disabled={!activeProjectId}
          onClick={() =>
            pushSubScreen({
              type: 'agent-email',
              scope: 'master',
              targetRefId: heroCandidate?.id,
            })
          }
          data-testid="email-refine-master-btn"
        >
          <Icon name="mail" size={15} color="var(--persimmon)" />
          <span>{t('s1EmailRefineBtn')}</span>
        </button>
      </div>
    </div>
  );
}
