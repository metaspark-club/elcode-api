import { strategyQuestions, strategySections } from '../src/strategy/question-catalog.js';
import type { Section } from '../src/strategy/question-fields.js';
import {
  allRevisions,
  buildPackageContent,
  currentAnswers,
  findReviewableSection,
  isReviewCurrent,
  publishBlockers,
  sameRevisions,
  sectionRevisions,
  sectionStatus,
  versionRevisions,
} from '../src/strategy/strategy-package.rules.js';
import type { CurrentAnswer, ReviewRecord } from '../src/strategy/strategy-package.rules.js';

const section = findReviewableSection('s1');
if (!section) throw new Error('Missing s1');
const s1: Section = section;
const readyAnswers = () =>
  currentAnswers(
    strategyQuestions.map((q) => ({
      questionId: q.id,
      revision: 1,
      state: 'answered',
      value: { text: q.id },
    })),
  );
function review(answers: ReadonlyMap<string, CurrentAnswer>, section: Section = s1): ReviewRecord {
  return {
    id: `review-${section.id}`,
    sectionId: section.id,
    answerRevisions: sectionRevisions(section, answers),
    withGaps: false,
    createdAt: new Date('2026-11-24T00:00:00.000Z'),
  };
}
function reviews(answers: ReadonlyMap<string, CurrentAnswer>) {
  return new Map(
    strategySections.filter((s) => s.id !== 'basics').map((s) => [s.id, review(answers, s)]),
  );
}

it.each(['empty', 'suggested', 'conflict'] as const)(
  'section status is not_ready while a question is %s',
  (state) => {
    const answers = readyAnswers();
    answers.set('1.1', { questionId: '1.1', revision: 1, state, value: {} });
    expect(sectionStatus(s1, answers, undefined)).toBe('not_ready');
    expect(sectionStatus(s1, currentAnswers([]), undefined)).toBe('not_ready');
  },
);
it('section status is ready when every question is answered or deferred', () => {
  const answers = readyAnswers();
  answers.set('1.1', { questionId: '1.1', revision: 1, state: 'decide_later', value: {} });
  expect(sectionStatus(s1, answers, undefined)).toBe('ready');
  expect(findReviewableSection('basics')).toBeUndefined();
  expect(findReviewableSection('s8')).toBeUndefined();
});
it('a review is current only when it pins exactly the current revisions', () => {
  const answers = readyAnswers();
  const record = review(answers);
  expect(isReviewCurrent(s1, answers, record)).toBe(true);
  const missing = { ...record.answerRevisions };
  delete missing['1.1'];
  for (const pins of [
    { ...record.answerRevisions, '1.1': 2 },
    missing,
    { ...record.answerRevisions, extra: 1 },
  ]) {
    expect(isReviewCurrent(s1, answers, { ...record, answerRevisions: pins })).toBe(false);
  }
  expect(sameRevisions({ a: 1 }, { b: 1 })).toBe(false);
});
it('a current review gives reviewed, or reviewed_with_gaps when it covered a deferral', () => {
  const answers = readyAnswers();
  expect(sectionStatus(s1, answers, review(answers))).toBe('reviewed');
  expect(sectionStatus(s1, answers, { ...review(answers), withGaps: true })).toBe(
    'reviewed_with_gaps',
  );
});
it('only the newest review counts', () => {
  const answers = readyAnswers();
  const older = review(answers);
  const newest = { ...older, answerRevisions: { ...older.answerRevisions, '1.1': 2 } };
  const latest = new Map([
    [s1.id, older],
    [s1.id, newest],
  ]);
  expect(sectionStatus(s1, answers, latest.get(s1.id))).toBe('ready');
});
it('publish blockers list incomplete basics, unreviewed sections and no changes, in order', () => {
  const answers = readyAnswers();
  const content = buildPackageContent(answers, reviews(answers));
  answers.set('B1', { questionId: 'B1', revision: 1, state: 'empty', value: {} });
  expect(publishBlockers(answers, new Map(), content)).toEqual([
    { code: 'BASICS_INCOMPLETE', question_id: 'B1' },
    ...strategySections
      .filter((s) => s.id !== 'basics')
      .map((s) => ({ code: 'SECTION_NOT_REVIEWED', section_id: s.id })),
    { code: 'NO_CHANGES' },
  ]);
});
it('no NO_CHANGES blocker without a latest version', () => {
  expect(
    publishBlockers(readyAnswers(), new Map(), null).some((b) => b.code === 'NO_CHANGES'),
  ).toBe(false);
  expect(allRevisions(currentAnswers([]))).toEqual(
    Object.fromEntries(strategyQuestions.map((q) => [q.id, 0])),
  );
});
it('buildPackageContent freezes every question, the reviews and the gaps in catalog order', () => {
  const answers = readyAnswers();
  for (const id of ['B2', '1.1'])
    answers.set(id, { questionId: id, revision: 2, state: 'decide_later', value: {} });
  const records = reviews(answers);
  const first = records.get('s1');
  if (!first) throw new Error('Missing review');
  records.set('s1', { ...first, withGaps: true });
  const content = buildPackageContent(answers, records);
  expect(content.schema_version).toBe(1);
  expect(content.sections.map((s) => s.section_id)).toEqual(strategySections.map((s) => s.id));
  expect(content.sections.flatMap((s) => s.questions)).toEqual(
    strategyQuestions.map((q) => {
      const a = answers.get(q.id);
      return { question_id: q.id, revision: a?.revision, state: a?.state, value: a?.value };
    }),
  );
  expect(content.sections[0]?.review).toBeNull();
  expect(content.sections[1]?.review).toEqual({
    review_id: first.id,
    reviewed_at: first.createdAt.toISOString(),
    with_gaps: true,
  });
  expect(content.gaps).toEqual(['B2', '1.1']);
  expect(versionRevisions(content)).toEqual(allRevisions(answers));
  expect(publishBlockers(answers, records, null)).toEqual([]);
  const originalValue = answers.get('B1')?.value;
  if (!originalValue) throw new Error('Missing B1 value');
  originalValue.text = 'Changed after freezing';
  expect(content.sections[0]?.questions[0]?.value).toEqual({ text: 'B1' });
});
it('buildPackageContent throws if a section has no current review', () => {
  const answers = readyAnswers();
  expect(() => buildPackageContent(answers, new Map())).toThrow();
  const records = reviews(answers);
  const a = answers.get('1.1');
  if (!a) throw new Error('Missing answer');
  answers.set('1.1', { ...a, revision: 2 });
  expect(() => buildPackageContent(answers, records)).toThrow();
});
