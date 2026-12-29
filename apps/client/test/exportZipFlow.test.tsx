import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const exportMocks = vi.hoisted(() => ({
  downloadAndExportZip: vi.fn(),
  createExport: vi.fn(),
  getExport: vi.fn(),
  getSignedExportDownload: vi.fn(),
  updateAlbumItems: vi.fn(),
  patchAlbum: vi.fn(),
}));

vi.mock('../src/native/fileExport', async () => {
  const actual = await vi.importActual<typeof import('../src/native/fileExport')>('../src/native/fileExport');
  return {
    ...actual,
    downloadAndExportZip: exportMocks.downloadAndExportZip,
  };
});

vi.mock('../src/store/runtime', () => ({
  getRuntime: () => ({
    api: {
      createExport: exportMocks.createExport,
      getExport: exportMocks.getExport,
      getSignedExportDownload: exportMocks.getSignedExportDownload,
      updateAlbumItems: exportMocks.updateAlbumItems,
      patchAlbum: exportMocks.patchAlbum,
    },
  }),
}));

import { errorText } from '../src/i18n/errors';
import { ApiError } from '../src/net/api';
import { ExportZipScreen } from '../src/screens/ExportZipScreen';
import { useStudioStore } from '../src/store/studioStore';
import { useUiStore } from '../src/store/uiStore';

