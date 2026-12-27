import { describe, expect, it, vi } from 'vitest';
import { ApiError, type StudioApiClient } from '../src/net/api';
import {
  applyCropHandleDrag,
  clampCropRect,
  computeOutputPixels,
  fitAspectPreset,
  FULL_CROP_RECT,
  getRotatedDims,
  isCropModified,
  normalizeRotation,
  presetToAspect,
} from '../src/net/imageCrop';
import { replaceReferencePhotoInProject } from '../src/net/mediaUpload';
import type { CharacterRef } from '../src/net/types';

describe('imageCrop geometry helpers', () => {
  it('normalizes rotation degrees to 0/90/180/270 and computes rotated dims', () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(90)).toBe(90);
    expect(normalizeRotation(360)).toBe(0);
    expect(normalizeRotation(-90)).toBe(270);
    expect(getRotatedDims(1200, 800, 0)).toEqual({ w: 1200, h: 800 });
    expect(getRotatedDims(1200, 800, 90)).toEqual({ w: 800, h: 1200 });
    expect(getRotatedDims(1200, 800, 180)).toEqual({ w: 1200, h: 800 });
    expect(getRotatedDims(1200, 800, 270)).toEqual({ w: 800, h: 1200 });
  });

  it('detects crop or rotation modifications accurately', () => {
    expect(isCropModified(FULL_CROP_RECT, 0)).toBe(false);
    expect(isCropModified(FULL_CROP_RECT, 90)).toBe(true);
    expect(isCropModified({ x: 0.05, y: 0, w: 0.95, h: 1 }, 0)).toBe(true);
    expect(isCropModified({ x: 0, y: 0, w: 0.999, h: 0.999 }, 0)).toBe(false);
  });

  it('fits aspect presets with exact pixel aspect ratios inside non-square images', () => {
    // 1200x600 landscape (2:1)
    const sq = fitAspectPreset(1200, 600, '1:1');
    expect(sq.h).toBeCloseTo(1, 5);
    expect(sq.w).toBeCloseTo(0.5, 5);
    expect(sq.x).toBeCloseTo(0.25, 5);
    expect(sq.y).toBeCloseTo(0, 5);

    const r34 = fitAspectPreset(1200, 600, '3:4');
    const pixRatio = (r34.w * 1200) / (r34.h * 600);
    expect(pixRatio).toBeCloseTo(3 / 4, 4);

    // 600x1200 portrait (1:2)
    const r43 = fitAspectPreset(600, 1200, '4:3');
    expect(r43.w).toBeCloseTo(1, 5);
    expect((r43.w * 600) / (r43.h * 1200)).toBeCloseTo(4 / 3, 4);
  });

  it('clamps move and free-form corner/edge drags cleanly within [0, 1] and min size', () => {
    const start = { x: 0.2, y: 0.2, w: 0.5, h: 0.5 };
    const moved = applyCropHandleDrag(start, 'move', 0.8, -0.5, 1000, 1000, null);
    expect(moved).toEqual({ x: 0.5, y: 0, w: 0.5, h: 0.5 });

    const shrunk = applyCropHandleDrag(start, 'se', -0.9, -0.9, 1000, 1000, null);
    expect(shrunk.x).toBeCloseTo(0.2, 5);
    expect(shrunk.y).toBeCloseTo(0.2, 5);
    expect(shrunk.w).toBeGreaterThanOrEqual(0.08);
    expect(shrunk.h).toBeGreaterThanOrEqual(0.08);

    const nw = applyCropHandleDrag(start, 'nw', -0.1, 0.1, 1000, 1000, null);
    expect(nw.x).toBeCloseTo(0.1, 5);
    expect(nw.y).toBeCloseTo(0.3, 5);
    expect(nw.x + nw.w).toBeCloseTo(0.7, 5);
    expect(nw.y + nw.h).toBeCloseTo(0.7, 5);

    const clamped = clampCropRect({ x: -0.2, y: 0.95, w: 0.3, h: 0.2 });
    expect(clamped.x).toBe(0);
    expect(clamped.y + clamped.h).toBeLessThanOrEqual(1);
  });

  it('preserves locked pixel aspect ratio across corner and edge drags', () => {
    const rotW = 1000;
    const rotH = 500;
    const start = fitAspectPreset(rotW, rotH, '1:1');
    const aspect = presetToAspect('1:1')!;

    const cornerDragged = applyCropHandleDrag(start, 'se', -0.15, -0.05, rotW, rotH, aspect);
    expect(cornerDragged.x).toBeCloseTo(start.x, 5);
    expect(cornerDragged.y).toBeCloseTo(start.y, 5);
    expect((cornerDragged.w * rotW) / (cornerDragged.h * rotH)).toBeCloseTo(1, 3);

    const edgeDragged = applyCropHandleDrag(start, 'e', -0.1, 0, rotW, rotH, aspect);
    expect((edgeDragged.w * rotW) / (edgeDragged.h * rotH)).toBeCloseTo(1, 3);
    expect(edgeDragged.y).toBeGreaterThanOrEqual(0);
    expect(edgeDragged.y + edgeDragged.h).toBeLessThanOrEqual(1);
  });

  it('computes cropped pixel bounds and caps longest output edge at maxEdgePx', () => {
    const small = computeOutputPixels(800, 600, { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, 0);
    expect(small).toEqual({
      rotW: 800,
      rotH: 600,
      sx: 200,
      sy: 150,
      sw: 400,
      sh: 300,
      outW: 400,
      outH: 300,
    });

    const large = computeOutputPixels(4000, 3000, FULL_CROP_RECT, 90, 2048);
    expect(large.rotW).toBe(3000);
    expect(large.rotH).toBe(4000);
    expect(large.outH).toBe(2048);
    expect(large.outW).toBe(1536);
  });
});

