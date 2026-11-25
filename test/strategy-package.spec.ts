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
  draftChanged,
  readPackageContent,
} from '../src/strategy/strategy-package.rules.js';
import type { CurrentFact } from '../src/db/schema/facts.js';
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
  const content = buildPackageContent(answers, reviews(answers), new Map());
  answers.set('B1', { questionId: 'B1', revision: 1, state: 'empty', value: {} });
  expect(publishBlockers(answers, new Map(), new Map(), content)).toEqual([
    { code: 'BASICS_INCOMPLETE', question_id: 'B1' },
    ...strategySections
      .filter((s) => s.id !== 'basics')
      .map((s) => ({ code: 'SECTION_NOT_REVIEWED', section_id: s.id })),
    { code: 'NO_CHANGES' },
  ]);
});
it('no NO_CHANGES blocker without a latest version', () => {
  expect(
    publishBlockers(readyAnswers(), new Map(), new Map(), null).some(
      (b) => b.code === 'NO_CHANGES',
    ),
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
  const content = buildPackageContent(answers, records, new Map());
  expect(content.schema_version).toBe(2);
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
  expect(publishBlockers(answers, records, new Map(), null)).toEqual([]);
  const originalValue = answers.get('B1')?.value;
  if (!originalValue) throw new Error('Missing B1 value');
  originalValue.text = 'Changed after freezing';
  expect(content.sections[0]?.questions[0]?.value).toEqual({ text: 'B1' });
});
it('buildPackageContent throws if a section has no current review', () => {
  const answers = readyAnswers();
  expect(() => buildPackageContent(answers, new Map(), new Map())).toThrow();
  const records = reviews(answers);
  const a = answers.get('1.1');
  if (!a) throw new Error('Missing answer');
  answers.set('1.1', { ...a, revision: 2 });
  expect(() => buildPackageContent(answers, records, new Map())).toThrow();
});

const factA = '019a8f00-0000-7000-8000-000000000010';
const factB = '019a8f00-0000-7000-8000-000000000011';
function fact(id: string, status: CurrentFact['status'] = 'confirmed', revision = 2): CurrentFact {
  return {
    id,
    brandId: '019a8f00-0000-7000-8000-000000000008',
    evidenceId: null,
    status,
    revision,
    statement: 'Made locally',
    type: 'proof',
    source: 'user_statement',
    sourceLocator: null,
    publicUse: 'yes',
    condition: null,
    validFrom: null,
    validTo: null,
    supportLevel: 'stated',
    linkedFields: [],
    needsRecheck: false,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}
it('freezes only confirmed facts, sorted by id with their revisions', () => {
  const answers = readyAnswers();
  const content = buildPackageContent(
    answers,
    reviews(answers),
    new Map([
      [factB, fact(factB, 'confirmed', 4)],
      [factA, fact(factA)],
      ['unconfirmed', fact('unconfirmed', 'unconfirmed')],
      ['retired', fact('retired', 'retired')],
    ]),
  );
  expect(content.schema_version).toBe(2);
  expect(content.facts).toEqual(
    [fact(factA), fact(factB, 'confirmed', 4)].map((f) => ({
      fact_id: f.id,
      revision: f.revision,
      statement: f.statement,
      type: f.type,
      source: f.source,
      public_use: f.publicUse,
      condition: f.condition,
      valid_from: f.validFrom,
      valid_to: f.validTo,
      support_level: f.supportLevel,
      evidence_id: null,
      needs_recheck: false,
    })),
  );
});
it('reads v1 content with no facts', () => {
  const answers = readyAnswers();
  const content = buildPackageContent(answers, reviews(answers), new Map());
  expect(
    readPackageContent({ schema_version: 1, sections: content.sections, gaps: content.gaps }),
  ).toEqual({ sections: content.sections, gaps: content.gaps, facts: [] });
});
it.each(['unconfirmed', 'retired', 'missing'] as const)(
  'blocks an answered proof with a %s fact after section blockers',
  (status) => {
    const answers = readyAnswers();
    answers.set('4.3', {
      questionId: '4.3',
      revision: 1,
      state: 'answered',
      value: { 's4.rtb': [{ id: 'r', statement: 'Proof', fact_id: factA }] },
    });
    const facts = new Map(status === 'missing' ? [] : [[factA, fact(factA, status)]]);
    const blockers = publishBlockers(answers, new Map(), facts, null);
    expect(blockers).toEqual([
      ...strategySections
        .filter((s) => s.id !== 'basics')
        .map((s) => ({ code: 'SECTION_NOT_REVIEWED', section_id: s.id })),
      { code: 'UNSUPPORTED_CLAIM', question_id: '4.3', fact_id: factA },
    ]);
    answers.set('4.3', {
      questionId: '4.3',
      revision: 1,
      state: 'decide_later',
      value: { 's4.rtb': [{ id: 'r', fact_id: factA }] },
    });
    expect(publishBlockers(answers, reviews(answers), facts, null)).toEqual([]);
  },
);
it('orders unsupported claims by first appearance and de-duplicates within a question', () => {
  const answers = readyAnswers();
  answers.set('4.3', {
    questionId: '4.3',
    revision: 1,
    state: 'answered',
    value: { 's4.rtb': [factB, factA, factB].map((fact_id, i) => ({ id: String(i), fact_id })) },
  });
  expect(publishBlockers(answers, reviews(answers), new Map(), null)).toEqual(
    [factB, factA].map((fact_id) => ({ code: 'UNSUPPORTED_CLAIM', question_id: '4.3', fact_id })),
  );
});
it('compares confirmed fact revision maps for draft changes and NO_CHANGES', () => {
  const answers = readyAnswers();
  const records = reviews(answers);
  const empty = buildPackageContent(answers, records, new Map());
  const confirmed = new Map([[factA, fact(factA)]]);
  const latest = buildPackageContent(answers, records, confirmed);
  for (const [facts, previous, changed] of [
    [confirmed, empty, true],
    [new Map([[factA, fact(factA, 'confirmed', 3)]]), latest, true],
    [new Map([[factA, fact(factA, 'retired', 3)]]), latest, true],
    [new Map([[factA, fact(factA, 'unconfirmed')]]), empty, false],
    [confirmed, latest, false],
  ] as const) {
    expect(draftChanged(answers, facts, previous)).toBe(changed);
    expect(
      publishBlockers(answers, records, facts, previous).some((b) => b.code === 'NO_CHANGES'),
    ).toBe(!changed);
  }
  expect(draftChanged(answers, new Map(), null)).toBe(true);
});
