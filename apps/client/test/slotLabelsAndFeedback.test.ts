import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearWebPrefs } from '../src/native/preferences';
import {
  APP_VERSION,
  checkAndroidUpdate,
  compareSemver,
  isAllowedGithubReleaseUrl,
} from '../src/native/updater';
import {
  exportRecentWebLogs,
  getWebDiagStats,
  recordWebDiag,
  redactWebLog,
  resetWebDiagLogForTests,
} from '../src/native/webDiagLog';
import { ApiError, StudioApiClient } from '../src/net/api';
import {
  buildAppFeedbackBody,
  buildAppFeedbackEmail,
  buildAppFeedbackSubject,
  readAppFeedbackEmail,
  sanitizeAttachmentName,
  writeAppFeedbackEmail,
} from '../src/net/appFeedback';
import {
  computeMetaValidationOk,
  countReadyArtRoles,
  getAlbumSlotIds,
  normalizeCopywriteResult,
  pickUnassignedSlots,
} from '../src/net/albumHelpers';
import { resolveBatchCommentsPlan } from '../src/net/batchComments';
import {
  getAdoptedChampionId,
  isBatchCompleted,
  isBoardBatch,
  isPendingAdoptionThread,
  resolveBatchStageIndex,
  resolveBoardSlotStatus,
  resolveGifPreviewUrl,
  resolveSlotChallengerState,
  resolveSlotProgressPct,
} from '../src/net/batchProgress';
import {
  buildMasterStudioPayloadFromProfile,
  buildProjectPatchFromProfile,
  deriveCharacterProfile,
} from '../src/net/characterProfile';
import { normalizeRecipe } from '../src/net/patchOps';
import {
  getSlotCaption,
  getSlotName,
  hasDistinctCaption,
  isTextlessSlot,
} from '../src/net/slotLabels';
import { dedupSlotProposals, normalizeSlotKey } from '../src/net/slotProposals';

afterEach(() => {
  clearWebPrefs();
  resetWebDiagLogForTests();
  vi.restoreAllMocks();
});

describe('Decoupled slot name vs on-sticker caption', () => {
  it('prefers meaning_word as slot name while keeping caption empty for textless stickers', () => {
    const slot = { id: 's1', ord: 24, meaning_word: 'Happy Dance', caption: '' };
    expect(getSlotName(slot)).toBe('Happy Dance');
    expect(getSlotCaption(slot)).toBe('');
    expect(isTextlessSlot(slot)).toBe(true);
    expect(hasDistinctCaption(slot)).toBe(false);
  });

  it('recognizes distinct slot name and on-sticker caption text', () => {
    const slot = { id: 's2', ord: 3, meaning_word: 'Question', caption: '???' };
    expect(getSlotName(slot)).toBe('Question');
    expect(getSlotCaption(slot)).toBe('???');
    expect(isTextlessSlot(slot)).toBe(false);
    expect(hasDistinctCaption(slot)).toBe(true);
  });

  it('falls back cleanly to caption, canon_key, or ordinal when meaning_word is absent', () => {
    expect(getSlotName({ id: 's3', caption: 'Good Morning' })).toBe('Good Morning');
    expect(getSlotName({ id: 's4', caption: '', canon_key: 'v2_24' })).toBe('v2_24');
    expect(getSlotName({ id: 's5', caption: '', ordinal: 7 })).toBe('#07');
  });

  it('defaults caption_enabled to false in normalizeRecipe when fallbackCaption is empty', () => {
    const textless = normalizeRecipe({}, '');
    expect(textless.caption_enabled).toBe(false);
    expect(textless.caption_text).toBe('');

    const captioned = normalizeRecipe({}, 'Hello');
    expect(captioned.caption_enabled).toBe(true);
    expect(captioned.caption_text).toBe('Hello');

    const explicitOn = normalizeRecipe({ caption: { enabled: true, text: '' } }, '');
    expect(explicitOn.caption_enabled).toBe(true);
  });
});

