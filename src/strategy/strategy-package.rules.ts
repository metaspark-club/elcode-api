import { strategySections } from './question-catalog.js';
import { factReferences } from './question-fields.js';
import type { CurrentFact } from '../db/schema/facts.js';
import { factSource } from '../knowledge/facts.response.js';
import type { PublicFactSource } from '../knowledge/facts.response.js';
import type { AnswerState, AnswerValue, Section } from './question-fields.js';

export const reviewableSectionIds = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'] as const;
export type ReviewableSectionId = (typeof reviewableSectionIds)[number];
export type SectionStatus = 'not_ready' | 'ready' | 'reviewed' | 'reviewed_with_gaps';
export type AnswerRevisions = Record<string, number>;
export interface CurrentAnswer {
  questionId: string;
  revision: number;
  state: AnswerState;
  value: AnswerValue;
}
export interface ReviewRecord {
  id: string;
  sectionId: string;
  answerRevisions: AnswerRevisions;
  withGaps: boolean;
  createdAt: Date;
}
export type PublishBlocker =
  | { code: 'BASICS_INCOMPLETE'; question_id: string }
  | { code: 'SECTION_NOT_REVIEWED'; section_id: string }
  | { code: 'UNSUPPORTED_CLAIM'; question_id: string; fact_id: string }
  | { code: 'NO_CHANGES' };
export interface PackageContentV1 {
  schema_version: 1;
  sections: Array<{
    section_id: string;
    review: { review_id: string; reviewed_at: string; with_gaps: boolean } | null;
    questions: Array<{
      question_id: string;
      revision: number;
      state: AnswerState;
      value: AnswerValue;
    }>;
  }>;
  gaps: string[];
}
export interface FrozenFact {
  fact_id: string;
  revision: number;
  statement: string;
  type: CurrentFact['type'];
  source: PublicFactSource;
  public_use: CurrentFact['publicUse'];
  condition: string | null;
  valid_from: string | null;
  valid_to: string | null;
  support_level: CurrentFact['supportLevel'];
  evidence_id: string | null;
  needs_recheck: boolean;
}
export interface PackageContent {
  schema_version: 2;
  sections: PackageContentV1['sections'];
  gaps: string[];
  facts: FrozenFact[];
}
export type StoredPackageContent = PackageContentV1 | PackageContent;
export interface VersionContent {
  sections: PackageContent['sections'];
  gaps: string[];
  facts: FrozenFact[];
}
export function readPackageContent(stored: StoredPackageContent): VersionContent {
  return {
    sections: stored.sections,
    gaps: stored.gaps,
    facts: stored.schema_version === 1 ? [] : stored.facts,
  };
}
export function freezeFacts(facts: readonly CurrentFact[]): FrozenFact[] {
  return facts
    .filter((fact) => fact.status === 'confirmed')
    .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((fact) => ({
      fact_id: fact.id,
      revision: fact.revision,
      statement: fact.statement,
      type: fact.type,
      source: factSource(fact),
      public_use: fact.publicUse,
      condition: fact.condition,
      valid_from: fact.validFrom,
      valid_to: fact.validTo,
      support_level: fact.supportLevel,
      evidence_id: fact.evidenceId,
      needs_recheck: fact.needsRecheck,
    }));
}
export function confirmedFactRevisions(
  facts: ReadonlyMap<string, CurrentFact>,
): Record<string, number> {
  return Object.fromEntries(
    [...facts.values()].filter((f) => f.status === 'confirmed').map((f) => [f.id, f.revision]),
  );
}
export function versionFactRevisions(content: VersionContent): Record<string, number> {
  return Object.fromEntries(content.facts.map((f) => [f.fact_id, f.revision]));
}
export function unsupportedClaims(
  answers: ReadonlyMap<string, CurrentAnswer>,
  facts: ReadonlyMap<string, CurrentFact>,
): Array<{ question_id: string; fact_id: string }> {
  return strategySections.flatMap((section) =>
    section.questions.flatMap((question) => {
      const answer = answers.get(question.id);
      return answer?.state === 'answered'
        ? factReferences(question, answer.value)
            .filter((id) => facts.get(id)?.status !== 'confirmed')
            .map((id) => ({ question_id: question.id, fact_id: id }))
        : [];
    }),
  );
}
export function draftChanged(
  answers: ReadonlyMap<string, CurrentAnswer>,
  facts: ReadonlyMap<string, CurrentFact>,
  latest: VersionContent | null,
): boolean {
  return (
    latest === null ||
    !sameRevisions(allRevisions(answers), versionRevisions(latest)) ||
    !sameRevisions(confirmedFactRevisions(facts), versionFactRevisions(latest))
  );
}

