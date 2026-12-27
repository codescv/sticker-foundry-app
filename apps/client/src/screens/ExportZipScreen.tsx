import { useRef, useState } from 'react';
import { CachedStickerImg } from '../components/CachedStickerImg';
import { Icon } from '../components/Icons';
import { errorText } from '../i18n/errors';
import { isValidEmail } from '../native/feedback';
import { downloadAndExportZip, type ExportMode } from '../native/fileExport';
import { hapticSuccess, hapticTap } from '../native/haptics';
import type { AlbumArtItem } from '../net/types';
import { useAuthStore } from '../store/authStore';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

interface ArtRoleMeta {
  role: string;
  aliases?: string[];
  labelKey: 's6ArtBanner' | 's6ArtCover' | 's6ArtIcon' | 's6ArtTip' | 's6ArtThanks' | 's6ArtAvatar';
  dim: string;
}

const ART_ROLE_DEFAULTS: ArtRoleMeta[] = [
  { role: 'banner', labelKey: 's6ArtBanner', dim: '750x400' },
  { role: 'cover', labelKey: 's6ArtCover', dim: '240x240' },
  { role: 'icon', labelKey: 's6ArtIcon', dim: '50x50' },
  { role: 'reward_guide', aliases: ['tip'], labelKey: 's6ArtTip', dim: '750x560' },
  { role: 'reward_thanks', aliases: ['thanks'], labelKey: 's6ArtThanks', dim: '750x750' },
  { role: 'avatar', labelKey: 's6ArtAvatar', dim: '200x200' },
];