describe('Android APK updater helpers', () => {
  it('compares SemVer strings accurately', () => {
    expect(compareSemver('0.1.4', '0.1.3')).toBe(1);
    expect(compareSemver('v0.1.4', '0.1.4')).toBe(0);
    expect(compareSemver('0.1.3', '0.1.4')).toBe(-1);
    expect(compareSemver('0.2.0', '0.1.99')).toBe(1);
    expect(compareSemver('1.0.0', '0.9.9')).toBe(1);
  });

  it('enforces strict HTTPS port-443 GitHub host allowlist', () => {
    expect(
      isAllowedGithubReleaseUrl(
        'https://github.com/codescv/sticker-foundry-app/releases/download/v0.1.4/sticker-foundry-0.1.4-release.apk',
      ),
    ).toBe(true);
    expect(
      isAllowedGithubReleaseUrl('https://objects.githubusercontent.com/assets/sticker-foundry.apk'),
    ).toBe(true);
    expect(isAllowedGithubReleaseUrl('http://github.com/codescv/sticker-foundry-app/a.apk')).toBe(false);
    expect(isAllowedGithubReleaseUrl('https://evil.example.com/a.apk')).toBe(false);
    expect(isAllowedGithubReleaseUrl('https://user:pass@github.com/a.apk')).toBe(false);
    expect(isAllowedGithubReleaseUrl('https://github.com:8443/a.apk')).toBe(false);
    expect(isAllowedGithubReleaseUrl('https://github.com/a.apk\r\nX-Test: 1')).toBe(false);
  });

  it('extracts allowlisted APK & SHA256SUMS assets from GitHub latest release API', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.1.5',
        html_url: 'https://github.com/codescv/sticker-foundry-app/releases/tag/v0.1.5',
        assets: [
          {
            name: 'evil.apk',
            browser_download_url: 'https://evil.example.com/evil.apk',
            size: 12345,
          },
          {
            name: 'sticker-foundry-0.1.5-release.apk',
            browser_download_url:
              'https://github.com/codescv/sticker-foundry-app/releases/download/v0.1.5/sticker-foundry-0.1.5-release.apk',
            size: 9876543,
          },
          {
            name: 'SHA256SUMS.txt',
            browser_download_url:
              'https://github.com/codescv/sticker-foundry-app/releases/download/v0.1.5/SHA256SUMS.txt',
            size: 100,
          },
        ],
      }),
    } as Response);

    const res = await checkAndroidUpdate('0.1.4');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.hasUpdate).toBe(true);
    expect(res.latestVersion).toBe('0.1.5');
    expect(res.apkName).toBe('sticker-foundry-0.1.5-release.apk');
    expect(res.apkSizeBytes).toBe(9876543);
    expect(res.apkUrl).toContain('github.com');
    expect(res.sha256SumsUrl).toContain('SHA256SUMS.txt');
    expect(APP_VERSION).toBe('0.1.18');
  });
});

describe('Export album manager & WeChat pack helpers', () => {
  it('auto-picks unassigned slots by capacity prioritizing slots with champions', () => {
    const slots = [
      { id: 's1', caption: 'A', champion_id: 'c1' },
      { id: 's2', caption: 'B', champion_id: 'c2' },
      { id: 's3', caption: 'C' },
      { id: 's4', caption: 'D', champion_id: 'c4' },
      { id: 's5', caption: 'E' },
    ];
    const albums = [
      { id: 'a1', project_id: 'p1', items: [{ position: 1, slot_id: 's1' }] },
    ];
    expect(getAlbumSlotIds(albums[0])).toEqual(['s1']);
    // Unassigned ready slots first (s2, s4), then draft slots (s3) up to count=3
    expect(pickUnassignedSlots(slots, albums, 3)).toEqual(['s2', 's4', 's3']);
    // Respects existingIds exclusion
    expect(pickUnassignedSlots(slots, albums, 2, ['s2'])).toEqual(['s4', 's3']);
  });

  it('normalizes copywrite alternatives and computes 6-role art & meta readiness', () => {
    const parsed = normalizeCopywriteResult({
      pack_name: ['团子日常', '团子日常', '软萌团子'],
      one_line_intro: '软萌团子日常',
      detail_intro: ['详情介绍文案'],
      reward_prompt: ['请吃小鱼干'],
    });
    expect(parsed.pack_name).toEqual(['团子日常', '软萌团子']);
    expect(parsed.one_line_intro).toEqual(['软萌团子日常']);
    expect(parsed.reward_prompt).toEqual(['请吃小鱼干']);

    expect(
      countReadyArtRoles([
        { role: 'banner', width: 750, height: 400, url: '/a.png' },
        { role: 'cover', width: 240, height: 240, url: '/b.png' },
        { role: 'icon', width: 50, height: 50, url: '/c.png' },
        { role: 'reward_guide', width: 750, height: 560, url: '/d.png' },
        { role: 'reward_thanks', width: 750, height: 750, url: '/e.png' },
        { role: 'avatar', width: 200, height: 200, url: '/f.png' },
      ]),
    ).toBe(6);

    expect(
      computeMetaValidationOk(
        { id: 'a1', project_id: 'p1', meta: { pack_name: '团子', one_line_intro: '简介' } },
        { album_id: 'a1', field_results: { pack_name: { errors: [{ code: 'EMPTY' }] } } },
      ),
    ).toBe(false);
    expect(
      computeMetaValidationOk(
        { id: 'a1', project_id: 'p1', meta: { pack_name: '团子', one_line_intro: '简介' } },
        { album_id: 'a1', field_results: { pack_name: { errors: [] }, one_line_intro: { errors: [] } } },
      ),
    ).toBe(true);
  });
});