describe('replaceReferencePhotoInProject atomic replacement', () => {
  it('replaces a reference photo while preserving position and metadata', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/media/sign-put')) {
        calls.push('sign-put');
        return new Response(
          JSON.stringify({ object: 'obj/cropped.png', already_exists: false, put_url: 'https://upload.example/put' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      calls.push('put');
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const apiMock = {
      ingestAssetFromMedia: vi.fn(async () => {
        calls.push('ingest');
        return { id: 'ast_new', sha256: 'deadbeef', url: 'https://cdn.example/new.png' };
      }),
      addProjectRef: vi.fn(async () => {
        calls.push('addRef');
        return { id: 'ref_new', role: 'style_ref', label: 'Cropped Ref', note: 'Face only' } as CharacterRef;
      }),
      deleteProjectRef: vi.fn(async () => {
        calls.push('deleteOld');
      }),
      reorderProjectRefs: vi.fn(async () => {
        calls.push('reorder');
      }),
      patchProjectRef: vi.fn(async () => ({ id: 'ref_new' } as CharacterRef)),
    } as unknown as StudioApiClient;

    const existing: CharacterRef = {
      id: 'ref_2',
      role: 'style_ref',
      label: 'Old Ref',
      note: 'Original note',
      meta: { aspects: ['face'], use: false },
    };
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'crop.png', { type: 'image/png' });

    const res = await replaceReferencePhotoInProject({
      relayOrigin: 'https://relay.example',
      deviceToken: 'tok_test',
      api: apiMock,
      projectId: 'proj_1',
      existingRef: existing,
      currentRefIds: ['ref_1', 'ref_2', 'ref_3'],
      file,
      label: 'Cropped Ref',
      note: 'Face only',
    });

    vi.unstubAllGlobals();

    expect(res.replaced).toBe(true);
    expect(res.ref.id).toBe('ref_new');
    expect(calls).toEqual(['sign-put', 'put', 'ingest', 'addRef', 'deleteOld', 'reorder']);
    expect(apiMock.addProjectRef).toHaveBeenCalledWith('proj_1', {
      asset_id: 'ast_new',
      sha256: 'deadbeef',
      role: 'style_ref',
      label: 'Cropped Ref',
      note: 'Face only',
      aspects: ['face'],
    });
    expect(apiMock.patchProjectRef).toHaveBeenCalledWith('proj_1', 'ref_new', { use: false });
    expect(apiMock.deleteProjectRef).toHaveBeenCalledWith('proj_1', 'ref_2');
    expect(apiMock.reorderProjectRefs).toHaveBeenCalledWith('proj_1', ['ref_1', 'ref_new', 'ref_3']);
  });

  it('recovers cleanly when project is already at max_refs (REF_LIMIT)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/media/sign-put')) {
        return new Response(
          JSON.stringify({ object: 'obj/cropped2.png', already_exists: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    let addAttempts = 0;
    const apiMock = {
      ingestAssetFromMedia: vi.fn(async () => ({ id: 'ast_lim', sha256: 'cafebabe', url: 'https://cdn.example/lim.png' })),
      addProjectRef: vi.fn(async () => {
        addAttempts += 1;
        if (addAttempts === 1) throw new ApiError(409, 'REF_LIMIT', 'At most 12 reference images');
        return { id: 'ref_lim_new', role: 'style_ref', label: 'Limit Ref' } as CharacterRef;
      }),
      deleteProjectRef: vi.fn(async () => undefined),
      reorderProjectRefs: vi.fn(async () => undefined),
      patchProjectRef: vi.fn(async () => ({ id: 'ref_lim_new' } as CharacterRef)),
    } as unknown as StudioApiClient;

    const existing: CharacterRef = { id: 'ref_old', role: 'style_ref', label: 'Limit Ref' };
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'crop.png', { type: 'image/png' });

    const res = await replaceReferencePhotoInProject({
      relayOrigin: 'https://relay.example',
      deviceToken: 'tok_test',
      api: apiMock,
      projectId: 'proj_1',
      existingRef: existing,
      currentRefIds: ['ref_old'],
      file,
      label: 'Limit Ref',
      note: '',
    });

    vi.unstubAllGlobals();

    expect(res.replaced).toBe(true);
    expect(res.ref.id).toBe('ref_lim_new');
    expect(apiMock.deleteProjectRef).toHaveBeenCalledTimes(1);
    expect(apiMock.addProjectRef).toHaveBeenCalledTimes(2);
    expect(apiMock.reorderProjectRefs).not.toHaveBeenCalled();
  });

  it('short-circuits self-duplicate asset_id without deleting the existing ref', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ object: 'obj/same.png', already_exists: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const apiMock = {
      ingestAssetFromMedia: vi.fn(async () => ({ id: 'ast_same', sha256: '1111', url: 'https://cdn.example/same.png' })),
      addProjectRef: vi.fn(),
      deleteProjectRef: vi.fn(),
      reorderProjectRefs: vi.fn(),
      patchProjectRef: vi.fn(async () => ({ id: 'ref_same', label: 'Renamed', note: 'Updated' } as CharacterRef)),
    } as unknown as StudioApiClient;

    const existing: CharacterRef = { id: 'ref_same', asset_id: 'ast_same', role: 'style_ref', label: 'Old' };
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'crop.png', { type: 'image/png' });

    const res = await replaceReferencePhotoInProject({
      relayOrigin: 'https://relay.example',
      deviceToken: 'tok_test',
      api: apiMock,
      projectId: 'proj_1',
      existingRef: existing,
      currentRefIds: ['ref_same'],
      file,
      label: 'Renamed',
      note: 'Updated',
    });

    vi.unstubAllGlobals();

    expect(res.replaced).toBe(false);
    expect(apiMock.addProjectRef).not.toHaveBeenCalled();
    expect(apiMock.deleteProjectRef).not.toHaveBeenCalled();
    expect(apiMock.patchProjectRef).toHaveBeenCalledWith('proj_1', 'ref_same', { label: 'Renamed', note: 'Updated' });
  });

  it('rolls back original ref if REF_LIMIT retry addProjectRef fails', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ object: 'obj/dup.png', already_exists: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    let addCall = 0;
    const apiMock = {
      ingestAssetFromMedia: vi.fn(async () => ({ id: 'ast_other_dup', sha256: '2222', url: 'https://cdn.example/dup.png' })),
      addProjectRef: vi.fn(async () => {
        addCall += 1;
        if (addCall === 1) throw new ApiError(409, 'REF_LIMIT', 'Max 12 refs');
        if (addCall === 2) throw new ApiError(409, 'REF_DUPLICATE', 'Duplicate of another ref');
        return { id: 'ref_restored', role: 'style_ref', label: 'Original' } as CharacterRef;
      }),
      deleteProjectRef: vi.fn(async () => undefined),
      reorderProjectRefs: vi.fn(async () => undefined),
      patchProjectRef: vi.fn(async () => ({ id: 'ref_restored' } as CharacterRef)),
    } as unknown as StudioApiClient;

    const existing: CharacterRef = {
      id: 'ref_orig',
      asset_id: 'ast_orig',
      role: 'style_ref',
      label: 'Original',
      note: 'Keep me',
      meta: { aspects: ['hair'], use: true },
    };
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'crop.png', { type: 'image/png' });

    await expect(
      replaceReferencePhotoInProject({
        relayOrigin: 'https://relay.example',
        deviceToken: 'tok_test',
        api: apiMock,
        projectId: 'proj_1',
        existingRef: existing,
        currentRefIds: ['ref_a', 'ref_orig'],
        file,
        label: 'New',
        note: 'New note',
      }),
    ).rejects.toMatchObject({ code: 'REF_DUPLICATE' });

    vi.unstubAllGlobals();

    expect(apiMock.addProjectRef).toHaveBeenCalledTimes(3);
    expect(apiMock.addProjectRef).toHaveBeenLastCalledWith('proj_1', {
      asset_id: 'ast_orig',
      role: 'style_ref',
      label: 'Original',
      note: 'Keep me',
      aspects: ['hair'],
    });
    expect(apiMock.reorderProjectRefs).toHaveBeenCalledWith('proj_1', ['ref_a', 'ref_restored']);
  });

  it('tolerates 404 on concurrent old-ref delete and retries reorder once on STALE_ORDER', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ object: 'obj/ok.png', already_exists: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    let reorderCalls = 0;
    const apiMock = {
      ingestAssetFromMedia: vi.fn(async () => ({ id: 'ast_ok', sha256: '3333', url: 'https://cdn.example/ok.png' })),
      addProjectRef: vi.fn(async () => ({ id: 'ref_new', role: 'style_ref', label: 'New' } as CharacterRef)),
      deleteProjectRef: vi.fn(async () => {
        throw new ApiError(404, 'NOT_FOUND', 'Already deleted');
      }),
      reorderProjectRefs: vi.fn(async () => {
        reorderCalls += 1;
        if (reorderCalls === 1) {
          throw new ApiError(409, 'STALE_ORDER', 'Stale order', {
            error: { details: { ids: ['ref_1', 'ref_3', 'ref_4', 'ref_new'] } },
          });
        }
      }),
      patchProjectRef: vi.fn(),
    } as unknown as StudioApiClient;

    const existing: CharacterRef = { id: 'ref_2', asset_id: 'ast_2', role: 'style_ref', label: 'Old' };
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'crop.png', { type: 'image/png' });

    const res = await replaceReferencePhotoInProject({
      relayOrigin: 'https://relay.example',
      deviceToken: 'tok_test',
      api: apiMock,
      projectId: 'proj_1',
      existingRef: existing,
      currentRefIds: ['ref_1', 'ref_2', 'ref_3'],
      file,
      label: 'New',
      note: '',
    });

    vi.unstubAllGlobals();

    expect(res.replaced).toBe(true);
    expect(apiMock.reorderProjectRefs).toHaveBeenCalledTimes(2);
    expect(apiMock.reorderProjectRefs).toHaveBeenLastCalledWith('proj_1', ['ref_1', 'ref_new', 'ref_3', 'ref_4']);
  });
});