describe('ExportZipScreen async ZIP export, preflight errors, and STALE_REVISION recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUiStore.setState({ locale: 'zh-CN', activeTab: 'export', toasts: [] });
    useStudioStore.setState({
      loading: false,
      projects: [{ id: 'proj_1', name: '羊羊大橘', theme: '可爱日常' }],
      activeProjectId: 'proj_1',
      slots: [
        { id: 'slot_1', ordinal: 1, meaning_word: '加油', caption: '冲鸭', status: 'ready', champion_id: 'cand_1' },
        { id: 'slot_2', ordinal: 2, meaning_word: '快乐', caption: '咩天开心', status: 'ready', champion_id: 'cand_2' },
      ],
      albums: [
        {
          id: 'alb_1',
          project_id: 'proj_1',
          title: '羊羊大橘第一弹',
          capacity: 16,
          rev: 1,
          slot_ids: ['slot_1'],
        },
      ],
      activeAlbumId: 'alb_1',
      albumValidation: null,
      albumArt: [],
      designerProfile: null,
      exports: [
        // Belongs to a DIFFERENT album — must never be reused for alb_1!
        {
          id: 'exp_other_album',
          album_ids: ['alb_other'],
          state: 'ready',
          filename: 'other_album.zip',
          bytes: 12345,
        },
      ],
      batches: [],
      threads: [],
      refreshAlbumData: vi.fn().mockResolvedValue(undefined),
      refreshProjectData: vi.fn().mockResolvedValue(undefined),
      refreshThreads: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('polls async POST /api/exports until state=ready before requesting signed download & sharing ZIP', async () => {
    exportMocks.createExport.mockResolvedValue({
      id: 'exp_new_1',
      export_id: 'exp_new_1',
      job_id: 'job_exp_1',
      state: 'running',
    });
    exportMocks.getExport
      .mockResolvedValueOnce({ id: 'exp_new_1', state: 'running', progress: 0.4 })
      .mockResolvedValueOnce({ id: 'exp_new_1', state: 'ready', progress: 1 });
    exportMocks.getSignedExportDownload.mockResolvedValue({
      export_id: 'exp_new_1',
      filename: 'lamb_orange_exp1.zip',
      bytes: 54321,
      sha256: 'a'.repeat(64),
      download_url: 'https://storage.example.com/signed-zip',
      expires_at: Date.now() + 60_000,
    });
    exportMocks.downloadAndExportZip.mockResolvedValue({
      ok: true,
      mode: 'share',
      bytes: 54321,
      sha256: 'a'.repeat(64),
      fileName: 'lamb_orange_exp1.zip',
    });

    const { unmount } = render(<ExportZipScreen />);
    // Must not display another album's ZIP filename
    expect(screen.getByTestId('zip-summary-card').textContent).not.toContain('other_album.zip');

    fireEvent.click(screen.getByTestId('export-share-zip-btn'));

    await waitFor(
      () => {
        expect(exportMocks.downloadAndExportZip).toHaveBeenCalledTimes(1);
      },
      { timeout: 5000 },
    );

    expect(exportMocks.createExport).toHaveBeenCalledWith('proj_1', 'alb_1');
    expect(exportMocks.getExport).toHaveBeenCalledTimes(2);
    expect(exportMocks.getSignedExportDownload).toHaveBeenCalledWith('exp_new_1');
    expect(exportMocks.downloadAndExportZip).toHaveBeenCalledWith({
      url: 'https://storage.example.com/signed-zip',
      fileName: 'lamb_orange_exp1.zip',
      expectedSha256: 'a'.repeat(64),
      mode: 'share',
    });

    const toasts = useUiStore.getState().toasts;
    expect(toasts.some((toast) => toast.tone === 'mint')).toBe(true);
    unmount();
  });

  it('auto-retries updateAlbumItems once with server rev on 409 STALE_REVISION', async () => {
    exportMocks.updateAlbumItems
      .mockRejectedValueOnce(
        new ApiError(409, 'STALE_REVISION', 'Album revision mismatch', {
          ok: false,
          error: { code: 'STALE_REVISION', message: 'Album revision mismatch', details: { rev: 4 } },
        }),
      )
      .mockResolvedValueOnce({ album_id: 'alb_1', rev: 5, items: [{ position: 1, slot_id: 'slot_1' }] });

    const { unmount } = render(<ExportZipScreen />);
    fireEvent.click(screen.getByTestId('manage-album-slots-btn'));
    fireEvent.click(screen.getByTestId('save-album-slots-btn'));

    await waitFor(() => {
      expect(exportMocks.updateAlbumItems).toHaveBeenCalledTimes(2);
    });
    expect(exportMocks.updateAlbumItems).toHaveBeenNthCalledWith(1, 'alb_1', {
      rev: 1,
      items: [{ position: 1, slot_id: 'slot_1' }],
    });
    expect(exportMocks.updateAlbumItems).toHaveBeenNthCalledWith(2, 'alb_1', {
      rev: 4,
      items: [{ position: 1, slot_id: 'slot_1' }],
    });
    expect(useUiStore.getState().toasts.some((toast) => toast.tone === 'mint')).toBe(true);
    unmount();
  });

  it('maps PREFLIGHT_FAILED physical blockers to clear localized guidance', () => {
    const fakeT = (k: string) => k;
    const emptyErr = new ApiError(422, 'PREFLIGHT_FAILED', 'Export pre-flight failed', {
      ok: false,
      error: { code: 'PREFLIGHT_FAILED', details: { failures: [{ code: 'ALBUM_EMPTY' }] } },
    });
    expect(errorText(emptyErr, fakeT as never)).toBe('errExportEmptyAlbum');

    const noChampErr = new ApiError(422, 'PREFLIGHT_FAILED', 'Export pre-flight failed', {
      ok: false,
      error: { code: 'PREFLIGHT_FAILED', details: { failures: [{ code: 'NO_CHAMPION' }] } },
    });
    expect(errorText(noChampErr, fakeT as never)).toBe('errExportSlotNotReady');

    const otherErr = new ApiError(422, 'PREFLIGHT_FAILED', 'Export pre-flight failed', {
      ok: false,
      error: { code: 'PREFLIGHT_FAILED', details: { failures: [{ code: 'UNKNOWN_RULE' }] } },
    });
    expect(errorText(otherErr, fakeT as never)).toBe('errExportPreflightFailed');
  });
});