describe('Board batch progress & GIF preview helpers', () => {
  it('filters out master/master_ideate/master_refine batches from Board', () => {
    expect(isBoardBatch({ kind: 'master_ideate' })).toBe(false);
    expect(isBoardBatch({ kind: 'master' })).toBe(false);
    expect(isBoardBatch({ kind: 'master_refine' })).toBe(false);
    expect(isBoardBatch({ kind: 'run' })).toBe(true);
    expect(isBoardBatch({ kind: 'quick_fix' })).toBe(true);
    expect(isBoardBatch({ kind: 'regen' })).toBe(true);
    expect(isBoardBatch({})).toBe(true);
  });

  it('recognizes real Studio terminal states (succeeded/partial) and zero-active job_counts', () => {
    expect(isBatchCompleted({ state: 'succeeded' })).toBe(true);
    expect(isBatchCompleted({ state: 'partial' })).toBe(true);
    expect(isBatchCompleted({ state: 'completed' })).toBe(true);
    expect(isBatchCompleted({ state: 'failed' })).toBe(true);
    expect(isBatchCompleted({ state: 'cancelled' })).toBe(true);
    expect(isBatchCompleted({ state: 'running', job_counts: { succeeded: 4 } })).toBe(true);
    expect(isBatchCompleted({ state: 'running', job_counts: { running: 1, succeeded: 3 } })).toBe(false);
    expect(isBatchCompleted({ state: 'running' })).toBe(false);
  });

  it('derives Board stage index accurately and maps legacy qa/assemble stages to index 3', () => {
    expect(resolveBatchStageIndex({ state: 'succeeded' }, [])).toBe(4);
    expect(resolveBatchStageIndex({ state: 'running' }, [])).toBe(0);
    expect(resolveBatchStageIndex({ state: 'running', stage: 'matte' }, [])).toBe(2);
    expect(resolveBatchStageIndex({ state: 'running', stage: 'qa' }, [])).toBe(3);
    expect(
      resolveBatchStageIndex({ state: 'running' }, [
        { status: 'running', stage: 'video' },
        { status: 'running', stage: 'matte' },
      ]),
    ).toBe(1);
    expect(
      resolveBatchStageIndex({ state: 'running' }, [{ status: 'running', stage: 'assemble' }]),
    ).toBe(3);
  });

  it('prefers hydrated 480px animated GIF and skips unhydrated /api/media paths', () => {
    expect(
      resolveGifPreviewUrl(
        {
          gif480_url: '/api/media/p1/abc?k=gif480',
          gif240_url: 'https://storage.googleapis.com/bucket/a240.gif',
          thumb_url: 'https://storage.googleapis.com/bucket/t.png',
        },
        null,
      ),
    ).toBe('https://storage.googleapis.com/bucket/a240.gif');
    expect(
      resolveGifPreviewUrl(
        { gif480_url: 'https://storage.googleapis.com/bucket/a480.gif', gif240_url: '/m/a240.gif', thumb_url: '/m/t.png' },
        null,
      ),
    ).toBe('https://storage.googleapis.com/bucket/a480.gif');
    expect(
      resolveGifPreviewUrl(
        { gif240_url: '/m/a240.gif', thumb_url: '/m/t.png' },
        { gif480_url: '/m/s480.gif' },
      ),
    ).toBe('/m/s480.gif');
    expect(resolveGifPreviewUrl({ gif240_url: '/m/a240.gif' }, null)).toBe('/m/a240.gif');
  });

  it('classifies ungenerated idea slots as draft, active jobs as gen, and ready assets as ready regardless of QA metadata', () => {
    expect(resolveBoardSlotStatus({ id: 's_idea', caption: '早安', status: 'idea', champion: null })).toBe('draft');
    expect(
      resolveBoardSlotStatus(
        { id: 's_idea', caption: '早安', status: 'idea', champion: null },
        new Set(['s_idea']),
      ),
    ).toBe('gen');
    expect(
      resolveBoardSlotStatus(
        {
          id: 's_ready',
          caption: '早安',
          status: 'review',
          champion: { id: 'c1', seq: 1, status: 'ready', gif240_url: '/m/a.gif', qa_verdict: 'pass' },
        },
        new Set(['s_ready']),
      ),
    ).toBe('ready');
    expect(
      resolveBoardSlotStatus({
        id: 's_qa_warn_ignored',
        caption: '早安',
        status: 'review',
        qa_status: 'warn',
        qa_issues: ['white_rim'],
        champion: { id: 'c1', seq: 1, status: 'ready', gif240_url: '/m/a.gif', qa_verdict: 'fail' },
      }),
    ).toBe('ready');
    expect(
      resolveBoardSlotStatus({
        id: 's_inprog',
        caption: '早安',
        status: 'in_progress',
        champion: null,
        latest_candidate: { id: 'c1', seq: 1, status: 'building' },
      }),
    ).toBe('gen');
    expect(
      resolveBoardSlotStatus({
        id: 's_active',
        caption: '早安',
        status: 'idea',
        active_job: { id: 'j1', kind: 'kf_start', state: 'queued', progress: 0 },
      }),
    ).toBe('gen');
    expect(
      resolveBoardSlotStatus({
        id: 's_failed',
        caption: '早安',
        status: 'in_progress',
        champion: null,
        latest_candidate: { id: 'c1', seq: 1, status: 'failed' },
      }),
    ).toBe('failed');
    expect(
      resolveBoardSlotStatus({
        id: 's_ready',
        caption: '早安',
        status: 'review',
        champion: { id: 'c1', seq: 1, status: 'ready', gif240_url: '/m/a.gif', qa_verdict: 'pass' },
      }),
    ).toBe('ready');

    expect(resolveSlotProgressPct({ active_job: { id: 'j1', kind: 'kf_start', state: 'running', progress: 0 } })).toBe(15);
    expect(resolveSlotProgressPct({ active_job: { id: 'j2', kind: 'video_i2v', state: 'running', progress: 0 } })).toBe(58);
    expect(resolveSlotProgressPct({ active_job: { id: 'j3', kind: 'matte', state: 'running', progress: 0.84 } })).toBe(84);
  });

  it('sends explicit mode="full" in startBatchRun payload', async () => {
    let capturedReq: unknown = null;
    const fakeWs = {
      rpc: async (req: unknown) => {
        capturedReq = req;
        return { status: 200, body: { ok: true, data: { batch_id: 'b_1' } } };
      },
    } as unknown as import('../src/net/wsClient').RelayWsClient;
    const api = new StudioApiClient(fakeWs);
    await api.startBatchRun('proj_1', ['s1', 's2']);
    expect(capturedReq).toMatchObject({
      method: 'POST',
      path: '/api/runs',
      body: { project_id: 'proj_1', slot_ids: ['s1', 's2'], mode: 'full' },
    });
  });
});