/** Every catalog question's current answer; never-saved ones as revision 0, 'empty', {}. */
export function currentAnswers(rows: readonly CurrentAnswer[]): Map<string, CurrentAnswer> {
  const saved = new Map(rows.map((row) => [row.questionId, row]));
  return new Map(
    strategySections.flatMap((section) =>
      section.questions.map((question) => [
        question.id,
        saved.get(question.id) ?? {
          questionId: question.id,
          revision: 0,
          state: 'empty',
          value: {},
        },
      ]),
    ),
  );
}
export function findReviewableSection(sectionId: string): Section | undefined {
  return strategySections.find(
    (s) => s.id === sectionId && reviewableSectionIds.some((id) => id === s.id),
  );
}
export function sectionRevisions(
  section: Section,
  answers: ReadonlyMap<string, CurrentAnswer>,
): AnswerRevisions {
  return Object.fromEntries(section.questions.map((q) => [q.id, answers.get(q.id)?.revision ?? 0]));
}
export function allRevisions(answers: ReadonlyMap<string, CurrentAnswer>): AnswerRevisions {
  return Object.fromEntries(
    strategySections.flatMap((section) => Object.entries(sectionRevisions(section, answers))),
  );
}
export function isSectionReady(
  section: Section,
  answers: ReadonlyMap<string, CurrentAnswer>,
): boolean {
  return section.questions.every((q) => {
    const state = answers.get(q.id)?.state;
    return state === 'answered' || state === 'decide_later';
  });
}
export function sectionHasGaps(
  section: Section,
  answers: ReadonlyMap<string, CurrentAnswer>,
): boolean {
  return section.questions.some((q) => answers.get(q.id)?.state === 'decide_later');
}
export function sameRevisions(a: AnswerRevisions, b: AnswerRevisions): boolean {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([id, n]) => Object.hasOwn(b, id) && b[id] === n)
  );
}
export function isReviewCurrent(
  section: Section,
  answers: ReadonlyMap<string, CurrentAnswer>,
  review: ReviewRecord | undefined,
): boolean {
  return (
    review !== undefined &&
    sameRevisions(review.answerRevisions, sectionRevisions(section, answers))
  );
}
export function sectionStatus(
  section: Section,
  answers: ReadonlyMap<string, CurrentAnswer>,
  review: ReviewRecord | undefined,
): SectionStatus {
  if (isReviewCurrent(section, answers, review))
    return review?.withGaps ? 'reviewed_with_gaps' : 'reviewed';
  return isSectionReady(section, answers) ? 'ready' : 'not_ready';
}
export function versionRevisions(content: VersionContent): AnswerRevisions {
  return Object.fromEntries(
    content.sections.flatMap((s) => s.questions.map((q) => [q.question_id, q.revision])),
  );
}
export function publishBlockers(
  answers: ReadonlyMap<string, CurrentAnswer>,
  reviews: ReadonlyMap<string, ReviewRecord>,
  facts: ReadonlyMap<string, CurrentFact>,
  latest: VersionContent | null,
): PublishBlocker[] {
  const blockers: PublishBlocker[] = [];
  for (const section of strategySections) {
    if (section.id === 'basics') {
      for (const q of section.questions) {
        const state = answers.get(q.id)?.state;
        if (state !== 'answered' && state !== 'decide_later')
          blockers.push({ code: 'BASICS_INCOMPLETE', question_id: q.id });
      }
    } else if (!isReviewCurrent(section, answers, reviews.get(section.id))) {
      blockers.push({ code: 'SECTION_NOT_REVIEWED', section_id: section.id });
    }
  }
  blockers.push(
    ...unsupportedClaims(answers, facts).map((claim) => ({
      code: 'UNSUPPORTED_CLAIM' as const,
      ...claim,
    })),
  );
  if (latest && !draftChanged(answers, facts, latest)) blockers.push({ code: 'NO_CHANGES' });
  return blockers;
}
export function buildPackageContent(
  answers: ReadonlyMap<string, CurrentAnswer>,
  reviews: ReadonlyMap<string, ReviewRecord>,
  facts: ReadonlyMap<string, CurrentFact>,
): PackageContent {
  for (const section of strategySections) {
    if (section.id !== 'basics' && !isReviewCurrent(section, answers, reviews.get(section.id)))
      throw new Error('Section has no current review');
  }
  return buildDraftPackageContent(answers, reviews, facts);
}

/** The package as it would be published now; sections without a current review get none. */
export function buildDraftPackageContent(
  answers: ReadonlyMap<string, CurrentAnswer>,
  reviews: ReadonlyMap<string, ReviewRecord>,
  facts: ReadonlyMap<string, CurrentFact>,
): PackageContent {
  const gaps: string[] = [];
  const sections = strategySections.map((section) => {
    const review = reviews.get(section.id);
    return {
      section_id: section.id,
      review:
        section.id !== 'basics' && review && isReviewCurrent(section, answers, review)
          ? {
              review_id: review.id,
              reviewed_at: review.createdAt.toISOString(),
              with_gaps: review.withGaps,
            }
          : null,
      questions: section.questions.map((q) => {
        const answer = answers.get(q.id);
        if (!answer) throw new Error('Missing current answer');
        if (answer.state === 'decide_later') gaps.push(q.id);
        return {
          question_id: q.id,
          revision: answer.revision,
          state: answer.state,
          value: structuredClone(answer.value),
        };
      }),
    };
  });
  return { schema_version: 2, sections, gaps, facts: freezeFacts([...facts.values()]) };
}
