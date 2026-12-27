import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DICTS, SUPPORTED_LOCALES, translate } from '../src/i18n';
import { zhCN } from '../src/i18n/locales/zh-CN';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '../src');

// Matches Unicode pictographic emojis and variation selector emoji markers.
const EMOJI_RE = /[\p{Extended_Pictographic}\uFE0F]/u;

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('i18n parity & zero-emoji UI invariant', () => {
  it('enforces 100% key parity across zh-CN, en, and ja', () => {
    const baseKeys = Object.keys(zhCN).sort();
    for (const loc of SUPPORTED_LOCALES) {
      const dict = DICTS[loc];
      expect(Object.keys(dict).sort()).toEqual(baseKeys);
      for (const key of baseKeys) {
        const val = dict[key as keyof typeof zhCN];
        expect(typeof val).toBe('string');
        expect(val.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('interpolates template variables cleanly across all locales', () => {
    expect(translate('zh-CN', 's2BatchCta', { count: 16 })).toContain('16');
    expect(translate('en', 's2BatchCta', { count: 16 })).toContain('16');
    expect(translate('ja', 's2BatchCta', { count: 16 })).toContain('16');
  });

  it('contains ZERO UI emojis across all locale dictionaries and client src files', () => {
    const violations: string[] = [];
    for (const file of collectSourceFiles(SRC_ROOT)) {
      const text = readFileSync(file, 'utf8');
      const match = EMOJI_RE.exec(text);
      if (match) {
        violations.push(`${path.relative(SRC_ROOT, file)}: found "${match[0]}"`);
      }
    }
    expect(violations).toEqual([]);
  });
});
