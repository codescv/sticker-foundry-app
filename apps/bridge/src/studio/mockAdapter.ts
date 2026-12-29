import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { newId, ulid, type AgentThreadResolution, type MobilePatchOp } from '@sticker-foundry/protocol';
import { getMockFixtures, type MockAssetFixture } from './mockFixtures';
import type {
  IngestedAssetDto,
  StudioActiveJob,
  StudioAdapter,
  StudioArtReplyMatch,
  StudioAssetBytes,
  StudioCandidateReplyMatch,
  StudioDispatchRequest,
  StudioDispatchResponse,
  StudioEventRow,
  StudioExportZip,
  StudioRefReplyMatch,
} from './types';

function canonicalArtRole(role: string): 'banner' | 'cover' | 'icon' | 'reward_guide' | 'reward_thanks' | 'avatar' {
  if (role === 'tip') return 'reward_guide';
  if (role === 'thanks') return 'reward_thanks';
  if (role === 'banner_jpg') return 'banner';
  if (role === 'banner' || role === 'cover' || role === 'icon' || role === 'reward_guide' || role === 'reward_thanks' || role === 'avatar') {
    return role;
  }
  return 'cover';
}

interface MockRecipe {
  route: 'i2v' | 'puppet';
  character?: {
    master_sha?: string;
    epoch?: number;
  };
  keyframes?: {
    start_desc?: string;
    end_edit?: string;
  };
  video?: {
    motion?: string;
  };
  frames?: {
    mode?: string;
    fwd_idxs?: number[];
    hold_idxs?: number[];
    custom_seq?: number[] | null;
    out_fps?: number;
    start_at_end?: boolean;
  };
  layout: {
    extra_scale: number;
    offset_480: [number, number];
  };
  caption: {
    enabled: boolean;
    text: string;
    y_480: number;
    size_scale: number;
    anim: 'pop_stagger' | 'static' | 'bounce';
  };
}

interface MockCandidate {
  id: string;
  project_id: string;
  slot_id: string;
  seq: number;
  label: string;
  master_epoch?: number;
  status: 'ready' | 'building' | 'awaiting_pick' | 'failed' | 'rejected';
  qa_verdict: 'pass' | 'warn' | 'fail';
  effective_qa_verdict: 'pass' | 'warn' | 'fail';
  qa_waived: boolean;
  qa: { verdict: 'pass' | 'warn' | 'fail'; issues: Array<{ code: string; severity: string; message: string }> };
  elo: number;
  pk_wins: number;
  pk_losses: number;
  batch_id: string | null;
  recipe: MockRecipe;
  kfStartSha?: string;
  kfEndSha?: string;
  thumbSha: string;
  gif240Sha: string;
  gif480Sha: string;
  nocapSha: string;
  atlas480Sha: string;
  gate: {
    role: string;
    options: Array<{ asset_id: string; sha256: string; score: number; gate_ok: boolean }>;
  } | null;
  created_at: number;
  updated_at: number;
}

interface MockSlot {
  id: string;
  project_id: string;
  ordinal: number;
  canon_key: string;
  caption: string;
  meaning_word: string;
  status: 'draft' | 'queued' | 'running' | 'awaiting_pick' | 'ready';
  champion_id: string | null;
  rev: number;
  concept: { motion: string; mood: string };
  created_at: number;
  updated_at: number;
}

interface MockRef {
  id: string;
  project_id: string;
  asset_id: string;
  sha256: string;
  role: 'master' | 'master_alt' | 'style_ref' | 'sidekick' | 'avatar';
  locked: number;
  epoch: number;
  label: string;
  note: string;
  sort_order: number;
  parent_ref_id: string | null;
  width: number;
  height: number;
  mime: string;
  bytes: number;
  use?: boolean;
  aspects?: string[];
  created_at: number;
}

interface MockComment {
  id: string;
  project_id: string;
  slot_id: string;
  candidate_id: string | null;
  author: string;
  chips: string[];
  text: string;
  status: 'open' | 'planned' | 'applied' | 'resolved' | 'wontfix';
  created_at: number;
  updated_at: number;
}

interface MockBatch {
  id: string;
  project_id: string;
  state: 'running' | 'done' | 'cancelled';
  mode: string;
  max_paid_calls: number;
  spent_paid_calls: number;
  created_at: number;
  updated_at: number;
}

interface MockJob {
  id: string;
  project_id: string;
  batch_id: string | null;
  slot_id: string | null;
  candidate_id: string | null;
  kind: string;
  lane: string;
  state: 'waiting' | 'queued' | 'running' | 'gated' | 'succeeded' | 'failed' | 'cancelled';
  progress: number;
  result?: unknown;
  created_at: number;
  updated_at: number;
}

interface MockAlbum {
  id: string;
  project_id: string;
  title: string;
  subtitle: string;
  description: string;
  capacity: 16 | 24;
  rev: number;
  meta: Record<string, unknown>;
  slot_ids: string[];
  art: Array<{
    role: 'banner' | 'cover' | 'icon' | 'reward_guide' | 'reward_thanks' | 'avatar';
    sha256: string;
    width: number;
    height: number;
    bytes: number;
    mime: string;
  }>;
  created_at: number;
  updated_at: number;
}

interface MockDesignerProfile {
  project_id: string;
  name: string;
  bio: string;
  avatar_id: string | null;
  rev: number;
}

interface MockExport {
  id: string;
  project_id: string;
  kind: string;
  state: 'ready' | 'running' | 'failed';
  album_ids: string[];
  filename: string;
  zipBytes: Buffer;
  sha256: string;
  progress: number;
  created_at: number;
}

interface MockPkMatch {
  id: string;
  project_id: string;
  slot_id: string;
  contenders: string[];
  winner_id: string | null;
  prev_champ_id: string | null;
  prev_elos: Record<string, number>;
  verdict: 'win' | 'tie' | 'all_bad';
  undone: boolean;
  created_at: number;
}

interface MockMasterConcept {
  id: string;
  title: string;
  description: string;
  why: string;
  enabled: boolean;
  source: 'ai' | 'user' | 'fallback';
  edited: boolean;
}

interface MockMasterIdeation {
  art_style: {
    name: string;
    description: string;
    line: string;
    palette: string;
    palette_hex: string[];
    shading: string;
    proportions: string;
  };
  concepts: MockMasterConcept[];
  ref_reading: Array<{ image: number; takeaway: string }>;
  style_edited: boolean;
  source_run_id: string | null;
  generated_at: number | null;
}

interface MockMasterRun {
  id: string;
  project_id: string;
  kind: 'ideate' | 'generate' | 'refine' | 'upload';
  batch_id: string;
  target_ref_id: string | null;
  created_at: number;
  dismissed: number;
  request: Record<string, unknown>;
  plan: Record<string, unknown>;
  jobs: Array<{
    id: string;
    kind: string;
    state: string;
    progress: number;
    error_message: string | null;
    studio: { op: string; label: string };
  }>;
}

interface MockProject {
  id: string;
  slug: string;
  name: string;
  character_name: string;
  character_bible: string;
  prompt_rules: string;
  status: 'active' | 'archived';
  rev: number;
  settings: {
    autopilot: 'manual' | 'gate_keyframes' | 'full';
    key_default: string;
    ink_rim?: {
      color?: string;
      mix?: number;
      protect_vivid?: boolean;
    };
  };
  masterBrief: {
    prompt: string;
    style: string;
    palette: string;
    key_color: string;
    persona?: string;
    traits?: string;
    usage?: string;
    anchors?: string;
    avoid?: string;
    extra?: string;
    concept_count?: number;
  };
  masterIdeation: MockMasterIdeation;
  brief_rev: number;
  ideation_rev: number;
  created_at: number;
  updated_at: number;
}

function applyMobilePatchOps(base: MockRecipe, ops: MobilePatchOp[]): MockRecipe {
  const next: MockRecipe = structuredClone(base);
  for (const op of ops) {
    switch (op.path) {
      case '/layout/extra_scale':
        next.layout.extra_scale = Number(op.value);
        break;
      case '/layout/offset_480':
        next.layout.offset_480 = [Number((op.value as number[])[0]), Number((op.value as number[])[1])];
        break;
      case '/caption/enabled':
        next.caption.enabled = Boolean(op.value);
        break;
      case '/caption/text':
        next.caption.text = String(op.value);
        break;
      case '/caption/y_480':
        next.caption.y_480 = Number(op.value);
        break;
      case '/caption/size_scale':
        next.caption.size_scale = Number(op.value);
        break;
      case '/caption/anim':
        next.caption.anim = op.value as MockRecipe['caption']['anim'];
        break;
    }
  }
  return next;
}

export interface MockStudioAdapter extends StudioAdapter {
  /** Seeded primary project ID for deterministic tests & E2E. */
  readonly defaultProjectId: string;
  /** Simulate an out-of-band Agent reply creating candidate `v{seq+1}` on a slot (or refined `master_alt`). */
  simulateAgentReply(opts: {
    projectId?: string;
    scope?: 'slot' | 'master' | 'art';
    slotId?: string;
    targetRefId?: string;
    albumId?: string;
    artRole?: string;
    label?: string;
  }): { candidate_id?: string; seq?: number; ref_id?: string; art_role?: string };
}

/**
 * Full in-memory StudioAdapter implementing the complete 6-screen Sticker Foundry flow
 * with 100% programmatically generated PNG/ZIP bytes (zero host dumps or DB files).
 */
