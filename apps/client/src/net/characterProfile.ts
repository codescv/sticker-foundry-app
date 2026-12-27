import type { CharacterRef, MasterStudioState, ProjectSummary } from './types';

export type EdgeRimMode = 'soft_auto' | 'dark_ink';

export interface CharacterProfileDraft {
  characterName: string;
  appearance: string;
  styleRules: string;
  traits: string;
  avoid: string;
  edgeRim: EdgeRimMode;
}

export interface DerivedCharacterProfile extends CharacterProfileDraft {
  hasSavedProfile: boolean;
  summaryLine: string;
}

const GENERIC_PROJECT_NAME_RE = /^(?:test|demo|tmp|temp|untitled|new|pack|project)\d*$/i;

export function isGenericProjectName(raw?: string | null): boolean {
  const s = String(raw ?? '').trim();
  if (!s) return true;
  return GENERIC_PROJECT_NAME_RE.test(s);
}

export function formatArtStyleSummary(
  artStyle?: NonNullable<MasterStudioState['ideation']>['art_style'] | null,
): string {
  if (!artStyle) return '';
  const parts: string[] = [];
  const name = String(artStyle.name ?? '').trim();
  const desc = String(artStyle.description ?? '').trim();
  const line = String(artStyle.line ?? '').trim();
  const shading = String(artStyle.shading ?? '').trim();
  if (name && desc) {
    parts.push(desc.includes(name) ? desc : `${name}：${desc}`);
  } else if (desc) {
    parts.push(desc);
  } else if (name) {
    parts.push(name);
  }
  if (line && !parts.some((p) => p.includes(line))) parts.push(line);
  if (shading && !parts.some((p) => p.includes(shading))) parts.push(shading);
  return parts.join('；').trim();
}

export function deriveCharacterProfile(
  project?: ProjectSummary | null,
  masterStudio?: MasterStudioState | null,
  lockedMaster?: CharacterRef | null,
): DerivedCharacterProfile {
  const rawCharName = String(project?.character_name ?? '').trim();
  const rawProjName = String(project?.name ?? '').trim();
  const characterName = !isGenericProjectName(rawCharName)
    ? rawCharName
    : !isGenericProjectName(rawProjName)
      ? rawProjName
      : '';

  const bible = String(project?.character_bible ?? '').trim();
  const briefPersona = String(masterStudio?.brief?.persona ?? '').trim();
  const briefAnchors = String(masterStudio?.brief?.anchors ?? '').trim();
  const masterNote = String(lockedMaster?.note ?? '').trim();

  let appearance = bible;
  if (!appearance) {
    const bits: string[] = [];
    if (briefPersona) bits.push(briefPersona);
    if (briefAnchors && !briefPersona.includes(briefAnchors)) bits.push(briefAnchors);
    appearance = bits.join('；');
  }
  if (!appearance && masterNote) {
    appearance = masterNote;
  }

  const promptRules = String(project?.prompt_rules ?? '').trim();
  const styleRules = promptRules || formatArtStyleSummary(masterStudio?.ideation?.art_style);
  const traits = String(masterStudio?.brief?.traits ?? '').trim();
  const avoid = String(masterStudio?.brief?.avoid ?? '').trim();

  const rawInkMix = project?.settings?.ink_rim?.mix;
  const edgeRim: EdgeRimMode =
    typeof rawInkMix === 'number' && Number.isFinite(rawInkMix) && rawInkMix <= 0.01
      ? 'soft_auto'
      : 'dark_ink';

  const hasSavedProfile = Boolean(characterName || appearance || styleRules || traits || avoid);
  const rawSummary = [appearance, styleRules, traits].filter(Boolean).join(' · ');
  const summaryLine = rawSummary.length > 88 ? `${rawSummary.slice(0, 87)}…` : rawSummary;

  return {
    characterName,
    appearance,
    styleRules,
    traits,
    avoid,
    edgeRim,
    hasSavedProfile,
    summaryLine,
  };
}

export function buildProjectPatchFromProfile(
  draft: CharacterProfileDraft,
  existingSettings?: ProjectSummary['settings'] | null,
): {
  character_name: string;
  character_bible: string;
  prompt_rules: string;
  settings: Record<string, unknown>;
} {
  const prevSettings = existingSettings && typeof existingSettings === 'object' ? existingSettings : {};
  const prevInkRim =
    prevSettings.ink_rim && typeof prevSettings.ink_rim === 'object' ? prevSettings.ink_rim : {};

  return {
    character_name: draft.characterName.trim().slice(0, 60),
    character_bible: draft.appearance.trim().slice(0, 2000),
    prompt_rules: draft.styleRules.trim().slice(0, 2000),
    settings: {
      ...prevSettings,
      ink_rim: {
        color: typeof prevInkRim.color === 'string' && prevInkRim.color ? prevInkRim.color : '#381D15',
        protect_vivid: typeof prevInkRim.protect_vivid === 'boolean' ? prevInkRim.protect_vivid : true,
        mix: draft.edgeRim === 'soft_auto' ? 0 : 0.75,
      },
    },
  };
}

export function buildMasterStudioPayloadFromProfile(
  draft: CharacterProfileDraft,
  masterStudio?: MasterStudioState | null,
): Record<string, unknown> {
  const prevBrief = masterStudio?.brief ?? {};
  const prevIdeation = masterStudio?.ideation ?? null;
  const prevArtStyle = prevIdeation?.art_style ?? null;
  const cleanAppearance = draft.appearance.trim().slice(0, 600);
  const cleanStyle = draft.styleRules.trim().slice(0, 800);
  const cleanTraits = draft.traits.trim().slice(0, 400);
  const cleanAvoid = draft.avoid.trim().slice(0, 400);

  const payload: Record<string, unknown> = {
    brief_rev: masterStudio?.brief_rev ?? 0,
    brief: {
      ...prevBrief,
      persona: cleanAppearance,
      anchors: cleanAppearance,
      traits: cleanTraits,
      avoid: cleanAvoid,
    },
  };

  const hadArtStyle = Boolean(
    prevArtStyle &&
      (prevArtStyle.name ||
        prevArtStyle.description ||
        prevArtStyle.line ||
        prevArtStyle.shading ||
        prevArtStyle.proportions),
  );
  if (cleanStyle || hadArtStyle) {
    payload.ideation_rev = masterStudio?.ideation_rev ?? 0;
    payload.ideation = {
      ...(prevIdeation ?? {}),
      art_style: {
        name: '',
        description: cleanStyle,
        line: '',
        palette: prevArtStyle?.palette ?? '',
        palette_hex: Array.isArray(prevArtStyle?.palette_hex) ? prevArtStyle.palette_hex : [],
        shading: '',
        proportions: '',
      },
      concepts: Array.isArray(prevIdeation?.concepts) ? prevIdeation.concepts : [],
      style_edited: Boolean(cleanStyle),
    };
  }

  return payload;
}
