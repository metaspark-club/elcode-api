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
  freezeAssets,
  linkedFileIds,
  archivedAssets,
} from '../src/strategy/strategy-package.rules.js';
import type { CurrentFact } from '../src/db/schema/facts.js';
import type {
  CurrentAnswer,
  ReviewRecord,
  LinkedAsset,
} from '../src/strategy/strategy-package.rules.js';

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
  const content = buildPackageContent(answers, reviews(answers), new Map(), new Map());
  answers.set('B1', { questionId: 'B1', revision: 1, state: 'empty', value: {} });
  expect(publishBlockers(answers, new Map(), new Map(), new Map(), content)).toEqual([
    { code: 'BASICS_INCOMPLETE', question_id: 'B1' },
    ...strategySections
      .filter((s) => s.id !== 'basics')
      .map((s) => ({ code: 'SECTION_NOT_REVIEWED', section_id: s.id })),
    { code: 'NO_CHANGES' },
  ]);
});
it('no NO_CHANGES blocker without a latest version', () => {
  expect(
    publishBlockers(readyAnswers(), new Map(), new Map(), new Map(), null).some(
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
  const content = buildPackageContent(answers, records, new Map(), new Map());
  expect(content.schema_version).toBe(3);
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
  expect(publishBlockers(answers, records, new Map(), new Map(), null)).toEqual([]);
  const originalValue = answers.get('B1')?.value;
  if (!originalValue) throw new Error('Missing B1 value');
  originalValue.text = 'Changed after freezing';
  expect(content.sections[0]?.questions[0]?.value).toEqual({ text: 'B1' });
});
it('buildPackageContent throws if a section has no current review', () => {
  const answers = readyAnswers();
  expect(() => buildPackageContent(answers, new Map(), new Map(), new Map())).toThrow();
  const records = reviews(answers);
  const a = answers.get('1.1');
  if (!a) throw new Error('Missing answer');
  answers.set('1.1', { ...a, revision: 2 });
  expect(() => buildPackageContent(answers, records, new Map(), new Map())).toThrow();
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
    new Map(),
  );
  expect(content.schema_version).toBe(3);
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
  const content = buildPackageContent(answers, reviews(answers), new Map(), new Map());
  expect(
    readPackageContent({ schema_version: 1, sections: content.sections, gaps: content.gaps }),
  ).toEqual({ sections: content.sections, gaps: content.gaps, facts: [], assets: [] });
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
    const blockers = publishBlockers(answers, new Map(), facts, new Map(), null);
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
    expect(publishBlockers(answers, reviews(answers), facts, new Map(), null)).toEqual([]);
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
  expect(publishBlockers(answers, reviews(answers), new Map(), new Map(), null)).toEqual(
    [factB, factA].map((fact_id) => ({ code: 'UNSUPPORTED_CLAIM', question_id: '4.3', fact_id })),
  );
});
it('compares confirmed fact revision maps for draft changes and NO_CHANGES', () => {
  const answers = readyAnswers();
  const records = reviews(answers);
  const empty = buildPackageContent(answers, records, new Map(), new Map());
  const confirmed = new Map([[factA, fact(factA)]]);
  const latest = buildPackageContent(answers, records, confirmed, new Map());
  for (const [facts, previous, changed] of [
    [confirmed, empty, true],
    [new Map([[factA, fact(factA, 'confirmed', 3)]]), latest, true],
    [new Map([[factA, fact(factA, 'retired', 3)]]), latest, true],
    [new Map([[factA, fact(factA, 'unconfirmed')]]), empty, false],
    [confirmed, latest, false],
  ] as const) {
    expect(draftChanged(answers, facts, new Map(), previous)).toBe(changed);
    expect(
      publishBlockers(answers, records, facts, new Map(), previous).some(
        (b) => b.code === 'NO_CHANGES',
      ),
    ).toBe(!changed);
  }
  expect(draftChanged(answers, new Map(), new Map(), null)).toBe(true);
});

function asset(
  id: string,
  kind: 'photo' | 'font' = 'photo',
  revision = 1,
  archived = false,
): LinkedAsset {
  return {
    file: {
      id,
      brandId: factA,
      name: `${kind} file`,
      kind,
      archived,
      currentRevision: revision,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
    revision: {
      id: `revision-${id}`,
      brandId: factA,
      fileId: id,
      revision,
      originalFilename: 'original',
      mimeType: kind === 'photo' ? 'image/png' : 'font/ttf',
      sizeBytes: 12,
      sha256: 'a'.repeat(64),
      uploadKey: 'upload',
      s3Key: 'stored',
      processingState: 'stored',
      replacementText: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  };
}
it('freezes linked assets in id order with every public field and skips missing ids', () => {
  const assets = new Map([
    [factB, asset(factB, 'font', 2)],
    [factA, asset(factA)],
  ]);
  expect(freezeAssets(assets, [factB, 'missing', factA])).toEqual([
    {
      file_id: factA,
      revision: 1,
      kind: 'photo',
      name: 'photo file',
      mime_type: 'image/png',
      sha256: 'a'.repeat(64),
    },
    {
      file_id: factB,
      revision: 2,
      kind: 'font',
      name: 'font file',
      mime_type: 'font/ttf',
      sha256: 'a'.repeat(64),
    },
  ]);
  const invalid = asset(factA);
  invalid.file.kind = 'document';
  expect(() => freezeAssets(new Map([[factA, invalid]]), [factA])).toThrow();
});
it.each(['answered', 'empty', 'decide_later', 'suggested', 'conflict'] as const)(
  'freezes assets in %s answers, but only answered questions block on archived files',
  (state) => {
    const answers = readyAnswers();
    answers.set('6.2', {
      questionId: '6.2',
      revision: 1,
      state,
      value: {
        's6.logos': [factB, factA, factB, 'missing'].map((asset_id, i) => ({
          id: String(i),
          asset_id,
        })),
      },
    });
    const assets = new Map([
      [factA, asset(factA, 'photo', 1, true)],
      [factB, asset(factB)],
    ]);
    expect(linkedFileIds(answers)).toEqual([factA, factB, 'missing']);
    const expected = state === 'answered' ? [{ question_id: '6.2', file_id: factA }] : [];
    expect(archivedAssets(answers, assets)).toEqual(expected);
    expect(publishBlockers(answers, reviews(answers), new Map(), assets, null)).toEqual(
      expected.map((link) => ({ code: 'ASSET_ARCHIVED', ...link })),
    );
    expect(buildPackageContent(answers, reviews(answers), new Map(), assets).assets).toEqual(
      freezeAssets(assets, [factA, factB]),
    );
  },
);
it('detects a different linked asset revision, linking and unlinking without mutating a frozen version', () => {
  const answers = readyAnswers();
  const assets = new Map([[factA, asset(factA)]]);
  const unlinked = buildPackageContent(answers, reviews(answers), new Map(), assets);
  answers.set('6.2', {
    questionId: '6.2',
    revision: 1,
    state: 'answered',
    value: { 's6.logos': [{ id: 'logo', asset_id: factA }] },
  });
  expect(draftChanged(answers, new Map(), assets, unlinked)).toBe(true);
  const latest = buildPackageContent(answers, reviews(answers), new Map(), assets);
  expect(draftChanged(answers, new Map(), assets, latest)).toBe(false);
  assets.set(factA, asset(factA, 'photo', 2));
  expect(draftChanged(answers, new Map(), assets, latest)).toBe(true);
  expect(latest.assets[0]?.revision).toBe(1);
  answers.set('6.2', { questionId: '6.2', revision: 1, state: 'answered', value: {} });
  expect(draftChanged(answers, new Map(), assets, latest)).toBe(true);
});
it('reads schemas 1, 2 and 3 with the appropriate empty collections', () => {
  const content = buildPackageContent(
    readyAnswers(),
    reviews(readyAnswers()),
    new Map([[factA, fact(factA)]]),
    new Map(),
  );
  const { sections, gaps, facts } = content;
  expect(readPackageContent({ schema_version: 1, sections, gaps })).toEqual({
    sections,
    gaps,
    facts: [],
    assets: [],
  });
  expect(readPackageContent({ schema_version: 2, sections, gaps, facts })).toEqual({
    sections,
    gaps,
    facts,
    assets: [],
  });
  const withAsset = { ...content, assets: freezeAssets(new Map([[factA, asset(factA)]]), [factA]) };
  expect(readPackageContent(withAsset)).toEqual({
    sections,
    gaps,
    facts,
    assets: withAsset.assets,
  });
});
