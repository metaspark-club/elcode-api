import type {
  IngestionAnalyseAnswersInput,
  IngestionAnalyseAnswersOutput,
  IngestionSuggestAnswersInput,
  IngestionSuggestAnswersOutput,
} from '@elcode-org/contracts';
import { findQuestion } from '../src/strategy/question-catalog.js';
import {
  answerForAnalysis,
  checkAnalysis,
  checkSuggestions,
  completeUnanswerable,
} from '../src/strategy/strategy-ai.rules.js';
import { selectEvidence } from '../src/strategy/strategy-evidence.repository.js';
import type { EvidenceReviewStatus } from '../src/db/schema/strategy-ai.js';

const questionKey = 's1.category.name';
const gapKey = 's1.competitors';
const evidence = {
  id: 'evidence-1',
  text: 'We are a gym.',
  quote: 'We are a gym.',
  source: 'Brand notes',
};
const suggestInput: IngestionSuggestAnswersInput = {
  questions: [{ field_key: questionKey, question: 'What category?', answer_type: 'short' }],
  evidence: [evidence],
  known_gaps: [gapKey],
};
const suggestion: IngestionSuggestAnswersOutput['suggestions'][number] = {
  field_key: questionKey,
  answer: 'Gym',
  supporting_ids: [evidence.id],
  rationale: 'From the notes',
  confidence: 1,
};
const suggestOutput: IngestionSuggestAnswersOutput = {
  suggestions: [suggestion],
  unanswerable: [gapKey],
  dropped_suggestions: 0,
};

it('fills the evidence limit with confirmed items first, then ranks by field, date and ID within each status', () => {
  const item = (
    id: string,
    age: number,
    relevant = false,
    reviewStatus: EvidenceReviewStatus = 'proposed',
  ) => ({
    id,
    text: evidence.text,
    quote: evidence.quote,
    condition: null,
    fileName: evidence.source,
    updatedAt: new Date(age),
    relevant,
    reviewStatus,
    factRevision: null,
    revisionId: 'revision',
    revision: 1,
    fileId: 'file',
  });
  const newer = Array.from({ length: 45 }, (_, i) =>
    item(`recent-${String(i).padStart(2, '0')}`, 100 + i),
  );
  const selected = selectEvidence([
    ...newer,
    item('confirmed-old', 0, false, 'confirmed'),
    item('match-b', 100, true),
    item('match-a', 100, true),
    item('match-old', 1, true),
    { ...item('price', 101, true, 'confirmed'), text: 'Entrance costs EGP 50.' },
    { ...item('blank', 102, true), quote: '  ' },
  ]);
  expect(selected).toHaveLength(40);
  expect(selected.slice(0, 5).map(({ id }) => id)).toEqual([
    'confirmed-old',
    'match-a',
    'match-b',
    'match-old',
    'recent-44',
  ]);
  expect(selected.at(-1)?.id).toBe('recent-09');
  const full = selectEvidence([
    item('matching-proposal', 500, true),
    ...newer.map((row) => ({ ...row, reviewStatus: 'confirmed' as const })),
  ]);
  expect(full).toHaveLength(40);
  expect(full.every(({ reviewStatus }) => reviewStatus === 'confirmed')).toBe(true);
});

it('accepts a suggestion that cites the input and includes the known gap', () => {
  expect(checkSuggestions(suggestInput, suggestOutput)).toBeUndefined();
});

it('lists every unsuggested field alongside known gaps even when the AI dropped a suggestion', () => {
  const output = { suggestions: [], unanswerable: [gapKey], dropped_suggestions: 1 };
  expect(checkSuggestions(suggestInput, output)).toBeUndefined();
  expect(completeUnanswerable(suggestInput, output)).toEqual({
    ...output,
    unanswerable: [gapKey, questionKey],
  });
});

it.each<[IngestionSuggestAnswersOutput, string]>([
  [{ ...suggestOutput, unanswerable: [] }, '/unanswerable'],
  [
    { ...suggestOutput, suggestions: [{ ...suggestion, field_key: gapKey }] },
    '/suggestions/0/field_key',
  ],
  [
    { ...suggestOutput, suggestions: [{ ...suggestion, field_key: 'p.geo' }] },
    '/suggestions/0/field_key',
  ],
  [
    { ...suggestOutput, suggestions: [{ ...suggestion, supporting_ids: ['unknown'] }] },
    '/suggestions/0/supporting_ids',
  ],
  [{ ...suggestOutput, suggestions: [suggestion, suggestion] }, '/suggestions/1/field_key'],
])('rejects invalid suggestion content at %s', (output, path) => {
  expect(checkSuggestions(suggestInput, output)?.path).toBe(path);
});

const answerId = '7b1c2f4e-3a52-4d8e-9c10-5e6f7a8b9c01';
const answerText = 'The studio has 30 certified coaches.';
const answerInput: IngestionAnalyseAnswersInput = {
  answers: [
    {
      answer_id: answerId,
      field_key: questionKey,
      question: 'What category?',
      answer_text: answerText,
    },
  ],
};
const statement = { answer_id: answerId, text: answerText, quote: '30 certified coaches' };
const claim = { ...statement, kind: 'number' as const, needs_evidence: true };
const gap = {
  answer_id: answerId,
  field_key: questionKey,
  reason: 'vague' as const,
  detail: 'Name the category.',
};
const answerOutput: IngestionAnalyseAnswersOutput = {
  statements: [statement],
  claims: [claim],
  gaps: [gap],
  dropped_items: 0,
};

it('accepts advice grounded in the exact answer revision', () => {
  expect(checkAnalysis(answerInput, answerOutput)).toBeUndefined();
});

it.each([
  [
    { ...answerOutput, statements: [{ ...statement, answer_id: 'unknown' }] },
    '/statements/0/answer_id',
  ],
  [{ ...answerOutput, claims: [{ ...claim, quote: '30  certified coaches' }] }, '/claims/0/quote'],
  [{ ...answerOutput, gaps: [{ ...gap, field_key: gapKey }] }, '/gaps/0'],
])('rejects analysis that is not grounded at %s', (output, path) => {
  expect(checkAnalysis(answerInput, output)?.path).toBe(path);
});

it('projects structured answers as readable fields while excluding internal row IDs', () => {
  const question = findQuestion('1.2');
  if (!question) throw new Error('Question missing');
  const answer = answerForAnalysis(question, answerId, {
    's1.competitors': [{ id: 'row-1', name: 'Other gym', type: 'direct' }],
  });
  expect(answer?.answer_text).toBe('Name: Other gym\nType: Direct');
  expect(
    answerForAnalysis(question, answerId, { 's1.competitors': [{ id: 'draft-row' }] }),
  ).toBeUndefined();
});