export function createMockStudioAdapter(): MockStudioAdapter {
  const fx = getMockFixtures();
  const now = Date.now();
  const projectId = 'proj_mochi_01';

  const assetsByKey = new Map<string, MockAssetFixture>();
  const registerAsset = (pid: string, f: MockAssetFixture) => {
    assetsByKey.set(`${pid}:${f.sha256}`, f);
  };
  const mediaUrl = (pid: string, sha: string, kind: string) => `/api/media/${pid}/${sha}?k=${kind}&e=2000000000&s=mock`;

  for (const a of [
    fx.masterPrimary,
    fx.masterAltA,
    fx.masterAltB,
    fx.styleRef,
    fx.stickerPass,
    fx.stickerWarn,
    fx.stickerV2,
    fx.stickerMorning,
    fx.keyframeOptionA,
    fx.keyframeOptionB,
    fx.atlas480,
    fx.nocap480,
    ...Object.values(fx.staticArt),
  ]) {
    registerAsset(projectId, a);
  }

  let eventSeq = 1;
  const events: StudioEventRow[] = [];
  const pushEvent = (type: string, project_id: string | null, ref_id: string | null, payload: unknown): number => {
    const seq = ++eventSeq;
    events.push({ seq, ts: Date.now(), project_id, type, ref_id, payload });
    if (events.length > 5000) events.shift();
    return seq;
  };

  let userSettings = {
    locale: 'zh-CN',
    autopilot: 'gate_keyframes',
    default_backdrop: 'checker',
    lanes: { cpu: 2, video: 2, image: 3, llm: 2 },
  };

  const defaultIdeation = (): MockMasterIdeation => ({
    art_style: {
      name: 'Flat Outlined Cel',
      description: 'Clean expressive sticker outlines with soft cel shading',
      line: 'Uniform dark espresso contour',
      palette: 'Warm cream and soft accent colors',
      palette_hex: [],
      shading: 'Soft 2-tone cel',
      proportions: '2-head chibi sticker silhouette',
    },
    concepts: [
      {
        id: 'c_seed_1',
        title: 'Clean Flat Sticker',
        description: 'Crisp thick outlines, vivid flat fills, clear 240px readability',
        why: 'Reads sharply at small chat sizes',
        enabled: true,
        source: 'ai',
        edited: false,
      },
      {
        id: 'c_seed_2',
        title: 'Soft Picture Book',
        description: 'Gentle watercolor wash with warm textured contours',
        why: 'Cozy hand-drawn warmth',
        enabled: true,
        source: 'ai',
        edited: false,
      },
      {
        id: 'c_seed_3',
        title: 'Glossy Vinyl Toy',
        description: 'Plump soft-3D vinyl figure look with subtle rim highlights',
        why: 'Tactile collectible finish',
        enabled: true,
        source: 'ai',
        edited: false,
      },
    ],
    ref_reading: [],
    style_edited: false,
    source_run_id: null,
    generated_at: now - 3600_000,
  });

  const masterRuns: MockMasterRun[] = [];
  const projects = new Map<string, MockProject>();
  projects.set(projectId, {
    id: projectId,
    slug: 'mochi-cat',
    name: 'Mochi Cat',
    character_name: 'Mochi',
    character_bible: 'Chubby cream mochi cat with soft round cheeks and tiny stubby paws',
    prompt_rules: 'Warm flat colors with crisp espresso outlines',
    status: 'active',
    rev: 1,
    settings: {
      autopilot: 'gate_keyframes',
      key_default: 'green',
      ink_rim: { color: '#381D15', mix: 0.75, protect_vivid: true },
    },
    masterBrief: {
      prompt: 'Chubby cream mochi cat with rosy cheeks and thick espresso ink outlines',
      style: 'flat_outline',
      palette: 'warm_washi_persimmon',
      key_color: 'green',
      persona: 'Chubby cream mochi cat with soft round cheeks and tiny stubby paws',
      traits: 'Cheerful, cozy, expressive daily reactions',
      anchors: 'Soft cream round ears and rosy cheeks',
      avoid: 'No clutter or extra characters',
      extra: '',
      concept_count: 3,
    },
    masterIdeation: defaultIdeation(),
    brief_rev: 1,
    ideation_rev: 1,
    created_at: now - 3600_000,
    updated_at: now - 60_000,
  });

  const refs = new Map<string, MockRef>();
  const seedRef = (r: MockRef) => refs.set(r.id, r);
  seedRef({
    id: 'ref_style_01',
    project_id: projectId,
    asset_id: 'ast_style_01',
    sha256: fx.styleRef.sha256,
    role: 'style_ref',
    locked: 0,
    epoch: 1,
    label: 'Reference Sketch',
    note: 'Soft round cheeks',
    sort_order: 1,
    parent_ref_id: null,
    width: fx.styleRef.width,
    height: fx.styleRef.height,
    mime: fx.styleRef.mime,
    bytes: fx.styleRef.bytes.length,
    created_at: now - 3500_000,
  });
  seedRef({
    id: 'ref_master_01',
    project_id: projectId,
    asset_id: 'ast_master_01',
    sha256: fx.masterPrimary.sha256,
    role: 'master',
    locked: 1,
    epoch: 2,
    label: 'Master A (Locked)',
    note: 'Primary locked character sheet',
    sort_order: 1,
    parent_ref_id: null,
    width: fx.masterPrimary.width,
    height: fx.masterPrimary.height,
    mime: fx.masterPrimary.mime,
    bytes: fx.masterPrimary.bytes.length,
    created_at: now - 3000_000,
  });
  seedRef({
    id: 'ref_master_02',
    project_id: projectId,
    asset_id: 'ast_master_02',
    sha256: fx.masterAltA.sha256,
    role: 'master_alt',
    locked: 0,
    epoch: 1,
    label: 'Master B (Honey)',
    note: 'Warm tilted ears',
    sort_order: 2,
    parent_ref_id: 'ref_master_01',
    width: fx.masterAltA.width,
    height: fx.masterAltA.height,
    mime: fx.masterAltA.mime,
    bytes: fx.masterAltA.bytes.length,
    created_at: now - 2800_000,
  });
  seedRef({
    id: 'ref_master_03',
    project_id: projectId,
    asset_id: 'ast_master_03',
    sha256: fx.masterAltB.sha256,
    role: 'master_alt',
    locked: 0,
    epoch: 1,
    label: 'Master C (Mint)',
    note: 'Playful bounce pose',
    sort_order: 3,
    parent_ref_id: 'ref_master_01',
    width: fx.masterAltB.width,
    height: fx.masterAltB.height,
    mime: fx.masterAltB.mime,
    bytes: fx.masterAltB.bytes.length,
    created_at: now - 2600_000,
  });

  const slots = new Map<string, MockSlot>();
  const candidates = new Map<string, MockCandidate>();
  const comments = new Map<string, MockComment>();
  const batches = new Map<string, MockBatch>();
  const jobs = new Map<string, MockJob>();
  const albums = new Map<string, MockAlbum>();
  const designerProfiles = new Map<string, MockDesignerProfile>();
  designerProfiles.set(projectId, {
    project_id: projectId,
    name: 'Mochi Studio',
    bio: 'Warm paper-craft animated stickers for daily chats',
    avatar_id: null,
    rev: 1,
  });
  const exportsMap = new Map<string, MockExport>();
  const pkMatches = new Map<string, MockPkMatch>();

  const defaultRecipe = (caption: string): MockRecipe => ({
    route: 'i2v',
    layout: { extra_scale: 1.0, offset_480: [0, 0] },
    caption: { enabled: true, text: caption, y_480: 410, size_scale: 1.0, anim: 'pop_stagger' },
  });

  // Seed Batch 1 (with 1 gated keyframe slot for Screen 03 accept-top CTA!)
  batches.set('batch_01', {
    id: 'batch_01',
    project_id: projectId,
    state: 'running',
    mode: 'full',
    max_paid_calls: 8,
    spent_paid_calls: 4,
    created_at: now - 1200_000,
    updated_at: now - 60_000,
  });

  // Seed 4 slots
  slots.set('slot_01', {
    id: 'slot_01',
    project_id: projectId,
    ordinal: 1,
    canon_key: '01_roger',
    caption: '收到',
    meaning_word: 'Roger',
    status: 'ready',
    champion_id: 'cand_01_v1',
    rev: 1,
    concept: { motion: 'Cheerful salute bounce', mood: 'happy' },
    created_at: now - 2000_000,
    updated_at: now - 100_000,
  });
  slots.set('slot_02', {
    id: 'slot_02',
    project_id: projectId,
    ordinal: 2,
    canon_key: '02_cheer',
    caption: '加油',
    meaning_word: 'Cheer',
    status: 'ready',
    champion_id: 'cand_02_v1',
    rev: 1,
    concept: { motion: 'Pumping both paws excitedly', mood: 'energetic' },
    created_at: now - 1900_000,
    updated_at: now - 90_000,
  });
  slots.set('slot_03', {
    id: 'slot_03',
    project_id: projectId,
    ordinal: 3,
    canon_key: '03_happy',
    caption: '开心',
    meaning_word: 'Happy',
    status: 'awaiting_pick',
    champion_id: null,
    rev: 1,
    concept: { motion: 'Joyful hop with sparkling eyes', mood: 'joy' },
    created_at: now - 1800_000,
    updated_at: now - 80_000,
  });
  slots.set('slot_04', {
    id: 'slot_04',
    project_id: projectId,
    ordinal: 4,
    canon_key: '04_morning',
    caption: '早安',
    meaning_word: 'Good morning',
    status: 'ready',
    champion_id: 'cand_04_v1',
    rev: 1,
    concept: { motion: 'Waving paw with sleepy smile', mood: 'warm' },
    created_at: now - 1700_000,
    updated_at: now - 70_000,
  });

  // Candidates: slot_01 has v1 (champion, epoch 1 before locked master epoch 2) + v2 (challenger ready for Version PK!)
  candidates.set('cand_01_v1', {
    id: 'cand_01_v1',
    project_id: projectId,
    slot_id: 'slot_01',
    seq: 1,
    label: 'v1 initial',
    master_epoch: 1,
    status: 'ready',
    qa_verdict: 'pass',
    effective_qa_verdict: 'pass',
    qa_waived: false,
    qa: { verdict: 'pass', issues: [] },
    elo: 1500,
    pk_wins: 0,
    pk_losses: 0,
    batch_id: 'batch_01',
    recipe: {
      ...defaultRecipe('收到'),
      character: { epoch: 1, master_sha: fx.masterAltA.sha256 },
      keyframes: {
        start_desc: 'Adopted salute start pose with right paw raised to brow',
        end_edit: 'Tilt head slightly and flash bright nod while holding salute',
      },
      video: { motion: 'Crisp cheerful salute bounce with ears bobbing twice' },
      frames: { mode: 'ping_pong', fwd_idxs: [2, 5, 8, 11], out_fps: 10 },
    },
    kfStartSha: fx.keyframeOptionA.sha256,
    kfEndSha: fx.keyframeOptionB.sha256,
    thumbSha: fx.stickerPass.sha256,
    gif240Sha: fx.stickerPass.sha256,
    gif480Sha: fx.stickerPass.sha256,
    nocapSha: fx.nocap480.sha256,
    atlas480Sha: fx.atlas480.sha256,
    gate: null,
    created_at: now - 1500_000,
    updated_at: now - 1500_000,
  });
  candidates.set('cand_01_v2', {
    id: 'cand_01_v2',
    project_id: projectId,
    slot_id: 'slot_01',
    seq: 2,
    label: 'v2 agent polish',
    status: 'ready',
    qa_verdict: 'pass',
    effective_qa_verdict: 'pass',
    qa_waived: false,
    qa: { verdict: 'pass', issues: [] },
    elo: 1510,
    pk_wins: 0,
    pk_losses: 0,
    batch_id: 'batch_01',
    recipe: {
      route: 'i2v',
      layout: { extra_scale: 1.08, offset_480: [0, -8] },
      caption: { enabled: true, text: '收到!', y_480: 404, size_scale: 1.05, anim: 'bounce' },
    },
    thumbSha: fx.stickerV2.sha256,
    gif240Sha: fx.stickerV2.sha256,
    gif480Sha: fx.stickerV2.sha256,
    nocapSha: fx.nocap480.sha256,
    atlas480Sha: fx.atlas480.sha256,
    gate: null,
    created_at: now - 900_000,
    updated_at: now - 900_000,
  });

  // slot_02 has QA warning (`white_rim`) + open comment (Screen 05 target)
  candidates.set('cand_02_v1', {
    id: 'cand_02_v1',
    project_id: projectId,
    slot_id: 'slot_02',
    seq: 1,
    label: 'v1 initial',
    status: 'ready',
    qa_verdict: 'warn',
    effective_qa_verdict: 'warn',
    qa_waived: false,
    qa: {
      verdict: 'warn',
      issues: [{ code: 'white_rim', severity: 'warn', message: 'Slight white matte halo around right ear' }],
    },
    elo: 1490,
    pk_wins: 0,
    pk_losses: 0,
    batch_id: 'batch_01',
    recipe: defaultRecipe('加油'),
    thumbSha: fx.stickerWarn.sha256,
    gif240Sha: fx.stickerWarn.sha256,
    gif480Sha: fx.stickerWarn.sha256,
    nocapSha: fx.nocap480.sha256,
    atlas480Sha: fx.atlas480.sha256,
    gate: null,
    created_at: now - 1400_000,
    updated_at: now - 1400_000,
  });

  // slot_03 is awaiting_pick with 2 keyframe options for accept-top!
  candidates.set('cand_03_v1', {
    id: 'cand_03_v1',
    project_id: projectId,
    slot_id: 'slot_03',
    seq: 1,
    label: 'v1 keyframes',
    status: 'awaiting_pick',
    qa_verdict: 'pass',
    effective_qa_verdict: 'pass',
    qa_waived: false,
    qa: { verdict: 'pass', issues: [] },
    elo: 1500,
    pk_wins: 0,
    pk_losses: 0,
    batch_id: 'batch_01',
    recipe: defaultRecipe('开心'),
    thumbSha: fx.keyframeOptionA.sha256,
    gif240Sha: fx.keyframeOptionA.sha256,
    gif480Sha: fx.keyframeOptionA.sha256,
    nocapSha: fx.nocap480.sha256,
    atlas480Sha: fx.atlas480.sha256,
    gate: {
      role: 'kf_start',
      options: [
        { asset_id: 'ast_kf_a', sha256: fx.keyframeOptionA.sha256, score: 0.94, gate_ok: true },
        { asset_id: 'ast_kf_b', sha256: fx.keyframeOptionB.sha256, score: 0.87, gate_ok: true },
      ],
    },
    created_at: now - 1300_000,
    updated_at: now - 1300_000,
  });

  // slot_04 ready
  candidates.set('cand_04_v1', {
    id: 'cand_04_v1',
    project_id: projectId,
    slot_id: 'slot_04',
    seq: 1,
    label: 'v1 initial',
    status: 'ready',
    qa_verdict: 'pass',
    effective_qa_verdict: 'pass',
    qa_waived: false,
    qa: { verdict: 'pass', issues: [] },
    elo: 1500,
    pk_wins: 0,
    pk_losses: 0,
    batch_id: 'batch_01',
    recipe: defaultRecipe('早安'),
    thumbSha: fx.stickerMorning.sha256,
    gif240Sha: fx.stickerMorning.sha256,
    gif480Sha: fx.stickerMorning.sha256,
    nocapSha: fx.nocap480.sha256,
    atlas480Sha: fx.atlas480.sha256,
    gate: null,
    created_at: now - 1200_000,
    updated_at: now - 1200_000,
  });

  // Gated keyframe job for slot_03
  jobs.set('job_kf_03', {
    id: 'job_kf_03',
    project_id: projectId,
    batch_id: 'batch_01',
    slot_id: 'slot_03',
    candidate_id: 'cand_03_v1',
    kind: 'kf_measure',
    lane: 'cpu',
    state: 'gated',
    progress: 0.5,
    created_at: now - 1250_000,
    updated_at: now - 1250_000,
  });

  comments.set('cmt_02_01', {
    id: 'cmt_02_01',
    project_id: projectId,
    slot_id: 'slot_02',
    candidate_id: 'cand_02_v1',
    author: 'user',
    chips: ['white_rim'],
    text: 'Please clean the slight halo around the right ear.',
    status: 'open',
    created_at: now - 800_000,
    updated_at: now - 800_000,
  });

  // Album with all 6 WeChat static art roles + ready Export ZIP
  albums.set('alb_01', {
    id: 'alb_01',
    project_id: projectId,
    title: 'Mochi Cat Vol.1',
    subtitle: 'Daily cute vibes',
    description: 'Warm handmade paper-craft mochi cat stickers for daily chats.',
    capacity: 16,
    rev: 1,
    meta: {
      pack_name: 'MochiCat',
      one_line_intro: 'Daily cute mochi cat',
      detail_intro: 'Warm handmade paper-craft mochi cat stickers for daily chats.',
      reward_prompt: 'Buy Mochi a treat',
      foreign_note: '',
      designer_name: 'Mochi Studio',
      designer_bio: 'Warm paper-craft animated stickers for daily chats',
    },
    slot_ids: ['slot_01', 'slot_02', 'slot_03', 'slot_04'],
    art: (Object.entries(fx.staticArt) as Array<[MockAlbum['art'][number]['role'], MockAssetFixture]>).map(
      ([role, a]) => ({
        role,
        sha256: a.sha256,
        width: a.width,
        height: a.height,
        bytes: a.bytes.length,
        mime: a.mime,
      }),
    ),
    created_at: now - 1000_000,
    updated_at: now - 100_000,
  });

  exportsMap.set('exp_01', {
    id: 'exp_01',
    project_id: projectId,
    kind: 'wechat_album',
    state: 'ready',
    album_ids: ['alb_01'],
    filename: fx.exportZip.filename,
    zipBytes: fx.exportZip.bytes,
    sha256: fx.exportZip.sha256,
    progress: 1,
    created_at: now - 500_000,
  });

  // ── Formatting Helpers ──

  const formatRef = (r: MockRef) => ({
    ...r,
    url: mediaUrl(r.project_id, r.sha256, r.role === 'style_ref' ? 'ref' : 'master'),
    usable: true,
    origin: r.parent_ref_id ? 'refined' : 'generated',
    metrics: {},
    meta: { use: r.use !== false, ...(r.aspects ? { aspects: r.aspects } : {}) },
  });

  const formatCandidate = (c: MockCandidate) => ({
    id: c.id,
    project_id: c.project_id,
    slot_id: c.slot_id,
    seq: c.seq,
    label: c.label,
    route: c.recipe.route,
    master_epoch: c.master_epoch ?? 1,
    status: c.status,
    qa_verdict: c.qa_verdict,
    effective_qa_verdict: c.effective_qa_verdict,
    qa_waived: c.qa_waived,
    qa: c.qa,
    elo: c.elo,
    pk_wins: c.pk_wins,
    pk_losses: c.pk_losses,
    batch_id: c.batch_id,
    recipe: c.recipe,
    source_tags: ['mock'],
    gate: c.gate
      ? {
          role: c.gate.role,
          options: c.gate.options.map((o) => ({
            ...o,
            url: mediaUrl(c.project_id, o.sha256, 'kf_start'),
          })),
        }
      : null,
    media: {
      kf_start: c.kfStartSha ? { kind: 'kf_start', sha256: c.kfStartSha, mime: 'image/png' } : null,
      kf_end: c.kfEndSha ? { kind: 'kf_end', sha256: c.kfEndSha, mime: 'image/png' } : null,
      video: null,
      gif240: { kind: 'gif240', sha256: c.gif240Sha, mime: 'image/gif' },
      gif480: { kind: 'gif480', sha256: c.gif480Sha, mime: 'image/gif' },
    },
    gif240_url: mediaUrl(c.project_id, c.gif240Sha, 'gif240'),
    gif480_url: mediaUrl(c.project_id, c.gif480Sha, 'gif480'),
    thumb_url: mediaUrl(c.project_id, c.thumbSha, 'thumb240'),
    thumb240_url: mediaUrl(c.project_id, c.thumbSha, 'thumb240'),
    nocap_url: mediaUrl(c.project_id, c.nocapSha, 'frame0_nocap'),
    atlas480_url: mediaUrl(c.project_id, c.atlas480Sha, 'atlas480'),
    atlas480_meta: {
      w: 480,
      h: 480,
      cols: 2,
      rows: 1,
      frames: 2,
      delays_ms: [180, 180],
      band_top_480: 360,
    },
    created_at: c.created_at,
    updated_at: c.updated_at,
  });

  const formatSlot = (s: MockSlot) => {
    const slotCands = [...candidates.values()].filter((c) => c.slot_id === s.id).sort((a, b) => b.seq - a.seq);
    const champ = s.champion_id ? candidates.get(s.champion_id) ?? null : null;
    const awaiting = slotCands.filter((c) => c.status === 'awaiting_pick').map(formatCandidate);
    const slotComments = [...comments.values()].filter((cm) => cm.slot_id === s.id);
    return {
      ...s,
      candidate_count: slotCands.length,
      awaiting_picks: awaiting,
      awaiting_pick_candidate_id: awaiting[0]?.id ?? null,
      open_comments: slotComments.filter((cm) => cm.status === 'open').length,
      in_progress_comments: slotComments.filter((cm) => cm.status === 'planned').length,
      champion: champ ? formatCandidate(champ) : null,
    };
  };

  const formatAlbum = (a: MockAlbum) => ({
    id: a.id,
    project_id: a.project_id,
    title: a.title,
    subtitle: a.subtitle,
    description: a.description,
    capacity: a.capacity,
    rev: a.rev,
    meta: a.meta,
    slot_ids: a.slot_ids,
    item_count: a.slot_ids.length,
    items: a.slot_ids.map((sid, idx) => ({
      position: idx + 1,
      slot_id: sid,
      caption: slots.get(sid)?.caption ?? '',
    })),
    art: a.art.map((ar) => ({
      ...ar,
      album_id: a.id,
      recipe: {},
      checks: { pass: true },
      url: mediaUrl(a.project_id, ar.sha256, 'static_art'),
    })),
    created_at: a.created_at,
    updated_at: a.updated_at,
  });

  const formatExport = (e: MockExport) => ({
    id: e.id,
    project_id: e.project_id,
    kind: e.kind,
    state: e.state,
    album_ids: e.album_ids,
    filename: e.filename,
    bytes: e.zipBytes.length,
    sha256: e.sha256,
    progress: e.progress,
    created_at: e.created_at,
  });

  const ok = (data: unknown, status = 200): StudioDispatchResponse => ({ status, body: { ok: true, data } });
  const err = (status: number, code: string, message: string): StudioDispatchResponse => ({
    status,
    body: { ok: false, error: { code, message } },
  });

  // ── Route Dispatcher ──

  async function dispatch(req: StudioDispatchRequest): Promise<StudioDispatchResponse> {
    const { method, pathname, query = {}, body } = req;
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, any>;

    // Global / Projects
    if (method === 'GET' && pathname === '/api/health') {
      return ok({
        status: 'ok',
        version: '1.13.4-mock',
        pid: process.pid, // dispatcher must strip this!
        uptime_s: Number(((Date.now() - now) / 1000).toFixed(1)),
        schema_version: 2,
        scheduler: { running: { llm: 0, image: 0, video: 0, cpu: 0, io: 0 }, gen_paused: false, paused_reason: null, quota_halved: false },
        sse_clients: 0,
      });
    }

    if (method === 'GET' && pathname === '/api/bootstrap') {
      return ok({
        version: '1.13.4-mock',
        data_dir: '/mock/should-be-stripped', // dispatcher must strip this!
        event_seq: eventSeq,
        settings: userSettings,
        wechat_rules: { max_pack_sizes: [16, 24], max_caption_chars: 12 },
        active_jobs: [...jobs.values()].filter((j) => ['waiting', 'queued', 'running', 'gated'].includes(j.state)).length,
        projects: [...projects.values()].map((p) => {
          const pSlots = [...slots.values()].filter((s) => s.project_id === p.id);
          return {
            ...p,
            slot_count: pSlots.length,
            champion_count: pSlots.filter((s) => Boolean(s.champion_id)).length,
            has_locked_master: [...refs.values()].some((r) => r.project_id === p.id && r.role === 'master' && r.locked === 1),
          };
        }),
      });
    }

    if (method === 'GET' && pathname === '/api/settings') {
      return ok({ settings: userSettings, readonly_config: { import_root_ids: [] } });
    }
    if (method === 'PATCH' && pathname === '/api/settings') {
      userSettings = { ...userSettings, ...b };
      return ok({ settings: userSettings });
    }

    if (method === 'GET' && pathname === '/api/projects') {
      return ok({ projects: [...projects.values()] });
    }
    if (method === 'POST' && pathname === '/api/projects') {
      const id = `proj_${ulid().slice(-8).toLowerCase()}`;
      const name = String(b.name || 'New Project').trim();
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || id;
      const proj: MockProject = {
        id,
        slug,
        name,
        character_name: String(b.character_name || name),
        character_bible: String(b.character_bible || ''),
        prompt_rules: String(b.prompt_rules || ''),
        status: 'active',
        rev: 1,
        settings: {
          autopilot: 'gate_keyframes',
          key_default: 'green',
          ink_rim: { color: '#381D15', mix: 0.75, protect_vivid: true },
        },
        masterBrief: { prompt: '', style: 'flat_outline', palette: '', key_color: 'green', extra: '', concept_count: 3 },
        masterIdeation: defaultIdeation(),
        brief_rev: 1,
        ideation_rev: 1,
        created_at: Date.now(),
        updated_at: Date.now(),
      };
      projects.set(id, proj);
      pushEvent('project.created', id, id, { project_id: id, name });
      return ok(proj, 201);
    }

    let m: RegExpExecArray | null;

    if ((m = /^\/api\/projects\/([^/]+)$/.exec(pathname))) {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      if (method === 'GET') return ok(p);
      if (method === 'PATCH') {
        if (b.name !== undefined) p.name = String(b.name);
        if (b.character_name !== undefined) p.character_name = String(b.character_name);
        if (b.character_bible !== undefined) p.character_bible = String(b.character_bible);
        if (b.prompt_rules !== undefined) p.prompt_rules = String(b.prompt_rules);
        if (b.settings && typeof b.settings === 'object') {
          p.settings = { ...p.settings, ...b.settings };
        }
        p.rev += 1;
        p.updated_at = Date.now();
        return ok(p);
      }
    }

    // ── 01 Character Design (Master Studio & Refs) ──
    if ((m = /^\/api\/projects\/([^/]+)\/master\/studio$/.exec(pathname))) {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      if (method === 'PUT') {
        if (b.brief && typeof b.brief === 'object') {
          p.masterBrief = { ...p.masterBrief, ...b.brief };
          p.brief_rev += 1;
        }
        if (b.ideation && typeof b.ideation === 'object') {
          const ide = b.ideation as Partial<MockMasterIdeation>;
          p.masterIdeation = {
            ...p.masterIdeation,
            ...ide,
            art_style: ide.art_style ? { ...p.masterIdeation.art_style, ...ide.art_style } : p.masterIdeation.art_style,
            concepts: Array.isArray(ide.concepts) ? ide.concepts : p.masterIdeation.concepts,
          };
          p.ideation_rev += 1;
        }
        p.updated_at = Date.now();
      }
      const pRefs = [...refs.values()].filter((r) => r.project_id === p.id);
      const styleRefs = pRefs
        .filter((r) => r.role === 'style_ref')
        .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at)
        .map(formatRef);
      const cands = pRefs.filter((r) => r.role === 'master' || r.role === 'master_alt').map(formatRef);
      const locked = cands.find((c) => c.role === 'master' && c.locked === 1) ?? null;
      return ok({
        now: Date.now(),
        brief_rev: p.brief_rev,
        ideation_rev: p.ideation_rev,
        project_rev: p.rev,
        limits: { max_refs: 12, max_ref_bytes: 10 * 1024 * 1024, note_max: 600, label_max: 80 },
        brief: p.masterBrief,
        ideation: p.masterIdeation,
        refs: styleRefs,
        candidates: cands,
        other_refs: [],
        locked_master_id: locked?.id ?? null,
        runs: masterRuns.filter((r) => r.project_id === p.id && r.dismissed === 0),
      });
    }

    if ((m = /^\/api\/projects\/([^/]+)\/master\/(ideate|estimate|generate|refine|candidates|refine-handoff-brief)$/.exec(pathname))) {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      const action = m[2];
      if (action === 'estimate') {
        return ok({ paid_calls: 3, estimated_usd: 0.12, estimate_hash: 'est_mock_master' });
      }
      if (action === 'ideate') {
        const jobId = newId('job');
        const runId = newId('mrun');
        const batchId = newId('batch');
        const proposals: MockMasterConcept[] = [
          {
            id: `c_${ulid().slice(-6).toLowerCase()}`,
            title: 'Warm Paper-Cut Cel',
            description: 'Crisp espresso outlines with warm flat tones and tactile sticker edge',
            why: 'Balances readability and character charm at 240px',
            enabled: true,
            source: 'ai',
            edited: false,
          },
          {
            id: `c_${ulid().slice(-6).toLowerCase()}`,
            title: 'Soft Gouache Story',
            description: 'Velvety matte gouache brush feel with pastel cheek blush',
            why: 'Soft expressive warmth for everyday chat stickers',
            enabled: true,
            source: 'ai',
            edited: false,
          },
          {
            id: `c_${ulid().slice(-6).toLowerCase()}`,
            title: 'Chibi Plush 3D',
            description: 'Rounded soft-vinyl figure lighting with clean simplified shapes',
            why: 'Playful dimensionality without cluttered noise',
            enabled: true,
            source: 'ai',
            edited: false,
          },
        ];
        p.masterIdeation = {
          ...p.masterIdeation,
          art_style: {
            ...p.masterIdeation.art_style,
            name: proposals[0].title,
            description: proposals[0].description,
          },
          concepts: proposals,
          source_run_id: runId,
          generated_at: Date.now(),
        };
        p.ideation_rev += 1;
        masterRuns.unshift({
          id: runId,
          project_id: p.id,
          kind: 'ideate',
          batch_id: batchId,
          target_ref_id: null,
          created_at: Date.now(),
          dismissed: 0,
          request: { count: proposals.length },
          plan: {},
          jobs: [{ id: jobId, kind: 'brainstorm', state: 'succeeded', progress: 1, error_message: null, studio: { op: 'ideate', label: 'AI Style Ideation' } }],
        });
        jobs.set(jobId, {
          id: jobId,
          project_id: p.id,
          batch_id: batchId,
          slot_id: null,
          candidate_id: null,
          kind: 'master_ideate',
          lane: 'llm',
          state: 'succeeded',
          progress: 1,
          result: { concepts: proposals },
          created_at: Date.now(),
          updated_at: Date.now(),
        });
        pushEvent('master.studio_updated', p.id, p.id, { project_id: p.id, run_id: runId, ideation_rev: p.ideation_rev });
        pushEvent('job.succeeded', p.id, jobId, { job_id: jobId, kind: 'master_ideate', concepts: proposals });
        return ok({ run_id: runId, batch_id: batchId, job_id: jobId, concepts: proposals }, 202);
      }
      if (action === 'generate' || action === 'refine' || action === 'candidates') {
        const newRefId = `ref_master_${ulid().slice(-6).toLowerCase()}`;
        const fixture = action === 'refine' ? fx.masterAltB : fx.masterAltA;
        registerAsset(p.id, fixture);
        const created: MockRef = {
          id: newRefId,
          project_id: p.id,
          asset_id: `ast_${newRefId}`,
          sha256: fixture.sha256,
          role: 'master_alt',
          locked: 0,
          epoch: 2,
          label: action === 'refine' ? 'Refined Candidate' : 'Generated Candidate',
          note: String(b.feedback || b.prompt || 'Mock generated master'),
          sort_order: refs.size + 1,
          parent_ref_id: typeof b.target_ref_id === 'string' ? b.target_ref_id : null,
          width: fixture.width,
          height: fixture.height,
          mime: fixture.mime,
          bytes: fixture.bytes.length,
          created_at: Date.now(),
        };
        refs.set(newRefId, created);
        const runId = newId('mrun');
        pushEvent('refs.updated', p.id, newRefId, { ref_id: newRefId, run_id: runId });
        return ok({ run_id: runId, ref: formatRef(created) }, action === 'candidates' ? 202 : 200);
      }
      if (action === 'refine-handoff-brief') {
        const targetId = String(b.target_ref_id || 'ref_master_01');
        return ok({
          title: `[${p.name}] Master Refine Request`,
          prompt: `# Master Refine Brief\n- Project: ${p.name} (${p.id})\n- Target Ref: ${targetId}\n- Chips: ${(b.chips || []).join(', ')}`,
          target_ref: { id: targetId, label: refs.get(targetId)?.label ?? 'Master' },
          chips: b.chips ?? [],
        });
      }
    }

    if ((m = /^\/api\/projects\/([^/]+)\/master\/runs\/([^/]+)\/(retry|dismiss)$/.exec(pathname))) {
      const target = masterRuns.find((r) => r.project_id === m![1] && r.id === m![2]);
      if (target && m[3] === 'dismiss') {
        target.dismissed = 1;
      }
      return ok({ run_id: m[2], action: m[3], dismissed: m[3] === 'dismiss', ok: true });
    }

    if ((m = /^\/api\/projects\/([^/]+)\/refs$/.exec(pathname))) {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      if (method === 'GET') {
        return ok({ refs: [...refs.values()].filter((r) => r.project_id === p.id).map(formatRef) });
      }
      if (method === 'POST') {
        const refId = `ref_${ulid().slice(-6).toLowerCase()}`;
        const sha = typeof b.sha256 === 'string' && assetsByKey.has(`${p.id}:${b.sha256}`)
          ? b.sha256
          : fx.styleRef.sha256;
        const asset = assetsByKey.get(`${p.id}:${sha}`) ?? fx.styleRef;
        const maxSort = [...refs.values()]
          .filter((item) => item.project_id === p.id && item.role === 'style_ref')
          .reduce((acc, item) => Math.max(acc, item.sort_order), -1);
        const created: MockRef = {
          id: refId,
          project_id: p.id,
          asset_id: String(b.asset_id || `ast_${refId}`),
          sha256: asset.sha256,
          role: (b.role as MockRef['role']) || 'style_ref',
          locked: 0,
          epoch: 1,
          label: String(b.label || 'Uploaded Reference'),
          note: String(b.note || ''),
          sort_order: maxSort + 1,
          parent_ref_id: null,
          width: asset.width,
          height: asset.height,
          mime: asset.mime,
          bytes: asset.bytes.length,
          use: true,
          ...(Array.isArray(b.aspects) ? { aspects: b.aspects.map(String) } : {}),
          created_at: Date.now(),
        };
        refs.set(refId, created);
        pushEvent('refs.updated', p.id, refId, { ref_id: refId });
        return ok(formatRef(created), 201);
      }
    }

    if ((m = /^\/api\/projects\/([^/]+)\/refs\/reorder$/.exec(pathname)) && method === 'POST') {
      const ids = Array.isArray(b.ordered_ids)
        ? b.ordered_ids.map(String)
        : Array.isArray(b.ref_ids)
          ? b.ref_ids.map(String)
          : [];
      ids.forEach((id, idx) => {
        const r = refs.get(id);
        if (r && r.project_id === m![1]) r.sort_order = idx;
      });
      pushEvent('refs.updated', m[1], m[1], { project_id: m[1], reordered: true });
      return ok({ ordered_ids: ids });
    }

    if ((m = /^\/api\/projects\/([^/]+)\/refs\/([^/]+)$/.exec(pathname))) {
      const r = refs.get(m[2]);
      if (!r || r.project_id !== m[1]) return err(404, 'NOT_FOUND', `Ref not found: ${m[2]}`);
      if (method === 'PATCH') {
        if (b.note !== undefined) r.note = String(b.note);
        if (b.label !== undefined && String(b.label).trim()) r.label = String(b.label).trim();
        if (typeof b.use === 'boolean') r.use = b.use;
        if (Array.isArray(b.aspects)) r.aspects = b.aspects.map(String);
        pushEvent('refs.updated', r.project_id, r.id, { project_id: r.project_id, ref_id: r.id, patched: true });
        return ok(formatRef(r));
      }
      if (method === 'DELETE') {
        refs.delete(r.id);
        pushEvent('refs.updated', r.project_id, r.id, { project_id: r.project_id, deleted: r.id });
        return ok({ deleted: true, ref_id: r.id });
      }
    }

    if ((m = /^\/api\/refs\/([^/]+)\/lock$/.exec(pathname)) && method === 'POST') {
      const target = refs.get(m[1]);
      if (!target) return err(404, 'NOT_FOUND', `Ref not found: ${m[1]}`);
      for (const r of refs.values()) {
        if (r.project_id === target.project_id && (r.role === 'master' || r.role === 'master_alt')) {
          r.locked = 0;
          if (r.id !== target.id) r.role = 'master_alt';
        }
      }
      target.role = 'master';
      target.locked = 1;
      target.epoch += 1;
      pushEvent('master.locked', target.project_id, target.id, { ref_id: target.id, epoch: target.epoch });
      return ok(formatRef(target));
    }

    // ── 02 Idea Generator & Slots ──
    if ((m = /^\/api\/projects\/([^/]+)\/ideate$/.exec(pathname)) && method === 'POST') {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      const count = Math.max(1, Math.min(24, Number(b.count) || 8));
      const existingNames = new Set(
        [...slots.values()]
          .filter((s) => s.project_id === p.id)
          .flatMap((s) => [s.meaning_word, s.caption])
          .map((v) => String(v || '').trim().toLowerCase())
          .filter(Boolean),
      );
      const baseProposals = [
        { caption: '晚安', meaning_word: '晚安', motion: 'Tucking under a tiny paper blanket with sleepy eyes' },
        { caption: '谢谢', meaning_word: '谢谢', motion: 'Bowing politely with glowing rosy cheeks' },
        { caption: '哈哈哈', meaning_word: '大笑', motion: 'Rolling with joyful giggles and kicking paws' },
        { caption: '摸鱼中', meaning_word: '摸鱼', motion: 'Peeking casually over a desk with a teacup' },
        { caption: '冲鸭', meaning_word: '冲鸭', motion: 'Sprinting forward with determined sparkles' },
        { caption: '抱抱', meaning_word: '抱抱', motion: 'Opening both paws wide for a warm hug' },
        { caption: '好的', meaning_word: '好的', motion: 'Nodding brightly with a crisp OK gesture' },
        { caption: '贴贴', meaning_word: '贴贴', motion: 'Nuzzling happily side to side with floating hearts' },
        { caption: '点赞', meaning_word: '点赞', motion: 'Giving an enthusiastic thumbs-up with stars' },
        { caption: '加油', meaning_word: '加油', motion: 'Pumping both little fists in cheerful encouragement' },
        { caption: '干饭', meaning_word: '干饭', motion: 'Holding chopsticks eagerly beside a steaming bowl' },
        { caption: '收到', meaning_word: '收到', motion: 'Snapping a crisp cheerful salute' },
      ];
      const proposals: Array<{
        canon_key: string;
        caption: string;
        meaning_word: string;
        concept: { motion: string; mood: string };
      }> = [];
      let cursor = 0;
      while (proposals.length < count && cursor < 80) {
        const tpl = baseProposals[cursor % baseProposals.length];
        const round = Math.floor(cursor / baseProposals.length);
        const cap = round === 0 ? tpl.caption : `${tpl.caption}${round + 1}`;
        const mw = round === 0 ? tpl.meaning_word : `${tpl.meaning_word}${round + 1}`;
        cursor += 1;
        if (existingNames.has(cap.toLowerCase()) || existingNames.has(mw.toLowerCase())) continue;
        existingNames.add(cap.toLowerCase());
        existingNames.add(mw.toLowerCase());
        proposals.push({
          canon_key: `${String(slots.size + proposals.length + 1).padStart(2, '0')}_idea_${proposals.length + 1}`,
          caption: cap,
          meaning_word: mw,
          concept: { motion: tpl.motion, mood: 'playful' },
        });
      }
      const jobId = newId('job');
      jobs.set(jobId, {
        id: jobId,
        project_id: p.id,
        batch_id: null,
        slot_id: null,
        candidate_id: null,
        kind: 'brainstorm',
        lane: 'llm',
        state: 'succeeded',
        progress: 1,
        result: { proposals },
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      pushEvent('job.succeeded', p.id, jobId, { job_id: jobId, kind: 'brainstorm', proposals });
      return ok({ job_id: jobId, proposals }, 202);
    }

    if ((m = /^\/api\/projects\/([^/]+)\/slots$/.exec(pathname))) {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      if (method === 'GET') {
        let list = [...slots.values()]
          .filter((s) => s.project_id === p.id)
          .sort((a, b) => a.ordinal - b.ordinal)
          .map(formatSlot);
        if (query.status) list = list.filter((s) => s.status === query.status);
        if (query.qa) list = list.filter((s) => (s.champion?.effective_qa_verdict ?? 'unknown') === query.qa);
        if (query.q) {
          const ql = query.q.toLowerCase();
          list = list.filter(
            (s) =>
              s.caption.toLowerCase().includes(ql) ||
              s.meaning_word.toLowerCase().includes(ql) ||
              s.canon_key.toLowerCase().includes(ql),
          );
        }
        return ok({ slots: list });
      }
      if (method === 'POST') {
        const ord = Math.max(0, ...[...slots.values()].filter((s) => s.project_id === p.id).map((s) => s.ordinal)) + 1;
        const sid = `slot_${ulid().slice(-6).toLowerCase()}`;
        const rawCaption = b.caption !== undefined ? String(b.caption) : '';
        const rawMeaning =
          b.meaning_word !== undefined ? String(b.meaning_word) : rawCaption || `Slot #${ord}`;
        const created: MockSlot = {
          id: sid,
          project_id: p.id,
          ordinal: ord,
          canon_key: String(b.canon_key || `${String(ord).padStart(2, '0')}_slot`),
          caption: rawCaption,
          meaning_word: rawMeaning,
          status: 'draft',
          champion_id: null,
          rev: 1,
          concept: b.concept && typeof b.concept === 'object' ? b.concept : { motion: 'Cute idle bounce', mood: 'happy' },
          created_at: Date.now(),
          updated_at: Date.now(),
        };
        slots.set(sid, created);
        return ok(formatSlot(created), 201);
      }
    }

    if ((m = /^\/api\/projects\/([^/]+)\/slots\/bulk$/.exec(pathname)) && method === 'POST') {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      const inputList = Array.isArray(b.slots) ? b.slots : [];
      if (inputList.length === 0) return err(400, 'BAD_REQUEST', 'slots array is required');
      let ord = Math.max(0, ...[...slots.values()].filter((s) => s.project_id === p.id).map((s) => s.ordinal)) + 1;
      const created: ReturnType<typeof formatSlot>[] = [];
      for (const item of inputList) {
        const sid = `slot_${ulid().slice(-6).toLowerCase()}`;
        const rawCaption = item.caption !== undefined ? String(item.caption) : '';
        const rawMeaning = item.meaning_word !== undefined ? String(item.meaning_word) : rawCaption;
        const slot: MockSlot = {
          id: sid,
          project_id: p.id,
          ordinal: ord++,
          canon_key: String(item.canon_key || `${String(ord).padStart(2, '0')}_slot`),
          caption: rawCaption,
          meaning_word: rawMeaning,
          status: 'draft',
          champion_id: null,
          rev: 1,
          concept: item.concept && typeof item.concept === 'object' ? item.concept : { motion: 'Bounce', mood: 'happy' },
          created_at: Date.now(),
          updated_at: Date.now(),
        };
        slots.set(sid, slot);
        created.push(formatSlot(slot));
      }
      pushEvent('slots.updated', p.id, p.id, { added: created.length });
      return ok({ slots: created }, 201);
    }

    if ((m = /^\/api\/projects\/([^/]+)\/slots\/reorder$/.exec(pathname)) && method === 'POST') {
      const ids = Array.isArray(b.slot_ids) ? b.slot_ids.map(String) : [];
      ids.forEach((id, idx) => {
        const s = slots.get(id);
        if (s && s.project_id === m![1]) s.ordinal = idx + 1;
      });
      return ok({ reordered: ids.length });
    }

    if ((m = /^\/api\/slots\/([^/]+)$/.exec(pathname))) {
      const s = slots.get(m[1]);
      if (!s) return err(404, 'NOT_FOUND', `Slot not found: ${m[1]}`);
      if (method === 'GET') return ok(formatSlot(s));
      if (method === 'PATCH') {
        if (b.caption !== undefined) s.caption = String(b.caption);
        if (b.meaning_word !== undefined) s.meaning_word = String(b.meaning_word);
        if (b.concept && typeof b.concept === 'object') s.concept = { ...s.concept, ...b.concept };
        s.rev += 1;
        s.updated_at = Date.now();
        return ok(formatSlot(s));
      }
      if (method === 'DELETE') {
        slots.delete(s.id);
        return ok({ deleted: true, slot_id: s.id });
      }
    }

    // ── 03 Batch Board & Jobs ──
    if (method === 'POST' && pathname === '/api/runs/estimate') {
      const slotIds = Array.isArray(b.slot_ids) ? b.slot_ids : [];
      const takes = Math.max(1, Number(b.takes) || 1);
      return ok({
        slot_count: slotIds.length,
        paid_calls: slotIds.length * takes * 2,
        estimated_usd: Number((slotIds.length * takes * 0.08).toFixed(2)),
        estimate_hash: 'est_mock_run',
      });
    }

    if (method === 'POST' && pathname === '/api/runs') {
      const VALID_RUN_MODES = new Set([
        'full',
        'keyframes_to_gif',
        'kf_start_only',
        'kf_end_only',
        'video_to_gif',
        'v2v_remake',
        'puppet',
        'rematte',
        'reassemble_only',
      ]);
      const mode = typeof b.mode === 'string' ? b.mode : '';
      if (!VALID_RUN_MODES.has(mode)) {
        return err(400, 'BAD_REQUEST', `Invalid run mode: ${String(b.mode)}`);
      }
      const pid = String(b.project_id || projectId);
      const p = projects.get(pid);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${pid}`);
      const slotIds: string[] = Array.isArray(b.slot_ids) && b.slot_ids.length
        ? b.slot_ids.map(String)
        : [...slots.values()].filter((s) => s.project_id === pid).map((s) => s.id);
      const batchId = `batch_${ulid().slice(-6).toLowerCase()}`;
      batches.set(batchId, {
        id: batchId,
        project_id: pid,
        state: 'running',
        mode,
        max_paid_calls: slotIds.length * 2,
        spent_paid_calls: slotIds.length,
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      const createdJobIds: string[] = [];
      for (const sid of slotIds) {
        const s = slots.get(sid);
        if (!s) continue;
        const existingSeqs = [...candidates.values()].filter((c) => c.slot_id === sid).map((c) => c.seq);
        const nextSeq = (existingSeqs.length ? Math.max(...existingSeqs) : 0) + 1;
        const cid = `cand_${ulid().slice(-6).toLowerCase()}`;
        const jid = `job_${ulid().slice(-6).toLowerCase()}`;
        const gated = p.settings.autopilot === 'gate_keyframes';
        candidates.set(cid, {
          id: cid,
          project_id: pid,
          slot_id: sid,
          seq: nextSeq,
          label: `v${nextSeq} batch`,
          status: gated ? 'awaiting_pick' : 'ready',
          qa_verdict: 'pass',
          effective_qa_verdict: 'pass',
          qa_waived: false,
          qa: { verdict: 'pass', issues: [] },
          elo: 1500,
          pk_wins: 0,
          pk_losses: 0,
          batch_id: batchId,
          recipe: defaultRecipe(s.caption),
          thumbSha: fx.stickerPass.sha256,
          gif240Sha: fx.stickerPass.sha256,
          gif480Sha: fx.stickerPass.sha256,
          nocapSha: fx.nocap480.sha256,
          atlas480Sha: fx.atlas480.sha256,
          gate: gated
            ? {
                role: 'kf_start',
                options: [
                  { asset_id: 'ast_kf_a', sha256: fx.keyframeOptionA.sha256, score: 0.95, gate_ok: true },
                  { asset_id: 'ast_kf_b', sha256: fx.keyframeOptionB.sha256, score: 0.88, gate_ok: true },
                ],
              }
            : null,
          created_at: Date.now(),
          updated_at: Date.now(),
        });
        s.status = gated ? 'awaiting_pick' : 'ready';
        if (!gated && !s.champion_id) s.champion_id = cid;
        jobs.set(jid, {
          id: jid,
          project_id: pid,
          batch_id: batchId,
          slot_id: sid,
          candidate_id: cid,
          kind: gated ? 'kf_measure' : 'assemble',
          lane: 'cpu',
          state: gated ? 'gated' : 'succeeded',
          progress: gated ? 0.5 : 1,
          created_at: Date.now(),
          updated_at: Date.now(),
        });
        createdJobIds.push(jid);
      }
      pushEvent('batch.started', pid, batchId, { batch_id: batchId, job_ids: createdJobIds });
      return ok({ batch_id: batchId, job_ids: createdJobIds, replayed: false });
    }

    if (method === 'GET' && pathname === '/api/batches') {
      const pid = query.pid;
      const list = [...batches.values()]
        .filter((bt) => !pid || bt.project_id === pid)
        .sort((a, b) => b.created_at - a.created_at)
        .map((bt) => {
          const bJobs = [...jobs.values()].filter((j) => j.batch_id === bt.id);
          const counts: Record<string, number> = {};
          for (const j of bJobs) counts[j.state] = (counts[j.state] ?? 0) + 1;
          return { ...bt, job_counts: counts, estimate: {} };
        });
      return ok({ batches: list });
    }

    if ((m = /^\/api\/batches\/([^/]+)\/keyframes\/accept-top$/.exec(pathname)) && method === 'POST') {
      const bt = batches.get(m[1]);
      if (!bt) return err(404, 'NOT_FOUND', `Batch not found: ${m[1]}`);
      const accepted: Array<{ candidate_id: string; role: string; asset_id: string }> = [];
      for (const c of candidates.values()) {
        if (c.batch_id === bt.id && c.status === 'awaiting_pick' && c.gate) {
          const top = c.gate.options.find((o) => o.gate_ok);
          if (!top) continue;
          c.status = 'ready';
          c.gate = null;
          c.thumbSha = fx.stickerPass.sha256;
          c.gif240Sha = fx.stickerPass.sha256;
          c.gif480Sha = fx.stickerPass.sha256;
          c.updated_at = Date.now();
          const s = slots.get(c.slot_id);
          if (s) {
            s.status = 'ready';
            if (!s.champion_id) s.champion_id = c.id;
            s.rev += 1;
          }
          for (const j of jobs.values()) {
            if (j.batch_id === bt.id && j.candidate_id === c.id && j.state === 'gated') {
              j.state = 'succeeded';
              j.progress = 1;
            }
          }
          accepted.push({ candidate_id: c.id, role: 'kf_start', asset_id: top.asset_id });
          pushEvent('candidate.updated', c.project_id, c.id, { candidate_id: c.id, slot_id: c.slot_id, status: 'ready' });
        }
      }
      bt.state = 'done';
      bt.updated_at = Date.now();
      pushEvent('batch.completed', bt.project_id, bt.id, { batch_id: bt.id, accepted: accepted.length });
      return ok({ batch_id: bt.id, accepted, skipped: [] });
    }

    if ((m = /^\/api\/batches\/([^/]+)\/(cancel|resume)$/.exec(pathname)) && method === 'POST') {
      const bt = batches.get(m[1]);
      if (!bt) return err(404, 'NOT_FOUND', `Batch not found: ${m[1]}`);
      const isCancel = m[2] === 'cancel';
      bt.state = isCancel ? 'cancelled' : 'running';
      bt.updated_at = Date.now();
      if (isCancel) {
        const affectedSlots = new Set<string>();
        for (const j of jobs.values()) {
          if (j.batch_id === bt.id && ['waiting', 'queued', 'running', 'gated'].includes(j.state)) {
            j.state = 'cancelled';
            j.updated_at = bt.updated_at;
            if (j.slot_id) affectedSlots.add(j.slot_id);
          }
        }
        for (const s of slots.values()) {
          if (
            s.project_id === bt.project_id &&
            (affectedSlots.has(s.id) || (affectedSlots.size === 0 && ['queued', 'running', 'awaiting_pick'].includes(s.status))) &&
            !s.champion_id
          ) {
            s.status = 'draft';
            s.updated_at = bt.updated_at;
          }
        }
        pushEvent('batch.updated', bt.project_id, bt.id, { batch_id: bt.id, state: 'cancelled' });
      }
      return ok({ batch_id: bt.id, state: bt.state });
    }

    if (method === 'GET' && pathname === '/api/jobs') {
      const pid = query.pid;
      const list = [...jobs.values()].filter((j) => !pid || j.project_id === pid);
      return ok({ jobs: list });
    }
    if ((m = /^\/api\/jobs\/([^/]+)$/.exec(pathname)) && method === 'GET') {
      const j = jobs.get(m[1]);
      if (!j) return err(404, 'NOT_FOUND', `Job not found: ${m[1]}`);
      return ok(j);
    }
    if ((m = /^\/api\/jobs\/([^/]+)\/(cancel|retry|rewrite-prompt)$/.exec(pathname)) && method === 'POST') {
      const j = jobs.get(m[1]);
      if (!j) return err(404, 'NOT_FOUND', `Job not found: ${m[1]}`);
      if (m[2] === 'cancel') j.state = 'cancelled';
      if (m[2] === 'retry') j.state = 'queued';
      j.updated_at = Date.now();
      return ok({ job_id: j.id, state: j.state });
    }

    // ── 04 Fine-Tune Editor (Atlas, Preview, Fork) ──
    if ((m = /^\/api\/candidates\/([^/]+)$/.exec(pathname)) && method === 'GET') {
      const c = candidates.get(m[1]);
      if (!c) return err(404, 'NOT_FOUND', `Candidate not found: ${m[1]}`);
      return ok(formatCandidate(c));
    }

    if ((m = /^\/api\/candidates\/([^/]+)\/atlas$/.exec(pathname)) && method === 'GET') {
      const c = candidates.get(m[1]);
      if (!c) return err(404, 'NOT_FOUND', `Candidate not found: ${m[1]}`);
      const px = Number(query.px) === 240 ? 240 : 480;
      const url = mediaUrl(c.project_id, c.atlas480Sha, 'atlas480');
      const meta = { w: 480, h: 480, cols: 2, rows: 1, frames: 2, delays_ms: [180, 180], band_top_480: 360 };
      return ok({
        px,
        atlas_url: url,
        meta,
        asset: {
          id: `ast_atlas_${c.id}`,
          sha256: c.atlas480Sha,
          width: 960,
          height: 480,
          mime: 'image/png',
          url,
          provenance: meta,
        },
      });
    }

    if ((m = /^\/api\/candidates\/([^/]+)\/preview$/.exec(pathname)) && method === 'POST') {
      const c = candidates.get(m[1]);
      if (!c) return err(404, 'NOT_FOUND', `Candidate not found: ${m[1]}`);
      const jobId = newId('job');
      jobs.set(jobId, {
        id: jobId,
        project_id: c.project_id,
        batch_id: null,
        slot_id: c.slot_id,
        candidate_id: c.id,
        kind: 'preview',
        lane: 'cpu',
        state: 'succeeded',
        progress: 1,
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      pushEvent('job.succeeded', c.project_id, jobId, { job_id: jobId, candidate_id: c.id, kind: 'preview' });
      return ok({ job_id: jobId }, 202);
    }

    if ((m = /^\/api\/candidates\/([^/]+)\/fork$/.exec(pathname)) && method === 'POST') {
      const base = candidates.get(m[1]);
      if (!base) return err(404, 'NOT_FOUND', `Candidate not found: ${m[1]}`);
      const patchOps: MobilePatchOp[] = Array.isArray(b.patch_ops) ? b.patch_ops : [];
      const nextRecipe = applyMobilePatchOps(base.recipe, patchOps);
      const slotCands = [...candidates.values()].filter((c) => c.slot_id === base.slot_id);
      const nextSeq = Math.max(0, ...slotCands.map((c) => c.seq)) + 1;
      const newCid = `cand_${ulid().slice(-6).toLowerCase()}`;
      const jobId = newId('job');

      const created: MockCandidate = {
        ...structuredClone(base),
        id: newCid,
        seq: nextSeq,
        label: String(b.label || `v${nextSeq} fine-tune`),
        status: 'ready',
        qa_verdict: 'pass',
        effective_qa_verdict: 'pass',
        qa: { verdict: 'pass', issues: [] },
        recipe: nextRecipe,
        thumbSha: fx.stickerV2.sha256,
        gif240Sha: fx.stickerV2.sha256,
        gif480Sha: fx.stickerV2.sha256,
        created_at: Date.now(),
        updated_at: Date.now(),
      };
      candidates.set(newCid, created);
      jobs.set(jobId, {
        id: jobId,
        project_id: base.project_id,
        batch_id: null,
        slot_id: base.slot_id,
        candidate_id: newCid,
        kind: 'assemble',
        lane: 'cpu',
        state: 'succeeded',
        progress: 1,
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      pushEvent('job.succeeded', base.project_id, jobId, {
        job_id: jobId,
        slot_id: base.slot_id,
        candidate_id: newCid,
        seq: nextSeq,
        kind: 'assemble',
      });
      return ok(
        {
          candidate_id: newCid,
          seq: nextSeq,
          job_ids: [jobId],
          candidate: formatCandidate(created),
        },
        201,
      );
    }

    if ((m = /^\/api\/candidates\/([^/]+)$/.exec(pathname)) && method === 'DELETE') {
      const c = candidates.get(m[1]);
      if (!c) return err(404, 'NOT_FOUND', `Candidate not found: ${m[1]}`);
      const s = slots.get(c.slot_id);
      candidates.delete(c.id);
      let nextChampId: string | null = s?.champion_id ?? null;
      if (s && s.champion_id === c.id) {
        const replacement = [...candidates.values()]
          .filter((other) => other.slot_id === s.id && other.status === 'ready')
          .sort((a, b) => b.seq - a.seq)[0];
        nextChampId = replacement?.id ?? null;
        s.champion_id = nextChampId;
      }
      if (s) {
        pushEvent('slot.updated', s.project_id, s.id, {
          slot_id: s.id,
          deleted_candidate_id: c.id,
          champion_id: nextChampId,
        });
      }
      return ok({
        deleted: true,
        candidate_id: c.id,
        slot_id: c.slot_id,
        champion_id: nextChampId,
      });
    }

    if ((m = /^\/api\/candidates\/([^/]+)\/(keyframes\/select|quick-fix|audit|reject)$/.exec(pathname)) && method === 'POST') {
      const c = candidates.get(m[1]);
      if (!c) return err(404, 'NOT_FOUND', `Candidate not found: ${m[1]}`);
      const action = m[2];
      if (action === 'keyframes/select') {
        c.status = 'ready';
        c.gate = null;
        const s = slots.get(c.slot_id);
        if (s) {
          s.status = 'ready';
          if (!s.champion_id) s.champion_id = c.id;
        }
        return ok({ candidate_id: c.id, status: 'ready' });
      }
      if (action === 'reject') {
        c.status = 'rejected';
        return ok({ candidate_id: c.id, status: 'rejected' });
      }
      if (action === 'audit') {
        return ok({ candidate_id: c.id, qa: c.qa });
      }
      return ok({ candidate_id: c.id, job_id: newId('job') }, 202);
    }

    if ((m = /^\/api\/projects\/([^/]+)\/quick-fix-qa$/.exec(pathname)) && method === 'POST') {
      return ok({ project_id: m[1], queued: 1 });
    }

    // ── Version PK ──
    if ((m = /^\/api\/projects\/([^/]+)\/arena\/queue$/.exec(pathname)) && method === 'GET') {
      const pid = m[1];
      const queue: Array<Record<string, unknown>> = [];
      for (const s of [...slots.values()].filter((x) => x.project_id === pid).sort((a, b) => a.ordinal - b.ordinal)) {
        const ready = [...candidates.values()]
          .filter((c) => c.slot_id === s.id && c.status === 'ready')
          .sort((a, b) => b.seq - a.seq);
        if (ready.length >= 2) {
          const champ = s.champion_id ? ready.find((c) => c.id === s.champion_id) ?? ready[0] : ready[0];
          const challenger = ready.find((c) => c.id !== champ.id) ?? ready[1];
          queue.push({
            slot_id: s.id,
            canon_key: s.canon_key,
            caption: s.caption,
            priority: 1,
            reason: 'fresh_challenger',
            a_id: champ.id,
            b_id: challenger.id,
          });
        }
      }
      return ok({ queue });
    }

    if ((m = /^\/api\/slots\/([^/]+)\/candidates$/.exec(pathname)) && method === 'GET') {
      const s = slots.get(m[1]);
      if (!s) return err(404, 'NOT_FOUND', `Slot not found: ${m[1]}`);
      const list = [...candidates.values()]
        .filter((c) => c.slot_id === s.id)
        .sort((a, b) => b.seq - a.seq)
        .map(formatCandidate);
      return ok({ candidates: list });
    }

    if ((m = /^\/api\/slots\/([^/]+)\/pk$/.exec(pathname)) && method === 'POST') {
      const s = slots.get(m[1]);
      if (!s) return err(404, 'NOT_FOUND', `Slot not found: ${m[1]}`);
      const contenders: string[] = Array.isArray(b.contenders) ? b.contenders.map(String) : [];
      if (contenders.length < 2) return err(400, 'BAD_REQUEST', 'At least 2 contenders required');
      const verdict = (b.verdict || 'win') as 'win' | 'tie' | 'all_bad';
      const winnerId = verdict === 'win' ? String(b.winner_id || contenders[0]) : null;
      const prevChamp = s.champion_id;
      const prevElos: Record<string, number> = {};
      const newElos: Record<string, number> = {};
      for (const cid of contenders) {
        const c = candidates.get(cid);
        if (!c) return err(404, 'NOT_FOUND', `Candidate not found: ${cid}`);
        prevElos[cid] = c.elo;
        if (verdict === 'win') {
          c.elo = cid === winnerId ? c.elo + 16 : c.elo - 16;
          if (cid === winnerId) c.pk_wins += 1;
          else c.pk_losses += 1;
        }
        newElos[cid] = c.elo;
      }
      const winnerCand = winnerId ? candidates.get(winnerId) : undefined;
      if (b.promote && winnerCand && winnerCand.effective_qa_verdict === 'fail' && !b.override_qa) {
        return err(422, 'QA_FAIL_GUARD', 'Winner fails QA; pass override_qa: true to confirm promotion');
      }
      if (b.promote && winnerId) {
        s.champion_id = winnerId;
      }
      s.rev += 1;
      const matchId = newId('pk');
      pkMatches.set(matchId, {
        id: matchId,
        project_id: s.project_id,
        slot_id: s.id,
        contenders,
        winner_id: winnerId,
        prev_champ_id: prevChamp,
        prev_elos: prevElos,
        verdict,
        undone: false,
        created_at: Date.now(),
      });
      pushEvent('slot.pk_verdict', s.project_id, s.id, {
        slot_id: s.id,
        match_id: matchId,
        champion_id: s.champion_id,
        slot_rev: s.rev,
      });
      return ok({
        match_id: matchId,
        slot_rev: s.rev,
        champion_id: s.champion_id,
        elos: newElos,
        resolved_comment_ids: [],
      });
    }

    if ((m = /^\/api\/pk\/([^/]+)\/undo$/.exec(pathname)) && method === 'POST') {
      const match = pkMatches.get(m[1]);
      if (!match) return err(404, 'NOT_FOUND', `PK match not found: ${m[1]}`);
      if (match.undone) return err(409, 'UNDO_SUPERSEDED', 'Already undone');
      const s = slots.get(match.slot_id);
      if (!s) return err(404, 'NOT_FOUND', 'Slot missing');
      for (const [cid, elo] of Object.entries(match.prev_elos)) {
        const c = candidates.get(cid);
        if (c) c.elo = elo;
      }
      s.champion_id = match.prev_champ_id;
      s.rev += 1;
      match.undone = true;
      pushEvent('slot.pk_undone', s.project_id, s.id, { slot_id: s.id, champion_id: s.champion_id, slot_rev: s.rev });
      return ok({
        match_id: match.id,
        slot_id: s.id,
        slot_rev: s.rev,
        champion_id: s.champion_id,
        restored_comments: 0,
      });
    }

    if ((m = /^\/api\/slots\/([^/]+)\/promote$/.exec(pathname)) && method === 'POST') {
      const s = slots.get(m[1]);
      if (!s) return err(404, 'NOT_FOUND', `Slot not found: ${m[1]}`);
      const cid = String(b.candidate_id || '');
      const cand = candidates.get(cid);
      if (!cand) return err(404, 'NOT_FOUND', `Candidate not found: ${cid}`);
      if (cand.effective_qa_verdict === 'fail' && !b.override_qa) {
        return err(422, 'QA_FAIL_GUARD', 'Candidate fails QA; pass override_qa: true to promote');
      }
      const prevChamp = s.champion_id;
      s.champion_id = cid;
      s.rev += 1;
      if (prevChamp && prevChamp !== cid) {
        const matchId = newId('pk');
        pkMatches.set(matchId, {
          id: matchId,
          project_id: s.project_id,
          slot_id: s.id,
          contenders: [cid],
          winner_id: cid,
          prev_champ_id: prevChamp,
          prev_elos: {},
          verdict: 'win',
          undone: false,
          created_at: Date.now(),
        });
      }
      pushEvent('slot.promoted', s.project_id, s.id, { slot_id: s.id, champion_id: cid, slot_rev: s.rev });
      return ok({ slot_id: s.id, champion_id: cid, slot_rev: s.rev });
    }

    // ── 05 Comments & Handoff Brief ──
    if ((m = /^\/api\/slots\/([^/]+)\/comments$/.exec(pathname))) {
      const s = slots.get(m[1]);
      if (!s) return err(404, 'NOT_FOUND', `Slot not found: ${m[1]}`);
      if (method === 'GET') {
        const list = [...comments.values()]
          .filter((cm) => cm.slot_id === s.id)
          .sort((a, b) => b.created_at - a.created_at);
        return ok({ comments: list });
      }
      if (method === 'POST') {
        const id = newId('cmt');
        const created: MockComment = {
          id,
          project_id: s.project_id,
          slot_id: s.id,
          candidate_id: b.candidate_id ? String(b.candidate_id) : s.champion_id,
          author: String(b.author || 'user'),
          chips: Array.isArray(b.chips) ? b.chips.map(String) : [],
          text: String(b.text || ''),
          status: 'open',
          created_at: Date.now(),
          updated_at: Date.now(),
        };
        comments.set(id, created);
        pushEvent('comment.created', s.project_id, id, { comment_id: id, slot_id: s.id });
        return ok(created, 201);
      }
    }

    if ((m = /^\/api\/projects\/([^/]+)\/comments\/mark-in-progress$/.exec(pathname)) && method === 'POST') {
      const ids = Array.isArray(b.comment_ids) ? b.comment_ids.map(String) : [];
      let updated = 0;
      const slotIds = new Set<string>();
      for (const id of ids) {
        const cm = comments.get(id);
        if (cm && cm.project_id === m[1] && cm.status === 'open') {
          cm.status = 'planned';
          cm.updated_at = Date.now();
          updated += 1;
          slotIds.add(cm.slot_id);
        }
      }
      return ok({ updated_count: updated, slot_ids: [...slotIds], status: 'planned' });
    }

    if ((m = /^\/api\/comments\/([^/]+)$/.exec(pathname)) && method === 'DELETE') {
      const existing = comments.get(m[1]);
      if (!existing) return err(404, 'NOT_FOUND', `Comment not found: ${m[1]}`);
      comments.delete(m[1]);
      pushEvent('comment.deleted', existing.project_id, existing.id, {
        comment_id: existing.id,
        slot_id: existing.slot_id,
      });
      return ok({ deleted: true, comment_id: existing.id });
    }

    if ((m = /^\/api\/projects\/([^/]+)\/agent-handoff-brief$/.exec(pathname)) && method === 'POST') {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      const slotIds = Array.isArray(b.slot_ids) ? [...new Set(b.slot_ids.map(String))] : [];
      const extraNote = typeof b.extra_note === 'string' ? b.extra_note.trim().slice(0, 4000) : '';
      const targetSlots = slotIds.length
        ? slotIds
            .map((id) => slots.get(id))
            .filter((s): s is MockSlot => Boolean(s && s.project_id === p.id))
            .sort((a, c) => a.ordinal - c.ordinal)
        : [...slots.values()]
            .filter((s) => s.project_id === p.id)
            .sort((a, c) => a.ordinal - c.ordinal);
      const items = targetSlots.map((s) => {
        const slotComments = [...comments.values()]
          .filter((cm) => cm.slot_id === s.id && cm.status === 'open')
          .map((cm) => ({ id: cm.id, text: cm.text, chips: cm.chips }));
        return {
          slot_id: s.id,
          ordinal: s.ordinal,
          caption: s.caption,
          meaning_word: s.meaning_word,
          comments: slotComments,
        };
      });
      const openComments = targetSlots.flatMap((s) =>
        [...comments.values()].filter((cm) => cm.slot_id === s.id && cm.status === 'open'),
      );
      const firstSlot = targetSlots[0];
      const title =
        targetSlots.length > 1
          ? `[${p.name}] 批量修改请求 (${targetSlots.length} 个表情 · ${openComments.length} 条评论)`
          : `[${p.name}] #${firstSlot?.ordinal ?? 1} ${firstSlot?.meaning_word || firstSlot?.caption || 'Sticker'} 修改请求`;
      const promptLines = [
        `# Sticker Foundry Handoff Brief — ${p.name}`,
        `- Project: ${p.name} (${p.id})`,
        `- Target Slots (${targetSlots.length}): ${targetSlots.map((s) => `#${s.ordinal} ${s.meaning_word || s.caption}`).join(', ') || 'none'}`,
      ];
      if (extraNote) {
        promptLines.push('', '## Global Revision Instructions', extraNote);
      }
      for (const it of items) {
        promptLines.push('', `### #${it.ordinal} ${it.meaning_word || it.caption || it.slot_id} (${it.slot_id})`);
        if (it.comments.length > 0) {
          for (const cm of it.comments) {
            promptLines.push(`- Comment (${it.slot_id}): ${cm.text}`);
          }
        } else {
          promptLines.push('- Open Comments (0): (follow global comment)');
        }
      }
      const prompt = promptLines.join('\n');
      return ok({
        project: { id: p.id, slug: p.slug, name: p.name },
        slot_count: targetSlots.length,
        comment_count: openComments.length,
        comment_ids: openComments.map((cm) => cm.id),
        items,
        title,
        prompt,
      });
    }

    // ── 06 Export ZIP & Albums ──
    if ((m = /^\/api\/projects\/([^/]+)\/designer$/.exec(pathname))) {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      const cur = designerProfiles.get(p.id) ?? {
        project_id: p.id,
        name: '',
        bio: '',
        avatar_id: null,
        rev: 0,
      };
      if (method === 'GET') return ok(cur);
      if (method === 'PUT') {
        const next: MockDesignerProfile = {
          ...cur,
          name: b.name !== undefined ? String(b.name) : cur.name,
          bio: b.bio !== undefined ? String(b.bio) : cur.bio,
          rev: cur.rev + 1,
        };
        designerProfiles.set(p.id, next);
        return ok(next);
      }
    }

    if ((m = /^\/api\/projects\/([^/]+)\/albums$/.exec(pathname))) {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      if (method === 'GET') {
        const pAlbums = [...albums.values()].filter((a) => a.project_id === p.id).map(formatAlbum);
        const used = new Set(pAlbums.flatMap((a) => a.slot_ids));
        const reserve = [...slots.values()].filter((s) => s.project_id === p.id && !used.has(s.id));
        return ok({ albums: pAlbums, reserve_pool: reserve });
      }
      if (method === 'POST') {
        const cap = Number(b.capacity) === 16 ? 16 : 24;
        const aid = `alb_${ulid().slice(-6).toLowerCase()}`;
        const created: MockAlbum = {
          id: aid,
          project_id: p.id,
          title: String(b.title || `${p.name} Album`),
          subtitle: String(b.subtitle || ''),
          description: String(b.description || ''),
          capacity: cap,
          rev: 1,
          meta: b.meta && typeof b.meta === 'object' ? { ...(b.meta as Record<string, unknown>) } : {},
          slot_ids: Array.isArray(b.slot_ids) ? b.slot_ids.map(String) : [],
          art: [],
          created_at: Date.now(),
          updated_at: Date.now(),
        };
        albums.set(aid, created);
        return ok(formatAlbum(created), 201);
      }
    }

    if ((m = /^\/api\/projects\/([^/]+)\/albums\/split$/.exec(pathname)) && method === 'POST') {
      const p = projects.get(m[1]);
      if (!p) return err(404, 'NOT_FOUND', `Project not found: ${m[1]}`);
      return ok({ albums: [...albums.values()].filter((a) => a.project_id === p.id).map(formatAlbum) });
    }

    if ((m = /^\/api\/albums\/([^/]+)$/.exec(pathname))) {
      const a = albums.get(m[1]);
      if (!a) return err(404, 'NOT_FOUND', `Album not found: ${m[1]}`);
      if (method === 'GET') return ok(formatAlbum(a));
      if (method === 'PATCH') {
        if (b.title !== undefined) a.title = String(b.title);
        if (b.subtitle !== undefined) a.subtitle = String(b.subtitle);
        if (b.description !== undefined) a.description = String(b.description);
        if (b.capacity !== undefined) {
          const nextCap = Number(b.capacity) === 16 ? 16 : 24;
          if (a.slot_ids.length > nextCap) {
            return err(409, 'ALBUM_OVER_CAPACITY', 'Album exceeds new capacity');
          }
          a.capacity = nextCap;
        }
        if (b.meta && typeof b.meta === 'object') {
          a.meta = { ...a.meta, ...(b.meta as Record<string, unknown>) };
        }
        a.rev += 1;
        a.updated_at = Date.now();
        return ok(formatAlbum(a));
      }
    }

    if ((m = /^\/api\/albums\/([^/]+)\/items$/.exec(pathname)) && method === 'PUT') {
      const a = albums.get(m[1]);
      if (!a) return err(404, 'NOT_FOUND', `Album not found: ${m[1]}`);
      let nextSlotIds: string[] = a.slot_ids;
      if (Array.isArray(b.items)) {
        nextSlotIds = [...(b.items as Array<{ position?: number; slot_id?: string }>)]
          .sort((x, y) => (Number(x.position) || 0) - (Number(y.position) || 0))
          .map((it) => String(it.slot_id || ''))
          .filter(Boolean);
      } else if (Array.isArray(b.slot_ids)) {
        nextSlotIds = b.slot_ids.map(String);
      }
      if (nextSlotIds.length > a.capacity) {
        return err(409, 'ALBUM_OVER_CAPACITY', 'Items exceed album capacity');
      }
      // Mirror real Studio: move assigned slots out of other albums.
      const assignedSet = new Set(nextSlotIds);
      for (const other of albums.values()) {
        if (other.id !== a.id) {
          other.slot_ids = other.slot_ids.filter((sid) => !assignedSet.has(sid));
        }
      }
      a.slot_ids = nextSlotIds;
      a.rev += 1;
      a.updated_at = Date.now();
      return ok({
        album_id: a.id,
        rev: a.rev,
        items: a.slot_ids.map((sid, idx) => ({ position: idx + 1, slot_id: sid })),
      });
    }

    if ((m = /^\/api\/albums\/([^/]+)\/copywrite$/.exec(pathname)) && method === 'POST') {
      const a = albums.get(m[1]);
      if (!a) return err(404, 'NOT_FOUND', `Album not found: ${m[1]}`);
      const jobId = newId('job');
      const result = {
        pack_name: ['团子日常', '软萌团子'],
        one_line_intro: ['软萌团子陪你开心聊天', '每日治愈团子动图'],
        detail_intro: ['手作暖白纸艺风团子猫日常动态表情，收录早安问候、收到加油与可爱摇摆，陪你元气畅聊每一天！'],
        reward_prompt: ['请团子吃一颗小鱼干吧', '投喂团子小零食'],
      };
      jobs.set(jobId, {
        id: jobId,
        project_id: a.project_id,
        batch_id: null,
        slot_id: null,
        candidate_id: null,
        kind: 'copywrite',
        lane: 'llm',
        state: 'succeeded',
        progress: 1,
        result,
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      pushEvent('job.succeeded', a.project_id, jobId, { job_id: jobId, kind: 'copywrite', album_id: a.id });
      return ok({ job_id: jobId }, 202);
    }

    if ((m = /^\/api\/albums\/([^/]+)\/foreign-note$/.exec(pathname)) && method === 'POST') {
      const a = albums.get(m[1]);
      if (!a) return err(404, 'NOT_FOUND', `Album not found: ${m[1]}`);
      return ok({ foreign_note: '' });
    }

    if ((m = /^\/api\/albums\/([^/]+)\/validation$/.exec(pathname)) && method === 'GET') {
      const a = albums.get(m[1]);
      if (!a) return err(404, 'NOT_FOUND', `Album not found: ${m[1]}`);
      const readyCount = a.slot_ids.filter((sid) => Boolean(slots.get(sid)?.champion_id)).length;
      const hasCopy = Boolean(
        String(a.meta.pack_name || '').trim() && String(a.meta.one_line_intro || '').trim(),
      );
      return ok({
        album_id: a.id,
        ready: readyCount > 0 && a.art.length === 6 && hasCopy,
        valid: readyCount > 0 && a.art.length === 6 && hasCopy,
        gifs_ok: readyCount > 0,
        gifs_passed: readyCount,
        gifs_total: a.capacity,
        art_ok: a.art.length === 6,
        art_ready: a.art.length,
        art_total: 6,
        meta_ok: hasCopy,
        errors: [],
        warnings: [],
      });
    }

    if ((m = /^\/api\/albums\/([^/]+)\/art$/.exec(pathname)) && method === 'GET') {
      const a = albums.get(m[1]);
      if (!a) return err(404, 'NOT_FOUND', `Album not found: ${m[1]}`);
      return ok({ art: formatAlbum(a).art });
    }

    if ((m = /^\/api\/albums\/([^/]+)\/art\/([^/]+)\/render$/.exec(pathname)) && method === 'POST') {
      const a = albums.get(m[1]);
      if (!a) return err(404, 'NOT_FOUND', `Album not found: ${m[1]}`);
      const role = m[2];
      const allArt = albums.get('alb_01')?.art ?? [];
      if (role === 'all') {
        a.art = [...allArt];
      } else {
        const match = allArt.find((ar) => ar.role === role);
        if (match && !a.art.some((ar) => ar.role === role)) {
          a.art = [...a.art, match];
        }
      }
      const jobId = newId('job');
      jobs.set(jobId, {
        id: jobId,
        project_id: a.project_id,
        batch_id: null,
        slot_id: null,
        candidate_id: null,
        kind: 'static_art',
        lane: 'cpu',
        state: 'succeeded',
        progress: 1,
        result: { album_id: a.id, role },
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      pushEvent('job.succeeded', a.project_id, jobId, { job_id: jobId, kind: 'static_art', album_id: a.id, role });
      return ok({ job_id: jobId }, 202);
    }

    if ((m = /^\/api\/albums\/([^/]+)\/guide\.md$/.exec(pathname)) && method === 'GET') {
      const a = albums.get(m[1]);
      if (!a) return err(404, 'NOT_FOUND', `Album not found: ${m[1]}`);
      return ok({
        album_id: a.id,
        markdown: `# ${a.title}\n\n${a.description}\n\n- Stickers: ${a.slot_ids.length}\n- Artwork: 6/6 ready\n`,
      });
    }

    if ((m = /^\/api\/projects\/([^/]+)\/exports$/.exec(pathname)) && method === 'GET') {
      const list = [...exportsMap.values()]
        .filter((e) => e.project_id === m![1])
        .sort((a, b) => b.created_at - a.created_at)
        .map(formatExport);
      return ok({ exports: list });
    }

    if (method === 'POST' && pathname === '/api/exports') {
      const pid = String(b.project_id || projectId);
      const expId = `exp_${ulid().slice(-6).toLowerCase()}`;
      const created: MockExport = {
        id: expId,
        project_id: pid,
        kind: String(b.kind || 'wechat_album'),
        state: 'ready',
        album_ids: Array.isArray(b.album_ids) ? b.album_ids.map(String) : ['alb_01'],
        filename: fx.exportZip.filename,
        zipBytes: fx.exportZip.bytes,
        sha256: fx.exportZip.sha256,
        progress: 1,
        created_at: Date.now(),
      };
      exportsMap.set(expId, created);
      const jobId = newId('job');
      pushEvent('export.ready', pid, expId, { export_id: expId, job_id: jobId });
      return ok({ export_id: expId, job_id: jobId, state: 'ready' }, 202);
    }

    if ((m = /^\/api\/exports\/([^/]+)$/.exec(pathname)) && method === 'GET') {
      const e = exportsMap.get(m[1]);
      if (!e) return err(404, 'NOT_FOUND', `Export not found: ${m[1]}`);
      return ok(formatExport(e));
    }

    return err(404, 'NOT_FOUND', `Mock route not implemented: ${method} ${pathname}`);
  }

  // ── StudioAdapter Auxiliary Methods ──

  const adapter: MockStudioAdapter = {
    mode: 'mock',
    schemaVersion: 2,
    defaultProjectId: projectId,

    dispatch,

    async readAssetFile(pid: string, sha256: string): Promise<StudioAssetBytes | null> {
      const hit = assetsByKey.get(`${pid}:${sha256}`);
      if (!hit) return null;
      return { bytes: hit.bytes, mime: hit.mime, sha256: hit.sha256, filename: hit.filename };
    },

    async ingestUploadedFile(pid: string, tempFilePath: string, kind: 'ref' | 'master'): Promise<IngestedAssetDto> {
      if (!projects.has(pid)) {
        throw Object.assign(new Error(`Project not found: ${pid}`), { status: 404, code: 'NOT_FOUND' });
      }
      const bytes = fs.readFileSync(tempFilePath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const isPng = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50;
      const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8;
      const mime = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : 'image/webp';
      const ext = isPng ? 'png' : isJpeg ? 'jpg' : 'webp';
      const width = isPng && bytes.length >= 24 ? bytes.readUInt32BE(16) : 240;
      const height = isPng && bytes.length >= 24 ? bytes.readUInt32BE(20) : 240;
      const fixture: MockAssetFixture = { bytes, sha256, mime, width, height, filename: `upload_${sha256.slice(0, 8)}.${ext}` };
      registerAsset(pid, fixture);
      return {
        id: `ast_${ulid().slice(-8).toLowerCase()}`,
        sha256,
        mime,
        bytes: bytes.length,
        width,
        height,
        url: mediaUrl(pid, sha256, kind),
      };
    },

    async resolveExportZip(exportId: string): Promise<StudioExportZip | null> {
      const e = exportsMap.get(exportId);
      if (!e || e.state !== 'ready') return null;
      return { export_id: e.id, filename: e.filename, bytes: e.zipBytes, sha256: e.sha256 };
    },

    async resolveSlotAttachment(pid: string, slotId: string, candidateId?: string): Promise<StudioAssetBytes | null> {
      const s = slots.get(slotId);
      if (!s || s.project_id !== pid) return null;
      const cid = candidateId ?? s.champion_id;
      const c = cid ? candidates.get(cid) : undefined;
      const sha = c?.gif240Sha ?? fx.stickerPass.sha256;
      const hit = assetsByKey.get(`${pid}:${sha}`) ?? fx.stickerPass;
      return { bytes: hit.bytes, mime: hit.mime, sha256: hit.sha256, filename: `slot_${slotId}.png` };
    },

    async resolveMasterAttachment(pid: string, targetRefId?: string): Promise<StudioAssetBytes | null> {
      const r = targetRefId
        ? refs.get(targetRefId)
        : [...refs.values()]
            .filter((item) => item.project_id === pid && item.role === 'style_ref')
            .sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at)[0] ??
          [...refs.values()]
            .filter((item) => item.project_id === pid && (item.role === 'master' || item.role === 'master_alt'))
            .sort((a, b) => b.locked - a.locked || b.created_at - a.created_at)[0];
      if (!r || r.project_id !== pid) return null;
      const hit = assetsByKey.get(`${pid}:${r.sha256}`) ?? fx.masterPrimary;
      return { bytes: hit.bytes, mime: hit.mime, sha256: hit.sha256, filename: `master_${r.id}.png` };
    },

    async resolveAlbumArtAttachment(pid: string, albumId: string, artRole: string): Promise<StudioAssetBytes | null> {
      const a = albums.get(albumId);
      if (!a || a.project_id !== pid) return null;
      const role = canonicalArtRole(artRole);
      const art = a.art.find((item) => item.role === role);
      if (!art) return null;
      const hit = assetsByKey.get(`${pid}:${art.sha256}`) ?? fx.staticArt[role] ?? fx.masterPrimary;
      return { bytes: hit.bytes, mime: hit.mime, sha256: hit.sha256, filename: `art_${albumId}_${role}.png` };
    },

    async resolveSlotBaseCandidate(pid: string, slotId: string, candidateId?: string): Promise<{ candidate_id: string | null; seq: number }> {
      const s = slots.get(slotId);
      if (!s || s.project_id !== pid) return { candidate_id: null, seq: 0 };
      const c = candidateId ? candidates.get(candidateId) : s.champion_id ? candidates.get(s.champion_id) : undefined;
      return c ? { candidate_id: c.id, seq: c.seq } : { candidate_id: null, seq: 0 };
    },

    async getEventsBounds(): Promise<{ min_seq: number; max_seq: number }> {
      return {
        min_seq: events.length ? events[0].seq : 0,
        max_seq: eventSeq,
      };
    },

    async queryEventsSince(sinceSeq: number, limit: number): Promise<StudioEventRow[]> {
      return events.filter((e) => e.seq > sinceSeq).slice(0, limit);
    },

    async queryActiveJobs(): Promise<StudioActiveJob[]> {
      return [...jobs.values()]
        .filter((j) => ['waiting', 'queued', 'running', 'gated'].includes(j.state))
        .map((j) => ({
          id: j.id,
          project_id: j.project_id,
          batch_id: j.batch_id,
          slot_id: j.slot_id,
          candidate_id: j.candidate_id,
          kind: j.kind,
          state: j.state,
          progress: j.progress,
        }));
    },

    async findSlotReplyCandidate(
      pid: string,
      slotId: string,
      baseSeq: number,
      sentAt: number,
    ): Promise<StudioCandidateReplyMatch | null> {
      const match = [...candidates.values()]
        .filter((c) => c.project_id === pid && c.slot_id === slotId && c.status === 'ready' && c.seq > baseSeq && c.created_at >= sentAt)
        .sort((a, b) => b.seq - a.seq)[0];
      if (!match) return null;
      return {
        candidate_id: match.id,
        seq: match.seq,
        label: match.label,
        created_at: match.created_at,
        preview_url: mediaUrl(pid, match.gif240Sha, 'gif240'),
      };
    },

    async findMasterReplyRef(pid: string, targetRefId: string | null, sentAt: number): Promise<StudioRefReplyMatch | null> {
      const match = [...refs.values()]
        .filter(
          (r) =>
            r.project_id === pid &&
            (r.role === 'master' || r.role === 'master_alt') &&
            (!targetRefId || r.id !== targetRefId) &&
            ((targetRefId && r.parent_ref_id === targetRefId) || r.created_at > sentAt),
        )
        .sort((a, b) => b.created_at - a.created_at)[0];
      if (!match) return null;
      return {
        ref_id: match.id,
        label: match.label,
        created_at: match.created_at,
        preview_url: mediaUrl(pid, match.sha256, 'master'),
      };
    },

    async findArtReply(pid: string, albumId: string, artRole: string, sentAt: number): Promise<StudioArtReplyMatch | null> {
      const a = albums.get(albumId);
      if (!a || a.project_id !== pid || a.updated_at <= sentAt) return null;
      const role = canonicalArtRole(artRole);
      const art = a.art.find((item) => item.role === role);
      if (!art) return null;
      return {
        updated_at: a.updated_at,
        preview_url: mediaUrl(pid, art.sha256, 'static_art'),
      };
    },

    async resolveSlotThreadCandidateState(
      pid: string,
      slotId: string,
      candidateId: string,
    ): Promise<AgentThreadResolution> {
      const s = slots.get(slotId);
      if (!s || s.project_id !== pid) return 'missing';
      const c = candidates.get(candidateId);
      if (!c || c.slot_id !== slotId || c.project_id !== pid) return 'missing';
      if (s.champion_id && s.champion_id === c.id) return 'adopted';
      if (c.status !== 'ready') return 'resolved';
      if (s.champion_id) {
        const champ = candidates.get(s.champion_id);
        if (champ && champ.seq >= c.seq) return 'resolved';
        for (const m of pkMatches.values()) {
          if (m.slot_id !== slotId || m.undone) continue;
          if (m.winner_id === s.champion_id && m.prev_champ_id === candidateId) {
            return 'resolved';
          }
          if (m.contenders.includes(candidateId) && m.contenders.includes(s.champion_id)) {
            return 'resolved';
          }
        }
      }
      return 'pending_adoption';
    },

    simulateAgentReply(opts) {
      const pid = opts.projectId ?? projectId;
      const scope = opts.scope ?? 'slot';
      if (scope === 'art') {
        const aid = opts.albumId ?? 'alb_01';
        const role = canonicalArtRole(opts.artRole ?? 'banner');
        const a = albums.get(aid);
        if (!a) throw new Error(`Album not found: ${aid}`);
        a.updated_at = Date.now() + 10;
        return { art_role: role };
      }
      if (scope === 'master') {
        const refId = `ref_agent_${ulid().slice(-6).toLowerCase()}`;
        registerAsset(pid, fx.masterAltB);
        refs.set(refId, {
          id: refId,
          project_id: pid,
          asset_id: `ast_${refId}`,
          sha256: fx.masterAltB.sha256,
          role: 'master_alt',
          locked: 0,
          epoch: 3,
          label: opts.label || 'Agent Refined Master',
          note: 'Refined per agent request',
          sort_order: refs.size + 1,
          parent_ref_id: opts.targetRefId ?? null,
          width: fx.masterAltB.width,
          height: fx.masterAltB.height,
          mime: fx.masterAltB.mime,
          bytes: fx.masterAltB.bytes.length,
          created_at: Date.now() + 10,
        });
        return { ref_id: refId };
      }

      const sid = opts.slotId ?? 'slot_02';
      const s = slots.get(sid);
      if (!s) throw new Error(`Slot not found: ${sid}`);
      const slotCands = [...candidates.values()].filter((c) => c.slot_id === sid);
      const nextSeq = Math.max(0, ...slotCands.map((c) => c.seq)) + 1;
      const cid = `cand_agent_${ulid().slice(-6).toLowerCase()}`;
      candidates.set(cid, {
        id: cid,
        project_id: pid,
        slot_id: sid,
        seq: nextSeq,
        label: opts.label || `v${nextSeq} agent fix`,
        status: 'ready',
        qa_verdict: 'pass',
        effective_qa_verdict: 'pass',
        qa_waived: false,
        qa: { verdict: 'pass', issues: [] },
        elo: 1505,
        pk_wins: 0,
        pk_losses: 0,
        batch_id: null,
        recipe: defaultRecipe(s.caption),
        thumbSha: fx.stickerV2.sha256,
        gif240Sha: fx.stickerV2.sha256,
        gif480Sha: fx.stickerV2.sha256,
        nocapSha: fx.nocap480.sha256,
        atlas480Sha: fx.atlas480.sha256,
        gate: null,
        created_at: Date.now() + 10,
        updated_at: Date.now() + 10,
      });
      return { candidate_id: cid, seq: nextSeq };
    },

    async close(): Promise<void> {
      /* in-memory only */
    },
  };

  return adapter;
}