describe('AI slot ideation deduplication', () => {
  it('filters duplicates against existing meaning_word/caption and within the new batch', () => {
    expect(normalizeSlotKey('  早安！ ')).toBe('早安');
    const existing = [
      { meaning_word: '收到', caption: '收到！' },
      { meaning_word: '开心摇摆', caption: '' },
    ];
    const proposals = [
      { meaning_word: '收到', caption: '收到', motion: 'Salute' }, // duplicate meaning_word
      { meaning_word: '开心摇摆', caption: '摇摆', motion: 'Dance' }, // duplicate meaning_word
      { meaning_word: '摸鱼', caption: '摸鱼中', concept: { motion: 'Peeking', start_desc: 'Start', end_edit: 'End' } },
      { meaning_word: '摸鱼！', caption: '摸鱼中！', motion: 'Dup in batch' },
      { meaning_word: '抱抱', caption: '抱抱', motion: 'Hug' },
      { meaning_word: '贴贴', caption: '贴贴', motion: 'Cuddle' },
    ];
    const unique = dedupSlotProposals(proposals, existing, 2);
    expect(unique).toHaveLength(2);
    expect(unique[0].meaning_word).toBe('摸鱼');
    expect(unique[0].concept.start_desc).toBe('Start');
    expect(unique[0].concept.end_edit).toBe('End');
    expect(unique[1].meaning_word).toBe('抱抱');
  });
});

