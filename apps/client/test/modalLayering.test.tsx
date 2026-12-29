import { fireEvent, render, screen } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FloatingDock } from '../src/components/FloatingDock';
import { ExportZipScreen } from '../src/screens/ExportZipScreen';
import { useStudioStore } from '../src/store/studioStore';
import { useUiStore } from '../src/store/uiStore';

const CLIENT_SRC_DIR = resolve(__dirname, '../src');

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsxFiles(full));
    } else if (entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function extractRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `CSS rule ${selector} should exist`).toBeTruthy();
  return match![1];
}

function extractZIndex(css: string, selector: string): number {
  const body = extractRuleBody(css, selector);
  const zMatch = body.match(/z-index\s*:\s*(\d+)/);
  expect(zMatch, `CSS rule ${selector} should define numeric z-index`).toBeTruthy();
  return Number(zMatch![1]);
}

describe('Modal layering above FloatingDock on iOS WKWebView', () => {
  beforeEach(() => {
    useUiStore.setState({ locale: 'zh-CN', activeTab: 'export', toasts: [] });
    useStudioStore.setState({
      loading: false,
      projects: [{ id: 'proj_1', name: '羊羊大橘', theme: '可爱日常' }],
      activeProjectId: 'proj_1',
      slots: [
        { id: 'slot_1', ordinal: 1, meaning_word: '加油', caption: '冲鸭', status: 'ready' },
        { id: 'slot_2', ordinal: 2, meaning_word: '快乐', caption: '咩天开心', status: 'ready' },
      ],
      albums: [
        {
          id: 'alb_1',
          project_id: 'proj_1',
          title: '羊羊大橘第一弹',
          capacity: 16,
          slot_ids: ['slot_1'],
        },
      ],
      activeAlbumId: 'alb_1',
      albumValidation: null,
      albumArt: [],
      designerProfile: null,
      exports: [],
      batches: [],
      threads: [],
      refreshAlbumData: vi.fn().mockResolvedValue(undefined),
      refreshProjectData: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('portals ExportZipScreen create-album and manage-slots modals to document.body outside .sf-scroll and .sf-shell', () => {
    const { unmount } = render(
      <div className="sf-shell" data-testid="test-shell">
        <ExportZipScreen />
        <FloatingDock />
      </div>,
    );

    const shell = screen.getByTestId('test-shell');
    const scrollContainer = screen.getByTestId('screen-export');
    const dock = screen.getByTestId('floating-dock');
    expect(shell.contains(scrollContainer)).toBe(true);
    expect(shell.contains(dock)).toBe(true);

    // Open Create Album modal (the exact dialog shown blocked by the tab dock on iOS)
    fireEvent.click(screen.getByTestId('create-album-btn'));
    const createModal = screen.getByTestId('create-album-modal');
    const createBackdrop = createModal.closest('.modal-backdrop');
    expect(createBackdrop).toBeTruthy();
    expect(createBackdrop!.parentElement).toBe(document.body);
    expect(scrollContainer.contains(createBackdrop!)).toBe(false);
    expect(shell.contains(createBackdrop!)).toBe(false);
    expect(screen.getByTestId('confirm-create-album-btn')).toBeTruthy();

    // Close Create Album modal via backdrop click, then open Manage Album Slots modal
    fireEvent.click(createBackdrop!);
    expect(screen.queryByTestId('create-album-modal')).toBeNull();

    fireEvent.click(screen.getByTestId('manage-album-slots-btn'));
    const slotsModal = screen.getByTestId('album-slots-modal');
    const slotsBackdrop = slotsModal.closest('.modal-backdrop');
    expect(slotsBackdrop).toBeTruthy();
    expect(slotsBackdrop!.parentElement).toBe(document.body);
    expect(scrollContainer.contains(slotsBackdrop!)).toBe(false);
    expect(shell.contains(slotsBackdrop!)).toBe(false);
    expect(screen.getByTestId('save-album-slots-btn')).toBeTruthy();

    unmount();
  });

  it('enforces CSS z-index hierarchy and omits legacy -webkit-overflow-scrolling stacking trap on .sf-scroll', () => {
    const baseCss = readFileSync(join(CLIENT_SRC_DIR, 'styles/base.css'), 'utf8');
    const scrollBody = extractRuleBody(baseCss, '.sf-scroll');
    expect(scrollBody).not.toMatch(/-webkit-overflow-scrolling\s*:\s*touch/i);

    const dockZ = extractZIndex(baseCss, '.dock');
    const bottomBarZ = extractZIndex(baseCss, '.bottom-bar');
    const modalZ = extractZIndex(baseCss, '.modal-backdrop');
    const toastZ = extractZIndex(baseCss, '.toast-stack');

    expect(modalZ).toBeGreaterThan(dockZ);
    expect(modalZ).toBeGreaterThan(bottomBarZ);
    expect(toastZ).toBeGreaterThan(modalZ);
  });

  it('renders every .modal-backdrop file through ModalPortal so no screen modal is trapped inside .sf-scroll', () => {
    const tsxFiles = collectTsxFiles(CLIENT_SRC_DIR);
    const modalFiles: string[] = [];

    for (const file of tsxFiles) {
      const src = readFileSync(file, 'utf8');
      if (!src.includes('modal-backdrop')) continue;
      modalFiles.push(file);
      expect(src, `${file} renders .modal-backdrop and must use <ModalPortal>`).toMatch(/<ModalPortal>/);
    }

    expect(modalFiles.length).toBeGreaterThanOrEqual(11);
  });
});
