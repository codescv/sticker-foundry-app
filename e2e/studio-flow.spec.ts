import { expect, test } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { startE2eStack, type E2eStack } from './server';

let stack: E2eStack;

test.beforeAll(async () => {
  stack = await startE2eStack();
});

test.afterAll(async () => {
  if (stack) await stack.stop();
});

test('Full 6-screen Neon flow: Pairing -> Character -> Ideas -> Board -> Fine-Tune -> Email -> PK -> Export -> 3 Locales -> 0 CSP/Storage leaks', async ({
  page,
}) => {
  const consoleErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    consoleErrors.push(String(err));
  });

  await page.addInitScript(() => {
    (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
    window.addEventListener('securitypolicyviolation', (ev) => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
        `${ev.violatedDirective}:${ev.blockedURI}`,
      );
    });
  });

  // 1. Pairing Screen
  await page.goto(stack.baseUrl);
  await expect(page.getByTestId('pairing-screen')).toBeVisible();

  await page.getByTestId('pair-url-input').fill(stack.baseUrl);
  await page.getByTestId('pair-code-input').fill(stack.pairCode);
  await page.getByTestId('pair-submit-btn').click();

  // 2. Screen 01 Character Design
  await expect(page.getByTestId('screen-character')).toBeVisible();
  await expect(page.getByTestId('master-hero-card')).toBeVisible();
  // Verify non-generic copy and email wording are absent from Character UI
  await expect(page.getByTestId('screen-character')).not.toContainText('毛色');
  await expect(page.getByTestId('screen-character')).not.toContainText('邮件');
  await expect(page.getByTestId('screen-character')).not.toContainText('Email');

  // Presets + custom free-text art direction + AI style ideation
  await page.getByTestId('style-pill-watercolor').click();
  await page.getByTestId('style-pill-flat_outline').click();
  await page.getByTestId('custom-style-input').fill('Warm retro storybook cel');
  await page.getByTestId('ai-ideate-style-btn').click();
  const firstAiStyle = page.locator('[data-testid^="ai-style-option-"]').first();
  await expect(firstAiStyle).toBeVisible();
  await firstAiStyle.click();

  // Delete candidate character with confirmation modal (cancel keeps it, confirm deletes it)
  const altDeleteBtn = page.locator('[data-testid^="master-alt-"] [data-testid^="delete-candidate-btn-"]').first();
  if (await altDeleteBtn.isVisible().catch(() => false)) {
    const beforeAlts = await page.locator('[data-testid^="master-alt-"]').count();
    await altDeleteBtn.click();
    await expect(page.getByTestId('confirm-delete-candidate-modal')).toBeVisible();
    await page.getByTestId('cancel-delete-candidate-btn').click();
    await expect(page.getByTestId('confirm-delete-candidate-modal')).toBeHidden();
    expect(await page.locator('[data-testid^="master-alt-"]').count()).toBe(beforeAlts);

    await altDeleteBtn.click();
    await expect(page.getByTestId('confirm-delete-candidate-modal')).toBeVisible();
    await page.getByTestId('confirm-delete-candidate-btn').click();
    await expect(page.getByTestId('confirm-delete-candidate-modal')).toBeHidden();
    await expect(page.locator('[data-testid^="master-alt-"]')).toHaveCount(beforeAlts - 1);
  }

  // Submit requirement directly to rear Agent from Character tab -> shows inline progress card
  await page.getByTestId('master-requirement-input').fill('Bright lively standing pose matching reference');
  await page.getByTestId('generate-master-btn').click();
  await expect(page.getByTestId('master-progress-card')).toBeVisible();

  // 3. Screen 02 Idea & Slot Generator
  await page.getByTestId('tab-ideas').click();
  await expect(page.getByTestId('screen-ideas')).toBeVisible();
  await page.getByTestId('pack-count-24').click();
  await page.getByTestId('pack-count-16').click();

  // Fast Add Slot + Decoupled Slot Name vs Caption + Delete Confirmation Modal
  const slotsBeforeAdd = await page.locator('[data-testid^="idea-slot-"]').count();
  await page.getByTestId('add-slot-btn').click();
  await expect(page.locator('[data-testid^="idea-slot-"]')).toHaveCount(slotsBeforeAdd + 1);
  // Newly added slot opens in inline edit mode: verify decoupled name (non-empty) + blank caption (textless)
  const newNameInput = page.locator('[data-testid^="slot-name-input-"]').first();
  const newCaptionInput = page.locator('[data-testid^="slot-caption-input-"]').first();
  const newSaveBtn = page.locator('[data-testid^="slot-save-btn-"]').first();
  await newNameInput.fill('HappyDance');
  await newCaptionInput.fill('');
  await newSaveBtn.click();
  await expect(page.locator('[data-testid^="slot-name-chip-"]').last()).toContainText('HappyDance');
  await expect(page.locator('[data-testid^="slot-textless-badge-"]').last()).toBeVisible();

  // Re-open inline editor and set a distinct caption different from slot name
  await page.locator('[data-testid^="slot-edit-trigger-"]').last().click();
  await page.locator('[data-testid^="slot-caption-input-"]').first().fill('Yay!');
  await page.locator('[data-testid^="slot-save-btn-"]').first().click();
  await expect(page.locator('[data-testid^="slot-name-chip-"]').last()).toContainText('HappyDance');
  await expect(page.locator('[data-testid^="slot-caption-badge-"]').last()).toContainText('Yay!');

  const lastDeleteBtn = page.locator('[data-testid^="delete-slot-btn-"]').last();
  await lastDeleteBtn.click();
  await expect(page.getByTestId('confirm-delete-slot-modal')).toBeVisible();
  await page.getByTestId('cancel-delete-slot-btn').click();
  await expect(page.getByTestId('confirm-delete-slot-modal')).toBeHidden();
  await expect(page.locator('[data-testid^="idea-slot-"]')).toHaveCount(slotsBeforeAdd + 1);

  await lastDeleteBtn.click();
  await expect(page.getByTestId('confirm-delete-slot-modal')).toBeVisible();
  await page.getByTestId('confirm-delete-slot-btn').click();
  await expect(page.getByTestId('confirm-delete-slot-modal')).toBeHidden();
  await expect(page.locator('[data-testid^="idea-slot-"]')).toHaveCount(slotsBeforeAdd);

  await page.getByTestId('ideate-btn').click();

  // 4. Screen 03 Sticker Board
  await page.getByTestId('tab-board').click();
  await expect(page.getByTestId('screen-board')).toBeVisible();
  // Verify QA defect codes are localized (never raw snake_case like "white_rim")
  await expect(page.getByTestId('screen-board')).not.toContainText('white_rim');

  // Optional screenshot capture if SF_E2E_SCREENSHOT env is provided
  if (process.env.SF_E2E_SCREENSHOT) {
    const closeToast = page.locator('[aria-label="Close notification"]').first();
    if (await closeToast.isVisible().catch(() => false)) {
      await closeToast.click();
    }
    await page.screenshot({ path: process.env.SF_E2E_SCREENSHOT, fullPage: false });
  }

  // Accept top keyframes if banner is visible (mockAdapter seeds slot_03 awaiting_pick)
  const acceptTopBtn = page.getByTestId('accept-top-keyframes-btn');
  if (await acceptTopBtn.isVisible().catch(() => false)) {
    await acceptTopBtn.click();
  }

  // 5. Screen 04 Fine-Tune WYSIWYG Canvas + Drag + Commit
  const firstFineTuneBtn = page.locator('[data-testid^="finetune-btn-"]').first();
  await expect(firstFineTuneBtn).toBeVisible();
  await firstFineTuneBtn.click();
  await expect(page.getByTestId('screen-fine-tune')).toBeVisible();

  const canvas = page.getByTestId('finetune-canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 16, box.y + box.height / 2 - 12);
    await page.mouse.up();
  }
  await page.getByTestId('nudge-x-plus').click();
  await page.getByTestId('bg-opt-wechat_dark').click();
  await page.getByTestId('bg-opt-checker').click();
  await page.getByTestId('caption-text-input').fill('TestCap');
  await page.getByTestId('finetune-save-btn').click();

  // Wait for fork confirmation and jump to Version PK
  const goPkBtn = page.getByTestId('finetune-go-pk-btn');
  await expect(goPkBtn).toBeVisible();
  await goPkBtn.click();

  // 6. Version PK Modal
  await expect(page.getByTestId('screen-version-pk')).toBeVisible();
  await page.getByTestId('pk-adopt-right-btn').click();

  // 7. Screen 05 Agent Feedback (zero airmail/email wording)
  await expect(page.getByTestId('screen-fine-tune')).toBeVisible();
  await page.getByTestId('finetune-email-btn').click();
  await expect(page.getByTestId('screen-agent-email')).toBeVisible();
  await expect(page.getByTestId('agent-task-summary')).toBeVisible();
  await expect(page.getByTestId('screen-agent-email')).not.toContainText('邮件');
  await expect(page.getByTestId('screen-agent-email')).not.toContainText('Email');
  await page.getByTestId('email-note-input').fill('Please refine edge matte cleanly');
  await page.getByTestId('send-agent-email-btn').click();

  // Verify fake backend dispatch wrapper captured the request (zero real emails)
  await expect
    .poll(() => existsSync(stack.emailLogPath) && readFileSync(stack.emailLogPath, 'utf8').trim().length > 0)
    .toBe(true);

  await page.getByTestId('email-back-btn').click();
  await page.getByTestId('finetune-back-btn').click();

  // 8. Screen 06 Export WeChat Release ZIP + Enlarged Guide Art Feedback Modal
  await page.getByTestId('tab-export').click();
  await expect(page.getByTestId('screen-export')).toBeVisible();
  await expect(page.getByTestId('readiness-checklist')).toBeVisible();

  // Tapping guide art opens enlarged modal (NOT immediate re-render) and submits feedback to Agent
  await page.getByTestId('art-tile-banner').click();
  await expect(page.getByTestId('art-preview-modal')).toBeVisible();
  await page.getByTestId('art-feedback-input').fill('Enlarge character and brighten background');
  await page.getByTestId('art-feedback-submit-btn').click();
  await expect(page.getByTestId('art-preview-modal')).toBeHidden();
  await expect
    .poll(() => readFileSync(stack.emailLogPath, 'utf8').includes('Storefront Guide Art Revision Brief'))
    .toBe(true);

  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('export-save-zip-btn').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.zip$/i);

  // 9. Settings Sheet, Unified OTA/APK Update Card, App Feedback Modal & 3-Locale Switching
  await page.getByTestId('tab-character').click();
  await page.getByTestId('header-settings-btn').click();
  await expect(page.getByTestId('settings-screen')).toBeVisible();
  await expect(page.getByTestId('settings-update-card')).toBeVisible();
  await expect(page.getByTestId('check-update-btn')).toBeVisible();

  // Verify App Feedback card opens modal, validates & saves email without leaking to localStorage
  await expect(page.getByTestId('settings-app-feedback-card')).toBeVisible();
  await page.getByTestId('open-app-feedback-btn').click();
  await expect(page.getByTestId('app-feedback-dialog')).toBeVisible();
  await page.getByTestId('app-feedback-email-input').fill('invalid-email');
  await page.getByTestId('save-app-feedback-email-btn').click();
  await expect(page.getByTestId('app-feedback-email-error')).toBeVisible();
  await page.getByTestId('app-feedback-email-input').fill('dev@example.com');
  await page.getByTestId('app-feedback-summary-input').fill('Slot decoupling feedback');
  await expect(page.getByTestId('app-feedback-subject-preview')).toContainText('sticker-foundry: [v');
  await page.getByTestId('save-app-feedback-email-btn').click();
  await page.locator('[data-testid="app-feedback-dialog"] button[aria-label]').first().click();
  await expect(page.getByTestId('app-feedback-dialog')).toBeHidden();
  await expect(page.getByTestId('app-feedback-status')).toContainText('dev@example.com');

  await page.getByTestId('settings-lang-en').click();
  await expect(page.getByTestId('settings-screen')).toContainText('Studio Settings');

  await page.getByTestId('settings-lang-ja').click();
  await expect(page.getByTestId('settings-screen')).toContainText('工房設定と接続');

  await page.getByTestId('settings-lang-zh-CN').click();
  await expect(page.getByTestId('settings-screen')).toContainText('工坊设置与连接');

  // 10. Security Assertions: 0 CSP violations, 0 console errors, 0 storage token leaks
  const cspViolations = await page.evaluate(
    () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
  );
  expect(cspViolations).toEqual([]);
  expect(consoleErrors).toEqual([]);

  const storageAudit = await page.evaluate(async () => {
    let idbDbs: string[] = [];
    if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
      const list = await indexedDB.databases();
      idbDbs = list.map((d) => d.name || '').filter(Boolean);
    }
    return {
      localLen: window.localStorage.length,
      sessionLen: window.sessionStorage.length,
      idbDbs,
    };
  });

  expect(storageAudit.localLen).toBe(0);
  expect(storageAudit.sessionLen).toBe(0);
  expect(storageAudit.idbDbs).toEqual([]);
});