describe('Settings App Feedback email helpers & Web diagnostic ring buffer', () => {
  it('persists app feedback email via appPrefs with zero localStorage writes', async () => {
    window.localStorage.clear();
    expect(await readAppFeedbackEmail()).toBe('');
    await writeAppFeedbackEmail('  dev@example.com  ');
    expect(await readAppFeedbackEmail()).toBe('dev@example.com');
    expect(window.localStorage.length).toBe(0);
    await writeAppFeedbackEmail('');
    expect(await readAppFeedbackEmail()).toBe('');
  });

  it('formats sticker-foundry subject, body, and sanitizes attachment filenames', () => {
    expect(buildAppFeedbackSubject('  Canvas\nshift bug  ', 'v0.1.4')).toBe(
      'sticker-foundry: [v0.1.4] Canvas shift bug',
    );
    expect(sanitizeAttachmentName('../../dir/screen\u0007shot.png')).toBe('screen shot.png');

    const body = buildAppFeedbackBody({
      summary: 'Canvas shift bug',
      details: 'Steps to reproduce...',
      version: '0.1.4',
      platform: 'android',
      includeLogs: true,
      attachmentName: 'shot.png',
    });
    expect(body).toContain('Project: sticker-foundry');
    expect(body).toContain('App: Sticker Foundry v0.1.4');
    expect(body).toContain('Attachment: shot.png');
    expect(body).toContain('Diagnostic Logs: recent ~10 min attached');

    const composed = buildAppFeedbackEmail({
      email: 'dev@example.com',
      summary: 'Test',
      version: '0.1.4',
    });
    expect(composed.subject).toBe('sticker-foundry: [v0.1.4] Test');
    expect(composed.mailtoUrl.startsWith('mailto:dev%40example.com?')).toBe(true);
  });

  it('redacts secrets idempotently and exports recent diagnostic entries within window', () => {
    const raw = 'Authorization: Bearer secretToken123456 password="my-secret" token=abcdef123456';
    const once = redactWebLog(raw);
    expect(once).not.toContain('secretToken123456');
    expect(once).not.toContain('my-secret');
    expect(once).not.toContain('abcdef123456');
    expect(once).toContain('<redacted>');
    expect(redactWebLog(once)).toBe(once);

    const now = 1_700_000_000_000;
    recordWebDiag('WS', 'old event', now - 900_000);
    recordWebDiag('WS', 'recent Authorization: Bearer topsecretvalue999', now - 10_000);
    expect(getWebDiagStats().entries).toBe(2);

    const exported = exportRecentWebLogs(600_000, 48 * 1024, now);
    expect(exported).not.toContain('old event');
    expect(exported).toContain('[WS] recent Authorization: Bearer <redacted>');
  });

  it('records sanitized API_ERR diagnostic breadcrumbs when RPC calls fail', async () => {
    const fakeWs = {
      rpc: async () => ({
        status: 503,
        body: {
          ok: false,
          code: 'EMAIL_BRIDGE_UNAVAILABLE',
          error: { code: 'EMAIL_BRIDGE_UNAVAILABLE', message: 'Host email delivery failed' },
        },
      }),
    } as unknown as import('../src/net/wsClient').RelayWsClient;

    const api = new StudioApiClient(fakeWs);
    await expect(
      api.sendAgentEmail({
        project_id: 'proj_1',
        scope: 'batch_comments',
        slot_ids: ['slot_1'],
      }),
    ).rejects.toMatchObject({ status: 503, code: 'EMAIL_BRIDGE_UNAVAILABLE' } satisfies Partial<ApiError>);

    const exported = exportRecentWebLogs();
    expect(exported).toContain('[API_ERR] POST /api/bridge/agent-email -> 503 EMAIL_BRIDGE_UNAVAILABLE');
  });
});

