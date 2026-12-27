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

test('Full Neon flow: Pairing -> Character (AI Think/Modify/Regen) -> Ideas (Modal Edit & Custom Dedup Ideate) -> Board (Comments Inbox & Icon Fine-Tune) -> Fine-Tune -> PK -> Export -> Settings (No Route/Keyframe) -> 3 Locales -> 0 CSP/Storage leaks', async ({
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
  // Verify top-right agent button and old art-style section are removed
  await expect(page.getByTestId('header-mail-btn')).toHaveCount(0);
  await expect(page.getByTestId('custom-style-input')).toHaveCount(0);
  await expect(page.getByTestId('style-pill-flat_outline')).toHaveCount(0);
  // Verify non-generic copy and email wording are absent from Character UI
  await expect(page.getByTestId('screen-character')).not.toContainText('毛色');
  await expect(page.getByTestId('screen-character')).not.toContainText('邮件');
  await expect(page.getByTestId('screen-character')).not.toContainText('Email');

  // Verify section order: Reference photos -> Requirement input (+ 3 buttons) -> Master hero
  const orderOk = await page.evaluate(() => {
    const refs = document.querySelector('[data-testid="master-refs-section"]')?.getBoundingClientRect().top ?? 0;
    const req = document.querySelector('[data-testid="master-requirement-card"]')?.getBoundingClientRect().top ?? 0;
    const hero = document.querySelector('[data-testid="master-hero-card"]')?.getBoundingClientRect().top ?? 0;
    return refs < req && req < hero;
  });
  expect(orderOk).toBe(true);

  // AI Auto-Think button -> opens 3-option modal -> pick 1 -> fills requirement box
  // Ideation runs must NOT pollute the Character Generation Progress card
  await page.getByTestId('ai-auto-think-btn').click();
  await expect(page.getByTestId('ai-think-modal')).toBeVisible();
  await expect(page.locator('[data-testid^="ai-think-option-"]')).toHaveCount(3);
  await page.getByTestId('ai-think-option-0').click();
  await expect(page.getByTestId('ai-think-modal')).toBeHidden();
  await expect(page.getByTestId('master-requirement-input')).not.toHaveValue('');
  await expect(page.getByTestId('master-progress-card')).toHaveCount(0);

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

  // Modify Current (visible since hero exists) & Regenerate buttons both work
  await expect(page.getByTestId('modify-current-master-btn')).toBeVisible();
  await page.getByTestId('master-requirement-input').fill('Bright lively standing pose matching reference');
  await page.getByTestId('modify-current-master-btn').click();
  await expect(page.getByTestId('master-progress-card')).toBeVisible();

  await page.getByTestId('master-requirement-input').fill('Fresh energetic sticker pose');
  await page.getByTestId('regenerate-master-btn').click();

  // 3. Screen 02 Idea & Slot Generator (Spacious Modal Editor + Custom Count Deduped AI Ideation)
  await page.getByTestId('tab-ideas').click();
  await expect(page.getByTestId('screen-ideas')).toBeVisible();

  const slotsBeforeAdd = await page.locator('[data-testid^="idea-slot-"]').count();
  await page.getByTestId('add-slot-btn').click();
  // Adding slot opens spacious modal editor immediately
  await expect(page.getByTestId('slot-edit-modal')).toBeVisible();
  await page.getByTestId('slot-name-input').fill('HappyDance');
  await page.getByTestId('slot-caption-input').fill('');
  await page.getByTestId('slot-action-input').fill('Swinging happily side to side with rosy cheeks and sparkles');
  await page.getByTestId('slot-save-btn').click();
  await expect(page.getByTestId('slot-edit-modal')).toBeHidden();
  await expect(page.locator('[data-testid^="idea-slot-"]')).toHaveCount(slotsBeforeAdd + 1);
  await expect(page.locator('[data-testid^="slot-name-chip-"]').last()).toContainText('HappyDance');
  await expect(page.locator('[data-testid^="slot-textless-badge-"]').last()).toBeVisible();

  // Re-open spacious edit modal and set a distinct caption different from slot name
  await page.locator('[data-testid^="slot-edit-trigger-"]').last().click();
  await expect(page.getByTestId('slot-edit-modal')).toBeVisible();
  await page.getByTestId('slot-caption-input').fill('Yay!');
  await page.getByTestId('slot-save-btn').click();
  await expect(page.getByTestId('slot-edit-modal')).toBeHidden();
  await expect(page.locator('[data-testid^="slot-name-chip-"]').last()).toContainText('HappyDance');
  await expect(page.locator('[data-testid^="slot-caption-badge-"]').last()).toContainText('Yay!');

  // Delete confirmation modal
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

  // Custom numeric AI ideation count with - / + steppers -> auto-appends 3 unique slots at the end
  await expect(page.getByTestId('ideas-count-input')).toHaveValue('8');
  await page.getByTestId('ideas-count-dec-btn').click();
  await expect(page.getByTestId('ideas-count-input')).toHaveValue('7');
  await page.getByTestId('ideas-count-inc-btn').click();
  await expect(page.getByTestId('ideas-count-input')).toHaveValue('8');
  await page.getByTestId('ideas-count-input').fill('3');
  await page.getByTestId('ideate-btn').click();
  await expect(page.locator('[data-testid^="idea-slot-"]')).toHaveCount(slotsBeforeAdd + 3);

  // 4. Screen 03 Sticker Board (Clean Cards: no external Fine-Tune/Comment buttons; tap card -> large GIF + Comment)
  await page.getByTestId('tab-board').click();
  await expect(page.getByTestId('screen-board')).toBeVisible();
  // Verify QA defect codes are localized and keyframe banner is absent
  await expect(page.getByTestId('screen-board')).not.toContainText('white_rim');
  await expect(page.getByTestId('accept-top-banner')).toHaveCount(0);
  // External Fine-Tune and Comment buttons are removed from Board cards
  await expect(page.locator('[data-testid^="finetune-btn-"]')).toHaveCount(0);
  await expect(page.locator('[data-testid^="comment-btn-"]')).toHaveCount(0);

  // Tap first sticker card directly to open Screen 04 Large GIF + Fine-Tune + Comment
  await page.locator('[data-testid^="board-card-open-"]').first().click();

  // 5. Screen 04 Large GIF & Fine-Tune (Large live GIF + Comment button to left of Save)
  await expect(page.getByTestId('screen-fine-tune')).toBeVisible();
  await expect(page.getByTestId('finetune-gif-preview')).toBeVisible();
  await expect(page.getByTestId('finetune-email-btn')).toHaveCount(0);
  await expect(page.getByTestId('screen-fine-tune')).not.toContainText('v1 / v2');

  // Verify Comment button sits strictly to the left of Save button
  const commentLeftOfSave = await page.evaluate(() => {
    const c = document.querySelector('[data-testid="finetune-comment-btn"]')?.getBoundingClientRect();
    const s = document.querySelector('[data-testid="finetune-save-btn"]')?.getBoundingClientRect();
    return Boolean(c && s && c.right <= s.left + 2);
  });
  expect(commentLeftOfSave).toBe(true);

  // Add lightweight comment right inside Fine-Tune screen
  await page.getByTestId('finetune-comment-btn').click();
  await expect(page.getByTestId('slot-comment-modal')).toBeVisible();
  await expect(page.locator('[data-testid^="intent-chip-"]')).toHaveCount(0);
  await page.getByTestId('slot-comment-input').fill('Make eyes brighter and smooth right ear edge');
  await page.getByTestId('slot-comment-save-btn').click();
  await expect(page.getByTestId('slot-comment-modal')).toBeHidden();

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

  // 6. Version PK Modal (All Versions + Live GIFs + Delete non-adopted version)
  await expect(page.getByTestId('screen-version-pk')).toBeVisible();
  await expect(page.getByTestId('pk-gif-left')).toBeVisible();
  await expect(page.getByTestId('pk-gif-right')).toBeVisible();
  await expect(page.getByTestId('pk-all-versions')).toBeVisible();
  const initialVerCount = await page.locator('[data-testid^="pk-version-item-"]').count();
  expect(initialVerCount).toBeGreaterThanOrEqual(2);
  // Every non-adopted version has a delete button; adopted champion does not (so deleteCount === total - 1)
  await expect(page.locator('[data-testid^="pk-delete-ver-"]')).toHaveCount(initialVerCount - 1);

  // Adopt right -> returns to Fine-Tune, then re-open PK via header button and delete the old non-adopted version
  await page.getByTestId('pk-adopt-right-btn').click();
  await expect(page.getByTestId('screen-fine-tune')).toBeVisible();
  await page.getByTestId('finetune-open-pk-btn').click();
  await expect(page.getByTestId('screen-version-pk')).toBeVisible();
  await page.locator('[data-testid^="pk-delete-ver-"]').first().click();
  await expect(page.getByTestId('confirm-delete-ver-modal')).toBeVisible();
  await page.getByTestId('confirm-delete-ver-btn').click();
  await expect(page.getByTestId('confirm-delete-ver-modal')).toBeHidden();
  await expect(page.locator('[data-testid^="pk-version-item-"]')).toHaveCount(initialVerCount - 1);
  await page.getByTestId('pk-back-btn').click();
  await expect(page.getByTestId('screen-fine-tune')).toBeVisible();
  await page.getByTestId('finetune-back-btn').click();

  await expect(page.getByTestId('screen-board')).toBeVisible();
  await expect(page.getByTestId('board-comments-badge')).toBeVisible();
  await page.getByTestId('board-comments-btn').click();
  await expect(page.getByTestId('board-comments-modal')).toBeVisible();
  await expect(page.getByTestId('board-comments-modal')).toContainText('Make eyes brighter and smooth right ear edge');
  await page.getByTestId('send-all-comments-btn').click();
  await expect(page.getByTestId('board-comments-modal')).toBeHidden();

  // Verify fake backend dispatch wrapper captured the consolidated batch request
  await expect
    .poll(() => existsSync(stack.emailLogPath) && readFileSync(stack.emailLogPath, 'utf8').includes('Make eyes brighter'))
    .toBe(true);

  // 7. Screen 06 Export Album Manager + Auto-Pick Unassigned Create + 1-Click WeChat Art & Copy + Edit + ZIP
  await page.getByTestId('tab-export').click();
  await expect(page.getByTestId('screen-export')).toBeVisible();
  await expect(page.getByTestId('auto-split-albums-btn')).toHaveCount(0);
  await expect(page.getByTestId('readiness-checklist')).toBeVisible();

  // Create new album -> auto-selects unassigned slots (from earlier 3 ideated slots) -> creates & switches to it
  await page.getByTestId('create-album-btn').click();
  await expect(page.getByTestId('create-album-modal')).toBeVisible();
  await page.getByTestId('create-album-title-input').fill('Mochi Vol.2');
  await page.getByTestId('create-album-cap-16').click();
  await expect(page.getByTestId('create-album-autopick-summary')).toContainText('3/16');
  await page.getByTestId('confirm-create-album-btn').click();
  await expect(page.getByTestId('create-album-modal')).toBeHidden();

  // Manage album stickers modal -> opens, toggles a sticker, saves cleanly
  await page.getByTestId('manage-album-slots-btn').click();
  await expect(page.getByTestId('album-slots-modal')).toBeVisible();
  await page.locator('[data-testid^="album-slot-toggle-"]').first().click();
  await page.getByTestId('save-album-slots-btn').click();
  await expect(page.getByTestId('album-slots-modal')).toBeHidden();

  // One-click generate WeChat guide art + copy -> auto-fills & saves compliant copy + renders 6 art tiles
  await page.getByTestId('generate-wechat-pack-btn').click();
  await expect(page.getByTestId('copy-pack-name-input')).toHaveValue('团子日常');
  await page.getByTestId('copy-one-line-input').fill('软萌团子欢乐日常');
  await page.getByTestId('save-album-copy-btn').click();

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

  // 8. Settings Sheet (No rear agent route, no keyframe setting; keeps App Feedback + Unified OTA/APK Update)
  await page.getByTestId('tab-character').click();
  await page.getByTestId('header-settings-btn').click();
  await expect(page.getByTestId('settings-screen')).toBeVisible();
  await expect(page.getByTestId('settings-agent-email-input')).toHaveCount(0);
  await expect(page.getByTestId('settings-screen')).not.toContainText('关键帧');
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

  // 9. Security Assertions: 0 CSP violations, 0 console errors, 0 storage token leaks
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
