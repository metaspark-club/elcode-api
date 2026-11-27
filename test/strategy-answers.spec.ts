import { findQuestion } from '../src/strategy/question-catalog.js';
import {
  answerState,
  answerValueSchema,
  factReferences,
  assetReferences,
  assetLinkError,
  hasValue,
} from '../src/strategy/question-fields.js';
import type { AnswerValue } from '../src/strategy/question-fields.js';

function question(id: string) {
  const result = findQuestion(id);
  if (!result) throw new Error(`Missing question ${id}`);
  return result;
}
function state(id: string, value: AnswerValue, deferred = false) {
  return answerState(question(id), answerValueSchema(question(id)).parse(value), deferred);
}

const assetId = '019a8f00-0000-7000-8000-000000000010';
it('accepts UUID and null asset links and counts linked logos as answered', () => {
  const logo = { id: 'r', variant: 'primary', asset_id: assetId };
  for (const asset_id of [assetId, null])
    expect(
      answerValueSchema(question('6.2')).safeParse({ 's6.logos': [{ ...logo, asset_id }] }).success,
    ).toBe(true);
  for (const asset_id of ['', 'not-a-uuid', 1])
    expect(
      answerValueSchema(question('6.2')).safeParse({ 's6.logos': [{ ...logo, asset_id }] }).success,
    ).toBe(false);
  expect(state('6.2', { 's6.logos': [logo] })).toBe('answered');
  expect(state('6.2', { 's6.logos': [{ ...logo, asset_id: null }] })).toBe('empty');
  const field = {
    kind: 'asset' as const,
    key: 'asset_id',
    label: 'Logo',
    required: true,
    accepts: 'image' as const,
  };
  expect(hasValue(field, assetId)).toBe(true);
  for (const value of [null, undefined, 1]) expect(hasValue(field, value)).toBe(false);
});
it.each([
  ['6.2', 's6.logos', 'image'],
  ['6.4', 's6.fonts', 'font'],
] as const)(
  'collects %s links in row order, de-duplicated and ignoring null',
  (id, key, accepts) => {
    const second = '019a8f00-0000-7000-8000-000000000011';
    const value = {
      [key]: [second, null, assetId, second].map((asset_id, i) => ({ id: String(i), asset_id })),
    };
    expect(assetReferences(question(id), value)).toEqual([
      { file_id: second, accepts },
      { file_id: assetId, accepts },
    ]);
    const grouped = {
      ...question(id),
      fields: [
        {
          kind: 'group' as const,
          key: 'group',
          label: 'Group',
          required: true,
          fields: question(id).fields,
        },
      ],
    };
    expect(assetReferences(grouped, { group: value })).toEqual(
      assetReferences(question(id), value),
    );
  },
);
it('reports the four asset link errors and accepts current images and fonts', () => {
  const image = { file_id: assetId, accepts: 'image' as const };
  const font = { ...image, accepts: 'font' as const };
  expect(assetLinkError(image, undefined)).toBe('Unknown file');
  expect(assetLinkError(image, { kind: 'photo', archived: true })).toBe('File is archived');
  expect(assetLinkError(image, { kind: 'font', archived: false })).toBe('Choose an image file');
  expect(assetLinkError(font, { kind: 'photo', archived: false })).toBe('Choose a font file');
  expect(assetLinkError(image, { kind: 'photo', archived: false })).toBeUndefined();
  expect(assetLinkError(font, { kind: 'font', archived: false })).toBeUndefined();
});

it.each([
  ['B1', { unknown: '' }],
  ['B1', { 'p.name.display': 'x'.repeat(201) }],
  ['B3', { 'p.offer.items': Array.from({ length: 11 }, (_, i) => ({ id: `r${String(i)}` })) }],
  ['B3', { 'p.offer.items': [{ id: 'r', status: 'unknown' }] }],
  ['6.3', { 's6.colours': [{ id: 'r', hex: '#12345' }] }],
  ['4.3', { 's4.rtb': [{ id: 'r', fact_id: 'fact' }] }],
  ['6.2', { 's6.logos': [{ id: 'r', asset_id: 'asset' }] }],
  ['B3', { 'p.offer.items': [{ id: 'same' }, { id: 'same' }] }],
  ['B3', { 'p.offer.items': [{ name: 'Missing id' }] }],
  ['5.2', { 's5.tone.dials': { humor: 101 } }],
  ['4.1', { 's4.objectives': [{ id: 'r', by: '2026-02-30' }] }],
  ['6.5', { 's6.imagery.style': ['photography', 'photography'] }],
  ['B3', { 'p.offer.items': [{ id: 'invalid id' }] }],
  ['B3', { 'p.offer.items': [{ id: 'x'.repeat(65) }] }],
  ['B3', { 'p.offer.items': [{ id: 'r', unknown: '' }] }],
  ['5.2', { 's5.tone.dials': { humor: 50.5 } }],
  ['5.2', { 's5.tone.dials': { humor: 0, unknown: 0 } }],
  ['4.1', { 's4.objectives': [{ id: 'r', baseline: Infinity }] }],
  ['4.1', { 's4.objectives': [{ id: 'r', target: NaN }] }],
  ['4.1', { 's4.objectives': [{ id: 'r', by: '2025-02-29' }] }],
  ['4.4', { 's4.key_messages': [{ id: 'r', audience: ['a', 'a'] }] }],
  ['7.2', { 's7.campaigns': [{ id: 'r', objective: 'invalid id' }] }],
  ['6.1', { 's6.mood.words': ['x'.repeat(201)] }],
  ['6.1', { 's6.mood.words': ['a', 'b', 'c', 'd', 'e', 'f'] }],
] satisfies [string, AnswerValue][])('rejects invalid values for %s: %p', (id, value) => {
  expect(answerValueSchema(question(id)).safeParse(value).success).toBe(false);
});