describe('Character profile derivation and persistence helpers', () => {
  it('merges project fields, master_studio brief/art_style, and locked master fallback cleanly', () => {
    const derived = deriveCharacterProfile(
      {
        id: 'p1',
        name: 'test',
        character_name: 'test',
        character_bible: '',
        prompt_rules: '',
        settings: { ink_rim: { mix: 0 } },
      },
      {
        brief_rev: 2,
        ideation_rev: 3,
        refs: [],
        brief: {
          persona: '暖白3D毛绒小羊',
          anchors: '透亮粉耳与头顶小翘毛',
          traits: '软萌乖巧',
          avoid: '禁止黑描边',
        },
        ideation: {
          art_style: {
            name: '3D毛绒盲盒',
            description: '柔和棚拍暖光与细腻绒毛质感',
          },
        },
      },
      null,
    );
    expect(derived.characterName).toBe('');
    expect(derived.appearance).toBe('暖白3D毛绒小羊；透亮粉耳与头顶小翘毛');
    expect(derived.styleRules).toContain('3D毛绒盲盒');
    expect(derived.traits).toBe('软萌乖巧');
    expect(derived.avoid).toBe('禁止黑描边');
    expect(derived.edgeRim).toBe('soft_auto');
    expect(derived.hasSavedProfile).toBe(true);
  });

  it('builds consistent project patch and master_studio update payloads', () => {
    const draft = {
      characterName: '暖白小羊',
      appearance: '暖白色细软3D绒毛小羊，透亮粉耳',
      styleRules: '3D柔和绒毛盲盒，无黑色描边',
      traits: '软萌乖巧',
      avoid: '不要额外小鸟配角',
      edgeRim: 'soft_auto' as const,
    };
    const projPatch = buildProjectPatchFromProfile(draft, { autopilot: 'full' });
    expect(projPatch.character_name).toBe('暖白小羊');
    expect(projPatch.character_bible).toBe(draft.appearance);
    expect(projPatch.prompt_rules).toBe(draft.styleRules);
    expect((projPatch.settings as { ink_rim?: { mix?: number } }).ink_rim?.mix).toBe(0);

    const studioPayload = buildMasterStudioPayloadFromProfile(draft, {
      brief_rev: 4,
      ideation_rev: 5,
      refs: [],
      brief: { usage: '微信日常', extra: '保留' },
      ideation: { art_style: { line: '旧2D黑线', palette_hex: ['#FFF8EE'] }, concepts: [] },
    });
    expect(studioPayload.brief_rev).toBe(4);
    expect(studioPayload.ideation_rev).toBe(5);
    expect((studioPayload.brief as Record<string, unknown>).persona).toBe(draft.appearance);
    expect((studioPayload.brief as Record<string, unknown>).avoid).toBe(draft.avoid);
    expect((studioPayload.brief as Record<string, unknown>).usage).toBe('微信日常');
    const artStyle = ((studioPayload.ideation as Record<string, unknown>).art_style as Record<string, unknown>);
    expect(artStyle.description).toBe(draft.styleRules);
    expect(artStyle.line).toBe('');
    expect(artStyle.palette_hex).toEqual(['#FFF8EE']);
  });
});

