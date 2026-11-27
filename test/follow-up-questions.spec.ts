import type {
  IngestionGenerateQuestionsInput,
  IngestionGenerateQuestionsOutput,
  IngestionGenerateQuestionsQuestion,
} from '@elcode-org/contracts';
import { chooseNextAction } from '../src/knowledge/dashboard-next-action.service.js';
import {
  brandSummary,
  checkFollowUpOutput,
  selectFollowUps,
  strategyGaps,
  wireGap,
} from '../src/knowledge/follow-up-question.rules.js';
import {
  buildDraftPackageContent,
  currentAnswers,
} from '../src/strategy/strategy-package.rules.js';

function question(field: string, text: string): IngestionGenerateQuestionsQuestion {
  return {
    field_keys: [field],
    text,
    answer_type: 'long',
    options: [],
    needed_for: 'Strategy',
    skippable: true,
  };
}

it('ranks empty and deferred catalog fields, skipping existing values and prior targets', () => {
  const answers = currentAnswers([
    {
      questionId: 'B1',
      revision: 1,
      state: 'answered',
      value: { 'p.name.display': 'Existing name' },
    },
    { questionId: 'B2', revision: 1, state: 'decide_later', value: {} },
    {
      questionId: 'B3',
      revision: 1,
      state: 'empty',
      value: { 'p.offer.items': [{ id: 'one', name: 'A partly entered offer' }] },
    },
  ]);
  const gaps = strategyGaps(answers, [
    { questionId: '1.1', fieldKeys: ['s1.category.name'], status: 'dismissed' },
  ]);
  expect(gaps).toHaveLength(10);
  expect(gaps[0]).toMatchObject({ questionId: 'B2', fieldKey: 'p.offer.oneliner' });
  expect(gaps.map(({ fieldKey }) => fieldKey)).not.toContain('p.offer.items');
  expect(gaps.map(({ fieldKey }) => fieldKey)).not.toContain('s1.category.name');
  expect(gaps.map(wireGap)[0]).toEqual({
    rank: 1,
    field_key: 'p.offer.oneliner',
    why_it_matters:
      'In one sentence, what do you do and for whom? And where do you serve customers?',
  });
});

it('takes the summary from the latest published basics or the draft and bounds it for the wire schema', () => {
  const answers = (text: string) =>
    currentAnswers([
      { questionId: 'B2', revision: 1, state: 'answered', value: { 'p.offer.oneliner': text } },
    ]);
  const published = buildDraftPackageContent(
    answers('Published offer'),
    new Map(),
    new Map(),
    new Map(),
  );
  expect(brandSummary('Brand', answers('Draft offer'), published)).toContain('Published offer');
  expect(brandSummary('Brand', answers('Draft offer'), published)).not.toContain('Draft offer');
  expect(brandSummary('Brand', answers('Draft offer'))).toContain('Draft offer');
  expect(Array.from(brandSummary('Brand', answers('🟦'.repeat(2500))))).toHaveLength(2000);
});

const input: IngestionGenerateQuestionsInput = {
  brand_summary: 'Brand',
  gaps: [{ rank: 1, field_key: 'p.name.display', why_it_matters: 'Brand name' }],
  already_asked: ['What do you sell?'],
};

it('validates that generated questions are usable, unique and about requested catalog gaps', () => {
  expect(
    checkFollowUpOutput(input, {
      questions: [question('p.name.display', 'What is your brand called?')],
    }),
  ).toBeUndefined();
  const rejected: IngestionGenerateQuestionsQuestion[] = [
    question('p.fake.field', 'What is your brand called?'),
    question('p.offer.oneliner', 'What is your brand called?'),
    question('p.name.display', ' WHAT do you sell?  '),
    question('p.name.display', '  '),
    {
      ...question('p.name.display', 'What is your brand called?'),
      field_keys: ['p.name.display', 'p.name.display'],
    },
  ];
  for (const item of rejected)
    expect(checkFollowUpOutput(input, { questions: [item] })).toMatchObject({
      keyword: 'semantic',
    });
});

it('uses remaining capacity and skips questions matching any prior text or an open target', () => {
  const gaps = strategyGaps(currentAnswers([]), []);
  const output: IngestionGenerateQuestionsOutput = {
    questions: [
      question('p.name.display', 'Old question?'),
      question('p.offer.oneliner', 'What is the offer?'),
      question('p.offer.items', 'What products are offered?'),
    ],
  };
  const history = [
    { text: '  OLD question?', questionId: 's', status: 'dismissed' },
    { text: 'One', questionId: '1', status: 'open' },
    { text: 'Two', questionId: '2', status: 'open' },
  ];
  expect(selectFollowUps(output, gaps, history).map(({ questionId }) => questionId)).toEqual([
    'B2',
  ]);
  expect(
    selectFollowUps(output, gaps, [...history, { text: 'Three', questionId: '3', status: 'open' }]),
  ).toEqual([]);
  expect(
    selectFollowUps(output, gaps, [
      ...history.slice(0, 2),
      { text: 'One', questionId: 'B2', status: 'open' },
    ]).map(({ questionId }) => questionId),
  ).toEqual(['B3']);
});

it('selects one dashboard action in fixed priority order and links to the specific target', () => {
  const brand = 'brand';
  const evidence = { fileId: 'evidence-file', revision: 2 };
  const candidates = { evidence, followUpId: 'question', sectionId: 's2' };
  for (const [input, kind, href] of [
    [{ ...candidates, usageFileId: 'usage-file' }, 'review_file_usage', 'file=usage-file'],
    [candidates, 'review_evidence', 'revision=2'],
    [{ followUpId: 'question', sectionId: 's2' }, 'answer_follow_up', 'question=question'],
    [{ sectionId: 's2' }, 'review_strategy_section', 'section=s2'],
    [{}, 'publish_strategy', 'view=publish'],
  ] as const) {
    const action = chooseNextAction(brand, input);
    expect(action.kind).toBe(kind);
    expect(action.href).toContain(href);
  }
});
