import type { sourceKinds, sourceStates } from './sources.rules.js';

export const usageDecisions = ['use_in_posts', 'reference_only', 'do_not_use'] as const;
export const peopleConsents = ['yes', 'no', 'unknown'] as const;

type SourceKind = (typeof sourceKinds)[number];

interface UsageChoice {
  decision: (typeof usageDecisions)[number];
  rightsConfirmed: boolean;
  peoplePresent: boolean | null;
  peopleConsent: (typeof peopleConsents)[number] | null;
}

interface UsageForRevision extends UsageChoice {
  brandId: string;
  fileId: string;
  sourceRevision: number;
}

interface RevisionForPosts {
  brandId: string;
  fileId: string;
  revision: number;
  currentRevision: number | null;
  kind: SourceKind;
  processingState: (typeof sourceStates)[number];
  archived: boolean;
  aiPeoplePresent: boolean | null;
}

export function requiresAiPeopleConsent(choice: UsageChoice, aiPeoplePresent: boolean | null) {
  return (
    choice.decision === 'use_in_posts' &&
    aiPeoplePresent === true &&
    choice.peoplePresent !== false &&
    choice.peopleConsent !== 'yes'
  );
}

export function validateUsageDecision(
  kind: SourceKind,
  choice: UsageChoice,
  aiPeoplePresent: boolean | null = null,
): string | undefined {
  if (choice.decision !== 'use_in_posts') return;
  if (!choice.rightsConfirmed) return 'Confirm usage rights before using this file in posts.';
  if (
    requiresAiPeopleConsent(choice, aiPeoplePresent) ||
    choice.peopleConsent === 'unknown' ||
    (choice.peopleConsent !== 'yes' &&
      (choice.peoplePresent === true || (kind === 'photo' && choice.peoplePresent === null)))
  ) {
    return 'Confirm consent or indicate that no people are present before using this file in posts.';
  }
}

/** Use the exact source revision with its owning file's current state and usage decision. */
export function isEligibleForPosts(
  revision: RevisionForPosts,
  decision: UsageForRevision | null | undefined,
): boolean {
  return (
    !revision.archived &&
    revision.processingState === 'stored' &&
    revision.revision === revision.currentRevision &&
    decision?.brandId === revision.brandId &&
    decision.fileId === revision.fileId &&
    decision.sourceRevision === revision.revision &&
    decision.decision === 'use_in_posts' &&
    validateUsageDecision(revision.kind, decision, revision.aiPeoplePresent) === undefined
  );
}