describe('Adopted vs pending-adoption challenger resolution', () => {
  it('hides pending-adoption CTA when single delivered candidate is already adopted as champion', () => {
    const slot = {
      id: 'slot_sheep_01',
      caption: '',
      meaning_word: '跳舞',
      champion_id: 'cand_v2',
      candidate_count: 1,
      champion: { id: 'cand_v2', seq: 2, status: 'ready' },
      latest_candidate: { id: 'cand_v2', seq: 2, status: 'ready' },
    };
    const thread = {
      id: 'thr_1',
      project_id: 'p1',
      scope: 'slot' as const,
      slot_id: 'slot_sheep_01',
      base_candidate_id: null,
      base_seq: 0,
      subject: 'Batch Generate',
      sent_at: 1000,
      status: 'replied' as const,
      new_candidate_id: 'cand_v2',
      new_seq: 2,
    };

    expect(getAdoptedChampionId(slot)).toBe('cand_v2');
    expect(isPendingAdoptionThread(thread, slot)).toBe(false);
    const state = resolveSlotChallengerState(slot, [thread]);
    expect(state.pendingThread).toBeNull();
    expect(state.showPkAction).toBe(false);
  });

  it('switches multi-version slot from pending-adoption to neutral PK after adopting challenger', () => {
    const thread = {
      id: 'thr_2',
      project_id: 'p1',
      scope: 'slot' as const,
      slot_id: 'slot_01',
      base_candidate_id: 'cand_v1',
      base_seq: 1,
      subject: 'Agent Revision',
      sent_at: 1000,
      status: 'replied' as const,
      new_candidate_id: 'cand_v2',
      new_seq: 2,
    };

    // Before adoption: v1 is champion, v2 is pending adoption
    const beforeSlot = {
      id: 'slot_01',
      caption: '收到',
      champion_id: 'cand_v1',
      candidate_count: 2,
      champion: { id: 'cand_v1', seq: 1, status: 'ready' },
      latest_candidate: { id: 'cand_v2', seq: 2, status: 'ready' },
    };
    expect(isPendingAdoptionThread(thread, beforeSlot)).toBe(true);
    const beforeState = resolveSlotChallengerState(beforeSlot, [thread]);
    expect(beforeState.showPkAction).toBe(true);
    expect(beforeState.pendingThread?.new_seq).toBe(2);

    // After adopting v2: v2 is champion, v1 still exists -> neutral PK · 2 versions (no pendingThread)
    const afterAdoptSlot = {
      ...beforeSlot,
      champion_id: 'cand_v2',
      champion: { id: 'cand_v2', seq: 2, status: 'ready' },
    };
    expect(isPendingAdoptionThread(thread, afterAdoptSlot)).toBe(false);
    const afterAdoptState = resolveSlotChallengerState(afterAdoptSlot, [thread]);
    expect(afterAdoptState.showPkAction).toBe(true);
    expect(afterAdoptState.pendingThread).toBeNull();
    expect(afterAdoptState.versionCount).toBe(2);

    // Superseded by adopting newer v3 -> v2 thread stays resolved
    const supersededSlot = {
      ...beforeSlot,
      champion_id: 'cand_v3',
      candidate_count: 3,
      champion: { id: 'cand_v3', seq: 3, status: 'ready' },
      latest_candidate: { id: 'cand_v3', seq: 3, status: 'ready' },
    };
    expect(isPendingAdoptionThread(thread, supersededSlot)).toBe(false);

    // Bridge-resolved (e.g. user kept v1 in PK) -> neutral PK · 2 versions
    expect(isPendingAdoptionThread({ ...thread, resolution: 'resolved' }, beforeSlot)).toBe(false);

    // Challenger deleted (only champion v1 remains) -> hides PK CTA completely
    const deletedSlot = {
      id: 'slot_01',
      caption: '收到',
      champion_id: 'cand_v1',
      candidate_count: 1,
      champion: { id: 'cand_v1', seq: 1, status: 'ready' },
      latest_candidate: { id: 'cand_v1', seq: 1, status: 'ready' },
    };
    expect(isPendingAdoptionThread(thread, deletedSlot)).toBe(false);
    expect(resolveSlotChallengerState(deletedSlot, [thread]).showPkAction).toBe(false);
  });

  it('keeps single unadopted candidate actionable when champion_id is still null', () => {
    const slot = {
      id: 'slot_unadopted',
      caption: '早安',
      champion_id: null,
      candidate_count: 1,
      champion: null,
      latest_candidate: { id: 'cand_v1', seq: 1, status: 'ready' },
    };
    const thread = {
      id: 'thr_3',
      project_id: 'p1',
      scope: 'slot' as const,
      slot_id: 'slot_unadopted',
      base_candidate_id: null,
      base_seq: 0,
      subject: 'First Gen',
      sent_at: 1000,
      status: 'replied' as const,
      new_candidate_id: 'cand_v1',
      new_seq: 1,
    };
    expect(getAdoptedChampionId(slot)).toBeNull();
    expect(isPendingAdoptionThread(thread, slot)).toBe(true);
    const state = resolveSlotChallengerState(slot, [thread]);
    expect(state.showPkAction).toBe(true);
    expect(state.pendingThread?.new_seq).toBe(1);
  });
});

