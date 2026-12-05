import type { VersionContent } from '../strategy/strategy-package.rules.js';

/** Post states (architecture §7). MI-031 creates posts in `drafting`; caption work moves them on. */
export const postStates = [
  'drafting',
  'caption_approved',
  'design_editing',
  'final_review',
  'approved',
] as const;
export type PostState = (typeof postStates)[number];

/** Fixed in release 1 (D-12, D-33); returned with every brief, never stored. */
export const fixedBrief = {
  platform: 'instagram',
  format: 'instagram_static_4_5',
  language: 'en',
} as const;

/**
 * The package rows a brief points at (D-33). Each field holds a row `id` from the list
 * answered in that question of the brief's pinned package version.
 */
export const briefReferences = {
  objective_id: { questionId: '4.1', fieldKey: 's4.objectives' },
  segment_id: { questionId: '3.1', fieldKey: 's3.segments' },
  pillar_id: { questionId: '7.1', fieldKey: 's7.pillars' },
  campaign_id: { questionId: '7.2', fieldKey: 's7.campaigns' },
  cta_id: { questionId: '4.5', fieldKey: 's4.ctas' },
} as const;
export type BriefReferenceField = keyof typeof briefReferences;
export type BriefSelection = Record<BriefReferenceField, string | null>;

/** Captions (MI-033) need these; a draft brief may still lack them. */
export const requiredBriefFields = ['objective_id', 'segment_id', 'pillar_id'] as const;

const referenceFields = Object.keys(briefReferences) as BriefReferenceField[];

export function missingBriefFields(selection: BriefSelection): BriefReferenceField[] {
  return requiredBriefFields.filter((field) => selection[field] === null);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Row IDs of one referenced list in a published version; an answer marked Decide later has none. */
function versionRowIds(content: VersionContent, field: BriefReferenceField): Set<string> {
  const { questionId, fieldKey } = briefReferences[field];
  const ids = new Set<string>();
  for (const section of content.sections) {
    for (const question of section.questions) {
      if (question.question_id !== questionId || question.state === 'decide_later') continue;
      const rows = question.value[fieldKey];
      if (!Array.isArray(rows)) continue;
      for (const row of rows as unknown[]) {
        if (isRecord(row) && typeof row.id === 'string') ids.add(row.id);
      }
    }
  }
  return ids;
}

/** The chosen fields whose row ID is not in the version, in a stable order. */
export function unknownBriefReferences(
  selection: BriefSelection,
  content: VersionContent,
): BriefReferenceField[] {
  return referenceFields.filter((field) => {
    const id = selection[field];
    return id !== null && !versionRowIds(content, field).has(id);
  });
}
