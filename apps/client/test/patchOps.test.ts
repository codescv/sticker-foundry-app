import { describe, expect, it } from 'vitest';
import {
  buildCanvasPatchOps,
  buildForkPayload,
  DEFAULT_RECIPE,
  normalizeRecipe,
} from '../src/net/patchOps';
import { ALLOWLISTED_PATCH_POINTERS } from '../src/net/types';

describe('Canvas 2D WYSIWYG RFC 6902 patch builder (§2.4)', () => {
  it('emits zero ops when draft matches base recipe', () => {
    const base = normalizeRecipe(undefined, 'Hello');
    expect(buildCanvasPatchOps(base, { ...base, offset_480: [...base.offset_480] })).toEqual([]);
  });

  it('emits only allowlisted pointers, clamps out-of-range values, and sets entry_stage=assemble', () => {
    const base = { ...DEFAULT_RECIPE, caption_text: 'Old' };
    const draft = {
      extra_scale: 2.8, // clamped to 1.5
      offset_480: [240, -190] as [number, number], // clamped to [120, -120]
      caption_enabled: false,
      caption_text: 'Line1\r\nLine2\0' + 'x'.repeat(60), // scrubbed & capped at 40
      caption_y_480: 999, // clamped to 470
      caption_size_scale: 0.1, // clamped to 0.5
      caption_anim: 'bounce' as const,
    };

    const payload = buildForkPayload(base, draft, 'Adjust layout\r\n');
    expect(payload.entry_stage).toBe('assemble');
    expect(payload.label).toBe('Adjust layout');
    expect(payload.patch_ops.length).toBe(7);

    for (const op of payload.patch_ops) {
      expect(op.op).toBe('replace');
      expect(ALLOWLISTED_PATCH_POINTERS).toContain(op.path);
    }

    const byPath = new Map(payload.patch_ops.map((o) => [o.path, o.value]));
    expect(byPath.get('/layout/extra_scale')).toBe(1.5);
    expect(byPath.get('/layout/offset_480')).toEqual([120, -120]);
    expect(byPath.get('/caption/enabled')).toBe(false);
    expect(String(byPath.get('/caption/text')).length).toBe(40);
    expect(String(byPath.get('/caption/text'))).not.toMatch(/[\r\n\0]/);
    expect(byPath.get('/caption/y_480')).toBe(470);
    expect(byPath.get('/caption/size_scale')).toBe(0.5);
    expect(byPath.get('/caption/anim')).toBe('bounce');
  });
});