export function ExportZipScreen() {
  const t = useT();
  const showToast = useUiStore((s) => s.showToast);
  const agentEmail = useAuthStore((s) => s.agentEmail);

  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const albums = useStudioStore((s) => s.albums);
  const activeAlbumId = useStudioStore((s) => s.activeAlbumId);
  const albumValidation = useStudioStore((s) => s.albumValidation);
  const albumArt = useStudioStore((s) => s.albumArt);
  const exportsList = useStudioStore((s) => s.exports);
  const threads = useStudioStore((s) => s.threads);
  const refreshAlbumData = useStudioStore((s) => s.refreshAlbumData);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const refreshThreads = useStudioStore((s) => s.refreshThreads);

  const [exportingMode, setExportingMode] = useState<ExportMode | null>(null);
  const exportLockRef = useRef(false);
  const [renderingRole, setRenderingRole] = useState<string | null>(null);
  const [previewArtMeta, setPreviewArtMeta] = useState<ArtRoleMeta | null>(null);
  const [artFeedback, setArtFeedback] = useState('');
  const [submittingArtFeedback, setSubmittingArtFeedback] = useState(false);

  const activeAlbum = albums.find((a) => a.id === activeAlbumId) ?? albums[0] ?? null;
  const latestExport =
    exportsList.find(
      (e) =>
        e.state === 'ready' &&
        (e.album_id === activeAlbum?.id || e.album_ids?.includes(activeAlbum?.id || '')),
    ) ??
    exportsList.find((e) => e.state === 'ready') ??
    exportsList[0] ??
    null;

  const checkRows = albumValidation?.checks?.length
    ? albumValidation.checks.map((c) => ({
        ok: Boolean(c.ok),
        label: c.label,
        note: c.ok ? 'OK' : 'CHECK',
      }))
    : [
        {
          ok: albumValidation?.gifs_ok ?? true,
          label: t('s6CheckGifs'),
          note:
            typeof albumValidation?.max_gif_kb === 'number'
              ? `${albumValidation.max_gif_kb}KB`
              : albumValidation?.gifs_passed !== undefined
                ? `${albumValidation.gifs_passed}/${albumValidation.gifs_total ?? 16}`
                : 'OK',
        },
        {
          ok: albumValidation?.art_ok ?? true,
          label: t('s6CheckArt'),
          note: `${albumValidation?.art_ready ?? albumArt.length}/6`,
        },
        {
          ok: albumValidation?.meta_ok ?? true,
          label: t('s6CheckMeta'),
          note: 'OK',
        },
      ];

  const passCount = checkRows.filter((r) => r.ok).length;

  const artByRole = new Map<string, AlbumArtItem>();
  for (const item of albumArt) {
    artByRole.set(item.role, item);
  }
  const resolveArt = (role: string, aliases?: string[]): AlbumArtItem | undefined => {
    const direct = artByRole.get(role);
    if (direct) return direct;
    for (const a of aliases ?? []) {
      const hit = artByRole.get(a);
      if (hit) return hit;
    }
    return undefined;
  };

  const artThreadsForAlbum = threads.filter(
    (th) => th.scope === 'art' && (!activeAlbum || th.album_id === activeAlbum.id),
  );

  const openArtPreview = (meta: ArtRoleMeta) => {
    void hapticTap();
    setPreviewArtMeta(meta);
    setArtFeedback('');
  };

  const handleAutoSplit = async () => {
    if (!activeProjectId) return;
    try {
      await getRuntime().api.splitAlbums(activeProjectId);
      await refreshProjectData(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    }
  };

  const handleRerenderArt = async (role: string) => {
    if (!activeAlbum || renderingRole) return;
    void hapticTap();
    setRenderingRole(role);
    try {
      await getRuntime().api.renderAlbumArt(activeAlbum.id, role);
      showToast(t('s6ArtRerendered'), 'mint');
      await refreshAlbumData(activeAlbum.id);
      setPreviewArtMeta(null);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setRenderingRole(null);
    }
  };

  const handleSubmitArtFeedback = async () => {
    if (!activeProjectId || !activeAlbum || !previewArtMeta || submittingArtFeedback) return;
    const trimmed = artFeedback.trim();
    if (!trimmed) {
      showToast(t('s6ArtFeedbackNeedNote'), 'amber');
      return;
    }
    setSubmittingArtFeedback(true);
    try {
      await getRuntime().api.sendAgentEmail({
        project_id: activeProjectId,
        scope: 'art',
        album_id: activeAlbum.id,
        art_role: previewArtMeta.role,
        note: trimmed,
        ...(isValidEmail(agentEmail) ? { recipient: agentEmail.trim() } : {}),
        include_current_asset: true,
      });
      void hapticSuccess();
      showToast(t('s6ArtFeedbackSubmitted'), 'mint');
      setArtFeedback('');
      setPreviewArtMeta(null);
      await refreshThreads(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setSubmittingArtFeedback(false);
    }
  };

  const handleExportZip = async (mode: ExportMode) => {
    if (!activeAlbum || exportingMode || exportLockRef.current) return;
    exportLockRef.current = true;
    setExportingMode(mode);
    try {
      const api = getRuntime().api;
      let targetExportId = latestExport?.state === 'ready' ? latestExport.id : undefined;

      if (!targetExportId && activeProjectId) {
        const created = await api.createExport(activeProjectId, activeAlbum.id);
        targetExportId = created.export_id || created.id;
        await refreshProjectData(activeProjectId);
      }
      if (!targetExportId) {
        throw new Error('No ready export available');
      }

      const signed = await api.getSignedExportDownload(targetExportId);
      const res = await downloadAndExportZip({
        url: signed.download_url,
        fileName: signed.filename,
        expectedSha256: signed.sha256,
        mode,
      });

      if (res.ok) {
        void hapticSuccess();
        showToast(t('s6ExportReadyToast'), 'mint');
      }
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      exportLockRef.current = false;
      setExportingMode(null);
    }
  };

  const formatBytes = (bytes?: number) => {
    if (!bytes) return '';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  };

  const previewArtItem = previewArtMeta ? resolveArt(previewArtMeta.role, previewArtMeta.aliases) : undefined;

  return (
    <div className="sf-scroll" data-testid="screen-export">
      <header className="app-header">
        <div className="app-title-group">
          <span className="app-title">{t('s6Title')}</span>
          <span className="app-sub">{t('s6Subtitle')}</span>
        </div>
        <button
          type="button"
          className="soft-pill white"
          onClick={() => void handleAutoSplit()}
          data-testid="auto-split-albums-btn"
        >
          <Icon name="scissors" size={12} color="var(--persimmon)" />
          <span>{t('s6AutoSplit')}</span>
        </button>
      </header>

      {/* Album Selector Card */}
      <section className="card" style={{ padding: '10px 12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div
            className="dot-mat"
            style={{
              width: 44,
              height: 44,
              borderRadius: 13,
              border: '1px solid #EAE0D2',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {artByRole.get('cover')?.url ? (
              <CachedStickerImg
                src={artByRole.get('cover')?.url}
                alt="Cover"
                style={{ width: 36, height: 36, objectFit: 'contain' }}
              />
            ) : (
              <Icon name="zip" size={20} color="var(--persimmon)" />
            )}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <select
              aria-label={t('s6Title')}
              value={activeAlbum?.id || ''}
              onChange={(e) => void refreshAlbumData(e.target.value)}
              style={{
                width: '100%',
                border: 'none',
                background: 'transparent',
                fontSize: 15,
                fontWeight: 700,
                outline: 'none',
              }}
              data-testid="album-select"
            >
              {albums.map((alb) => (
                <option key={alb.id} value={alb.id}>
                  {alb.title || alb.name || alb.id}
                </option>
              ))}
            </select>
            <div style={{ fontSize: 11, color: 'var(--taupe)', marginTop: 2 }}>
              {t('s6AlbumCount', { count: activeAlbum?.item_count ?? activeAlbum?.slot_ids?.length ?? 16 })}
            </div>
          </div>
        </div>
      </section>

      {/* 3-Row Readiness Checklist */}
      <section className="card" style={{ marginTop: 10, padding: '12px 13px' }} data-testid="readiness-checklist">
        <div className="sec-row" style={{ marginBottom: 8 }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700 }}>
            <Icon name="shield-check" size={14} color="var(--mint)" />
            <span>{t('s6ReadinessTitle')}</span>
          </span>
          <span className={passCount === checkRows.length ? 'safe-pill' : 'warn-pill'}>
            {passCount === checkRows.length
              ? t('s6ReadinessAllPass', { pass: passCount, total: checkRows.length })
              : t('s6ReadinessNeedFix', { pass: passCount, total: checkRows.length })}
          </span>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {checkRows.map((row) => (
            <div
              key={row.label}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 9,
                padding: '7px 0',
                borderTop: '1px solid #F3EDE4',
              }}
            >
              <span
                style={{
                  width: 20,
                  height: 20,
                  borderRadius: '50%',
                  background: row.ok ? 'var(--mint)' : 'var(--amber)',
                  color: '#FFFFFF',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Icon name={row.ok ? 'check' : 'alert'} size={11} strokeWidth={3} />
              </span>
              <span style={{ flex: 1, fontSize: 12.5, fontWeight: 600 }}>{row.label}</span>
              <span className={row.ok ? 'safe-pill' : 'warn-pill'}>{row.note}</span>
            </div>
          ))}
        </div>
      </section>

      {/* 6 WeChat Static Art Thumbnails (Tap to Enlarge & Send Feedback) */}
      <section style={{ marginTop: 12 }}>
        <div className="sec-row">
          <span className="sec-label">{t('s6ArtTitle')}</span>
          <span className="sec-meta">{t('s6ArtHint')}</span>
        </div>

        <div className="art-row-1">
          {ART_ROLE_DEFAULTS.slice(0, 3).map((meta) => {
            const art = resolveArt(meta.role, meta.aliases);
            return (
              <button
                key={meta.role}
                type="button"
                className="art-tile"
                onClick={() => openArtPreview(meta)}
                data-testid={`art-tile-${meta.role}`}
              >
                <div className="art-preview dot-mat">
                  {art?.url ? (
                    <CachedStickerImg src={art.url} alt={t(meta.labelKey)} />
                  ) : (
                    <Icon name="image" size={18} color="var(--taupe-soft)" />
                  )}
                </div>
                <div className="sec-row" style={{ marginTop: 4, padding: '0 2px' }}>
                  <span style={{ fontSize: 10.5, fontWeight: 700 }}>{t(meta.labelKey)}</span>
                  <span className="num-font" style={{ fontSize: 9, color: 'var(--taupe-soft)' }}>
                    {art ? `${art.width}x${art.height}` : meta.dim}
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        <div className="art-row-2">
          {ART_ROLE_DEFAULTS.slice(3, 6).map((meta) => {
            const art = resolveArt(meta.role, meta.aliases);
            return (
              <button
                key={meta.role}
                type="button"
                className="art-tile"
                onClick={() => openArtPreview(meta)}
                data-testid={`art-tile-${meta.role}`}
              >
                <div className="art-preview dot-mat" style={{ height: 52 }}>
                  {art?.url ? (
                    <CachedStickerImg src={art.url} alt={t(meta.labelKey)} />
                  ) : (
                    <Icon name="image" size={16} color="var(--taupe-soft)" />
                  )}
                </div>
                <div className="sec-row" style={{ marginTop: 4, padding: '0 2px' }}>
                  <span style={{ fontSize: 10.5, fontWeight: 700 }}>{t(meta.labelKey)}</span>
                  <span className="num-font" style={{ fontSize: 9, color: 'var(--taupe-soft)' }}>
                    {art ? `${art.width}x${art.height}` : meta.dim}
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        {artThreadsForAlbum.length > 0 && (
          <div className="card" style={{ marginTop: 8, padding: '8px 11px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {artThreadsForAlbum[0].status === 'replied' ? t('s6ArtRepliedTag') : t('s6ArtPendingTag')}
              {artThreadsForAlbum[0].summary ? ` · ${artThreadsForAlbum[0].summary}` : ''}
            </span>
            <span className={artThreadsForAlbum[0].status === 'replied' ? 'safe-pill' : 'warn-pill'}>
              {artThreadsForAlbum[0].art_role || 'art'}
            </span>
          </div>
        )}
      </section>

      {/* ZIP Package Summary Card */}
      <section
        className="card"
        style={{ marginTop: 12, padding: '11px 12px', display: 'flex', alignItems: 'center', gap: 10, background: '#FFFDF9' }}
        data-testid="zip-summary-card"
      >
        <div
          style={{
            width: 40,
            height: 40,
            borderRadius: 12,
            background: 'var(--persimmon-soft)',
            border: '1px solid var(--persimmon-ring)',
            color: 'var(--persimmon-deep)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <Icon name="zip" size={20} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="num-font" style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {latestExport?.filename || t('s6ZipTitle')}
          </div>
          <div style={{ fontSize: 11, color: 'var(--taupe)', marginTop: 2 }}>
            {latestExport ? `${latestExport.state.toUpperCase()}` : t('s6ZipNotBuilt')}
          </div>
        </div>
        {latestExport?.bytes && (
          <span className="soft-pill num-font">{formatBytes(latestExport.bytes)}</span>
        )}
      </section>

      {/* Export Share & Save Buttons */}
      <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%', height: 46, fontSize: 14 }}
          disabled={exportingMode !== null || !activeAlbum}
          onClick={() => void handleExportZip('share')}
          data-testid="export-share-zip-btn"
        >
          <Icon name="share" size={16} />
          <span>{exportingMode === 'share' ? t('s6Exporting') : t('s6ExportShareBtn')}</span>
        </button>

        <button
          type="button"
          className="btn btn-secondary"
          style={{ width: '100%', height: 44, fontSize: 13.5 }}
          disabled={exportingMode !== null || !activeAlbum}
          onClick={() => void handleExportZip('save')}
          data-testid="export-save-zip-btn"
        >
          <Icon name="download" size={16} color="var(--persimmon)" />
          <span>{exportingMode === 'save' ? t('s6Exporting') : t('s6ExportSaveBtn')}</span>
        </button>

        <div style={{ textAlign: 'center', fontSize: 10.8, color: 'var(--taupe)', fontWeight: 600 }}>
          {t('s6ExportShareHint')}
        </div>
      </div>

      {/* Enlarged Guide Art Preview & Agent Feedback Modal */}
      {previewArtMeta && (
        <div
          className="modal-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={t(previewArtMeta.labelKey)}
          onClick={() => {
            if (!submittingArtFeedback && !renderingRole) setPreviewArtMeta(null);
          }}
        >
          <div
            className="modal-sheet"
            style={{ maxWidth: 420, width: '92%' }}
            onClick={(e) => e.stopPropagation()}
            data-testid="art-preview-modal"
          >
            <div className="sec-row" style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 16, fontWeight: 700 }}>{t(previewArtMeta.labelKey)}</span>
                <span className="soft-pill num-font">
                  {previewArtItem ? `${previewArtItem.width}x${previewArtItem.height}` : previewArtMeta.dim}
                </span>
              </div>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                disabled={submittingArtFeedback || Boolean(renderingRole)}
                onClick={() => setPreviewArtMeta(null)}
                data-testid="art-preview-close-btn"
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div
              className="dot-mat"
              style={{
                borderRadius: 16,
                border: '1px solid #EAE1D3',
                minHeight: 168,
                maxHeight: 260,
                padding: 12,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
              }}
            >
              {previewArtItem?.url ? (
                <CachedStickerImg
                  src={previewArtItem.url}
                  alt={t(previewArtMeta.labelKey)}
                  style={{ maxWidth: '100%', maxHeight: 236, objectFit: 'contain' }}
                />
              ) : (
                <Icon name="image" size={36} color="var(--taupe-soft)" />
              )}
            </div>

            <div style={{ marginTop: 12 }}>
              <textarea
                className="sf-textarea"
                style={{ minHeight: 74, fontSize: 13 }}
                maxLength={2000}
                placeholder={t('s6ArtFeedbackPlaceholder')}
                value={artFeedback}
                onChange={(e) => setArtFeedback(e.target.value)}
                data-testid="art-feedback-input"
              />
            </div>

            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={submittingArtFeedback || !activeAlbum}
                onClick={() => void handleSubmitArtFeedback()}
                data-testid="art-feedback-submit-btn"
              >
                <Icon name="send" size={15} />
                <span>
                  {submittingArtFeedback ? t('s6ArtFeedbackSubmitting') : t('s6ArtFeedbackSubmitBtn')}
                </span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ width: '100%', height: 38 }}
                disabled={Boolean(renderingRole) || submittingArtFeedback || !activeAlbum}
                onClick={() => void handleRerenderArt(previewArtMeta.role)}
                data-testid="art-rerender-btn"
              >
                <Icon name="refresh" size={13} color="var(--taupe)" />
                <span>{renderingRole === previewArtMeta.role ? t('loading') : t('s6ArtResetDefaultBtn')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
