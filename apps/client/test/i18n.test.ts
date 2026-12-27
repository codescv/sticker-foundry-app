import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFECT_CHIPS, REFINE_CHIPS } from '@sticker-foundry/protocol';
import { describe, expect, it } from 'vitest';
import { DICTS, SUPPORTED_LOCALES, translate, type I18nKey } from '../src/i18n';
import { formatChipLabel, getChipI18nKey } from '../src/i18n/chips';
import { errorText } from '../src/i18n/errors';
import { zhCN } from '../src/i18n/locales/zh-CN';
import { ApiError } from '../src/net/api';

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

describe('i18n parity, protocol chip coverage, localized errors & zero-emoji invariant', () => {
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

  it('localizes 100% of DEFECT_CHIPS and REFINE_CHIPS across all 3 locales and falls back cleanly', () => {
    const allCodes = [...DEFECT_CHIPS, ...REFINE_CHIPS];
    for (const loc of SUPPORTED_LOCALES) {
      const t = (key: I18nKey, vars?: Record<string, string | number>) => translate(loc, key, vars);
      for (const code of allCodes) {
        const key = getChipI18nKey(code);
        expect(key, `missing chip i18n key for ${code}`).not.toBeNull();
        const label = formatChipLabel(code, t);
        expect(label.trim().length).toBeGreaterThan(0);
        expect(label).not.toBe(code);
      }
      // Unknown raw codes never leak raw snake_case strings
      expect(formatChipLabel('unknown_internal_code', t)).toBe(t('s3ChipFallback'));
      expect(formatChipLabel(undefined, t)).toBe(t('s3ChipFallback'));
    }
  });

  it('maps ApiError codes/statuses and generic errors to localized strings (never raw English or loading)', () => {
    const cases: Array<[unknown, I18nKey]> = [
      [new ApiError(503, 'ENGINE_OFFLINE', 'Host offline raw'), 'errEngineOffline'],
      [new ApiError(503, 'EMAIL_BRIDGE_UNAVAILABLE', 'Host email delivery failed'), 'errAgentChannelUnavailable'],
      [new ApiError(429, 'RATE_LIMITED', 'Rate limited raw'), 'errRateLimited'],
      [new ApiError(429, 'CAP_EXCEEDED', 'Bridge hourly paid-call cap exceeded'), 'errCapExceeded'],
      [new ApiError(413, 'TOO_LARGE', 'Payload too large'), 'errTooLarge'],
      [new ApiError(413, 'REF_TOO_LARGE', 'Reference too large'), 'errTooLarge'],
      [new ApiError(409, 'REF_DUPLICATE', 'Duplicate reference'), 'errRefDuplicate'],
      [new ApiError(409, 'REF_LIMIT', 'Reference limit reached'), 'errRefLimit'],
      [new ApiError(415, 'UNSUPPORTED_MEDIA', 'Bad mime'), 'errUnsupportedMedia'],
      [new ApiError(404, 'NOT_FOUND', 'Route not allowlisted'), 'errNotFound'],
      [new ApiError(400, 'INVALID_PATCH_OP', 'Disallowed pointer'), 'errBadRequest'],
      [new ApiError(429, 'BUSY', 'Busy'), 'errBusy'],
      [new ApiError(409, 'JOBS_ACTIVE', 'Jobs active'), 'errJobsActive'],
      [new ApiError(422, 'INPUT_REQUIRED', 'Input required'), 'errInputRequired'],
      [new ApiError(422, 'MASTER_NOT_LOCKED', 'Master not locked'), 'errMasterNotLocked'],
      [new ApiError(422, 'CONCEPT_INCOMPLETE', 'Concept incomplete'), 'errConceptIncomplete'],
      [new ApiError(422, 'CAPABILITY_MISSING', 'Capability missing'), 'errCapabilityMissing'],
      [new ApiError(409, 'STALE_REVISION', 'Stale rev'), 'errStaleRevision'],
      [new ApiError(504, 'RPC_TIMEOUT', 'Host bridge RPC timed out'), 'errTimeout'],
      [new ApiError(401, 'UNAUTHORIZED', 'Unauthorized'), 'errUnauthorized'],
      [new Error('Random raw english exception'), 'errGeneric'],
      ['non-error', 'errGeneric'],
    ];
    for (const loc of SUPPORTED_LOCALES) {
      const t = (key: I18nKey, vars?: Record<string, string | number>) => translate(loc, key, vars);
      for (const [err, expectedKey] of cases) {
        const resolved = errorText(err, t);
        expect(resolved).toBe(t(expectedKey));
        expect(resolved).not.toBe(t('loading'));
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

  it('never exposes email/mail wording, QA wording, or hardcoded fur/accessory copy', () => {
    const emailRe = /邮件|发信|邮箱|回信|收件|\b(e-?mail|gmail|mail)\b|メール|宛先/i;
    const qaRe = /质检|品質検査|品質チェック|品質確認|\bQA\b/;
    const forbiddenCopyRe = /毛色|配饰特征/;
    const violations: string[] = [];
    for (const loc of SUPPORTED_LOCALES) {
      const dict = DICTS[loc];
      for (const [key, val] of Object.entries(dict)) {
        // Settings App Feedback keys (`appFeedback*`) explicitly open the device's mail composer.
        if (!key.startsWith('appFeedback') && emailRe.test(val)) {
          violations.push(`${loc}.${key} exposes email wording: "${val}"`);
        }
        if (qaRe.test(val)) {
          violations.push(`${loc}.${key} exposes QA wording: "${val}"`);
        }
        if (forbiddenCopyRe.test(val)) {
          violations.push(`${loc}.${key} contains non-generic copy: "${val}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
