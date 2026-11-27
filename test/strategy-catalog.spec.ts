import {
  findQuestion,
  strategyQuestions,
  strategySections,
} from '../src/strategy/question-catalog.js';
import type { Field } from '../src/strategy/question-fields.js';

const keys = {
  B1: ['p.name.display', 'p.name.variants', 'p.name.glossary'],
  B2: ['p.offer.oneliner', 'p.geo'],
  B3: ['p.offer.items'],
  '1.1': ['s1.category.name'],
  '1.2': ['s1.competitors'],
  '1.3': ['s1.sources', 's1.research_limits'],
  '2.1': ['s2.central_insight'],
  '2.2': ['s2.opportunities'],
  '2.3': ['s2.risks'],
  '3.1': ['s3.segments'],
  '3.2': ['s3.segments'],
  '3.3': ['s3.segments'],
  '4.1': ['s4.goals.business', 's4.objectives'],
  '4.2': [
    's4.value_prop',
    's4.differentiators',
    's4.positioning.category',
    's4.positioning.statement',
  ],
  '4.3': ['s4.rtb'],
  '4.4': ['s4.key_messages'],
  '4.5': ['s4.ctas'],
  '5.1': ['s5.voice.summary', 's5.voice.traits'],
  '5.2': ['s5.tone.dials'],
  '5.3': ['s5.samples.golden', 's5.samples.offbrand'],
  '5.4': ['s5.vocab.signature', 's5.vocab.banned', 's5.language.variety'],
  '5.5': [
    's5.claims.forbidden',
    'p.constraints.legal.disclaimers',
    's5.topics.avoid',
    'p.constraints.competitor_policy',
  ],
  '5.6': ['s5.length.per_channel', 's5.style.emoji', 's5.hashtags', 's5.pov'],
  '6.1': ['s6.mood.words', 's6.mood.anti'],
  '6.2': ['s6.logos'],
  '6.3': ['s6.colours'],
  '6.4': ['s6.fonts'],
  '6.5': ['s6.imagery.style', 's6.imagery.people', 's6.imagery.details'],
  '6.6': ['s6.ai.forbidden_motifs', 's6.ai.allowed_subjects', 's6.ai.people_generation'],
  '7.1': ['s7.pillars'],
  '7.2': ['s7.campaigns'],
  '7.3': ['p.channels'],
};

it('lists the 32 questions of D-26 in order', () => {
  expect(strategyQuestions.map(({ id }) => id)).toEqual([
    'B1',
    'B2',
    'B3',
    '1.1',
    '1.2',
    '1.3',
    '2.1',
    '2.2',
    '2.3',
    '3.1',
    '3.2',
    '3.3',
    '4.1',
    '4.2',
    '4.3',
    '4.4',
    '4.5',
    '5.1',
    '5.2',
    '5.3',
    '5.4',
    '5.5',
    '5.6',
    '6.1',
    '6.2',
    '6.3',
    '6.4',
    '6.5',
    '6.6',
    '7.1',
    '7.2',
    '7.3',
  ]);
  expect(strategySections.map(({ id, title }) => [id, title])).toEqual([
    ['basics', 'Brand basics'],
    ['s1', 'Market and competitor research'],
    ['s2', 'Research summary'],
    ['s3', 'Target audience'],
    ['s4', 'Goals and positioning'],
    ['s5', 'Tone of voice and messaging'],
    ['s6', 'Visual identity and creative direction'],
    ['s7', 'Content pillars and campaigns'],
  ]);
  expect(strategySections.map(({ questions }) => questions.length)).toEqual([
    3, 3, 3, 3, 5, 6, 6, 3,
  ]);
  expect(strategyQuestions.filter(({ per_group }) => per_group).map(({ id }) => id)).toEqual([
    '3.2',
    '3.3',
  ]);
});

it('names every top-level field key of the list', () => {
  expect(
    Object.fromEntries(strategyQuestions.map((q) => [q.id, q.fields.map((f) => f.key)])),
  ).toEqual(keys);
});

it.each([
  ['6.2', 'image'],
  ['6.4', 'font'],
] as const)('declares the asset type accepted by %s', (id, accepts) => {
  const rows = findQuestion(id)?.fields[0];
  expect(rows?.kind).toBe('list');
  if (rows?.kind !== 'list') throw new Error('Missing asset list');
  expect(rows.fields.find((field) => field.key === 'asset_id')).toMatchObject({
    kind: 'asset',
    accepts,
  });
});

it('points every reference at a list field of an earlier question', () => {
  const visit = (fields: readonly Field[], index: number) => {
    for (const field of fields) {
      if (field.kind === 'reference') {
        const target = findQuestion(field.target.question_id);
        expect(target).toBeDefined();
        expect(strategyQuestions.findIndex((q) => q.id === target?.id)).toBeLessThan(index);
        expect(target?.fields.find((f) => f.key === field.target.field_key)?.kind).toBe('list');
      }
      if (field.kind === 'group' || field.kind === 'list') visit(field.fields, index);
    }
  };
  strategyQuestions.forEach((q, index) => {
    visit(q.fields, index);
  });
});