it('accepts partial values without trimming text or applying catalog defaults', () => {
  const value = { 's6.ai.forbidden_motifs': ['  Draft  ', ''] };
  expect(answerValueSchema(question('6.6')).parse(value)).toEqual(value);
  expect(state('6.6', value)).toBe('empty');
  expect(state('6.6', { ...value, 's6.ai.people_generation': 'no' })).toBe('answered');
});

it('accepts real leap dates, fractional unbounded numbers and unresolved references', () => {
  const objective = {
    's4.objectives': [
      { id: 'r', statement: 'Grow', baseline: -0.5, target: null, by: '2028-02-29' },
    ],
  };
  expect(state('4.1', objective)).toBe('answered');
  expect(
    state('3.2', {
      's3.segments': [{ id: 'r', segment: 'deleted-group', 'jobs.functional': 'Grow' }],
    }),
  ).toBe('answered');
});

it('counts nonblank entries towards required text-list minimums', () => {
  expect(state('6.1', { 's6.mood.words': ['calm', 'clear', '  '] })).toBe('empty');
  expect(state('6.1', { 's6.mood.words': ['calm', 'clear', 'bold', '  '] })).toBe('answered');
});

it('answers B1 with only the brand display name', () => {
  expect(state('B1', { 'p.name.display': 'Brand' })).toBe('answered');
});
it('keeps B1 empty with variants and a blank display name', () => {
  expect(
    state('B1', { 'p.name.display': '  ', 'p.name.variants': [{ id: 'r', spelling: 'Brand' }] }),
  ).toBe('empty');
});
it('counts only complete golden samples and ignores blank rows', () => {
  const sample = { platform: 'linkedin', text: 'A post', reason: 'Clear' };
  const two = [
    { id: 'a', ...sample },
    { id: 'b', ...sample },
  ];
  expect(state('5.3', { 's5.samples.golden': [...two, { id: 'c', text: 'Partial' }] })).toBe(
    'empty',
  );
  expect(state('5.3', { 's5.samples.golden': [...two, { id: 'c', ...sample }, { id: 'd' }] })).toBe(
    'answered',
  );
});
it('requires all four tone dials and accepts zero', () => {
  expect(state('5.2', { 's5.tone.dials': { humor: 0, formality: 0, respect: 0 } })).toBe('empty');
  expect(
    state('5.2', { 's5.tone.dials': { humor: 0, formality: 0, respect: 0, enthusiasm: 0 } }),
  ).toBe('answered');
});
it('counts per-group answers on the first row only', () => {
  const complete = { segment: 'group-a', 'jobs.functional': 'Grow' };
  expect(state('3.2', { 's3.segments': [{ id: 'a', ...complete }, { id: 'b' }] })).toBe('answered');
  expect(state('3.2', { 's3.segments': [{ id: 'a' }, { id: 'b', ...complete }] })).toBe('empty');
});
it('keeps proof statements empty without facts', () => {
  expect(state('4.3', { 's4.rtb': [{ id: 'r', statement: 'Proof', fact_id: null }] })).toBe(
    'empty',
  );
});
it('accepts UUID or null fact references, rejects invalid ids and answers a complete proof', () => {
  const factId = '019a8f00-0000-7000-8000-000000000010';
  for (const id of [factId, null])
    expect(
      answerValueSchema(question('4.3')).safeParse({
        's4.rtb': [{ id: 'r', statement: 'Proof', fact_id: id }],
      }).success,
    ).toBe(true);
  expect(
    answerValueSchema(question('4.3')).safeParse({ 's4.rtb': [{ id: 'r', fact_id: 'not-a-uuid' }] })
      .success,
  ).toBe(false);
  expect(state('4.3', { 's4.rtb': [{ id: 'r', statement: 'Proof', fact_id: factId }] })).toBe(
    'answered',
  );
});
it('collects fact references in catalog and row order, de-duplicated and ignoring null', () => {
  const a = '019a8f00-0000-7000-8000-000000000010';
  const b = '019a8f00-0000-7000-8000-000000000011';
  expect(
    factReferences(question('4.3'), {
      's4.rtb': [
        { id: 'a', fact_id: b },
        { id: 'b', fact_id: null },
        { id: 'c', fact_id: a },
        { id: 'd', fact_id: b },
      ],
    }),
  ).toEqual([b, a]);
  const grouped = {
    ...question('4.3'),
    fields: [
      {
        kind: 'group' as const,
        key: 'proof',
        label: 'Proof',
        required: true,
        fields: question('4.3').fields,
      },
    ],
  };
  expect(factReferences(grouped, { proof: { 's4.rtb': [{ id: 'r', fact_id: a }] } })).toEqual([a]);
});
it('requires the hashtag maximum and both point-of-view choices for 5.6', () => {
  expect(state('5.6', { 's5.hashtags': { max: 0 }, 's5.pov': { speaker: 'we' } })).toBe('empty');
  expect(
    state('5.6', { 's5.hashtags': { max: 0 }, 's5.pov': { speaker: 'we', reader: 'you' } }),
  ).toBe('answered');
});
it('returns decide_later for complete and partial values when deferred', () => {
  expect(state('B1', {}, true)).toBe('decide_later');
  expect(state('B1', { 'p.name.display': 'Brand' }, true)).toBe('decide_later');
});