describe('Board batch comments global note & Modify All planning', () => {
  const sampleSlots = [
    { id: 'slot_01', ordinal: 1 },
    { id: 'slot_02', ordinal: 2 },
    { id: 'slot_03', ordinal: 3 },
    { id: 'slot_04', ordinal: 4 },
  ];
  const sampleComments = [
    { id: 'c1', slot_id: 'slot_02' },
    { id: 'c2', slot_id: 'slot_02' },
  ];

  it('targets only commented slots when applyAll is false, with or without a global comment', () => {
    const withoutGlobal = resolveBatchCommentsPlan({
      slots: sampleSlots,
      comments: sampleComments,
      globalComment: '',
      applyAll: false,
    });
    expect(withoutGlobal.canSubmit).toBe(true);
    expect(withoutGlobal.disabledReason).toBeNull();
    expect(withoutGlobal.targetSlotIds).toEqual(['slot_02']);
    expect(withoutGlobal.commentIds).toEqual(['c1', 'c2']);
    expect(withoutGlobal.hasGlobalComment).toBe(false);

    const withGlobal = resolveBatchCommentsPlan({
      slots: sampleSlots,
      comments: sampleComments,
      globalComment: '  Slightly brighter shading  ',
      applyAll: false,
    });
    expect(withGlobal.canSubmit).toBe(true);
    expect(withGlobal.targetSlotIds).toEqual(['slot_02']);
    expect(withGlobal.trimmedGlobalComment).toBe('Slightly brighter shading');
    expect(withGlobal.hasGlobalComment).toBe(true);
    expect(withGlobal.uncommentedTargetCount).toBe(0);
  });

  it('prompts to enable applyAll when global comment is typed with zero individual comments', () => {
    const plan = resolveBatchCommentsPlan({
      slots: sampleSlots,
      comments: [],
      globalComment: 'Enlarge character slightly',
      applyAll: false,
    });
    expect(plan.canSubmit).toBe(false);
    expect(plan.disabledReason).toBe('need_apply_all_for_global');
    expect(plan.targetSlotIds).toEqual([]);
  });

  it('requires a global comment when applyAll includes uncommented slots, and enables once filled', () => {
    const missingGlobal = resolveBatchCommentsPlan({
      slots: sampleSlots,
      comments: sampleComments,
      globalComment: '   ',
      applyAll: true,
    });
    expect(missingGlobal.canSubmit).toBe(false);
    expect(missingGlobal.disabledReason).toBe('need_global_for_all');
    expect(missingGlobal.targetSlotIds).toEqual(['slot_01', 'slot_02', 'slot_03', 'slot_04']);
    expect(missingGlobal.uncommentedTargetCount).toBe(3);

    const readyAllWithComments = resolveBatchCommentsPlan({
      slots: sampleSlots,
      comments: sampleComments,
      globalComment: 'Unify outline thickness',
      applyAll: true,
    });
    expect(readyAllWithComments.canSubmit).toBe(true);
    expect(readyAllWithComments.targetSlotIds).toEqual(['slot_01', 'slot_02', 'slot_03', 'slot_04']);
    expect(readyAllWithComments.commentIds).toEqual(['c1', 'c2']);

    const readyAllZeroComments = resolveBatchCommentsPlan({
      slots: sampleSlots,
      comments: [],
      globalComment: 'Add softer warm rim light',
      applyAll: true,
    });
    expect(readyAllZeroComments.canSubmit).toBe(true);
    expect(readyAllZeroComments.targetSlotIds).toEqual(['slot_01', 'slot_02', 'slot_03', 'slot_04']);
    expect(readyAllZeroComments.commentIds).toEqual([]);
    expect(readyAllZeroComments.uncommentedTargetCount).toBe(4);
  });

  it('allows applyAll without global comment when every slot already has a comment, and handles empty projects', () => {
    const allCommented = resolveBatchCommentsPlan({
      slots: sampleSlots.slice(0, 2),
      comments: [
        { id: 'c1', slot_id: 'slot_01' },
        { id: 'c2', slot_id: 'slot_02' },
      ],
      globalComment: '',
      applyAll: true,
    });
    expect(allCommented.canSubmit).toBe(true);
    expect(allCommented.uncommentedTargetCount).toBe(0);

    const noSlots = resolveBatchCommentsPlan({
      slots: [],
      comments: [],
      globalComment: 'Anything',
      applyAll: true,
    });
    expect(noSlots.canSubmit).toBe(false);
    expect(noSlots.disabledReason).toBe('no_slots');
  });
});
