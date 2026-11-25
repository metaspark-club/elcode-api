import type {
  IngestionDetectConflictsInput,
  IngestionDetectConflictsOutput,
} from '@elcode-org/contracts';
import { validateOperationInput } from '@elcode-org/contracts';
import {
  checkConflictResults,
  clusterStatements,
  detectConflicts,
} from '../src/knowledge/conflict-detection.rules.js';
import type { ConflictCandidate } from '../src/knowledge/conflict-detection.rules.js';

function candidate(id: string, changes: Partial<ConflictCandidate> = {}): ConflictCandidate {
  return {
    id,
    text: 'The studio opens at 06:00.',
    source: 'User statement',
    date: null,
    type: 'policy',
    fields: ['s3.hours'],
    priceContext: [],
    pin: { record_type: 'fact', record_id: id, revision: 2 },
    ...changes,
  };
}

it('preserves exact field and type clusters and pins source-backed statements', () => {
  const sourcePin = { record_type: 'source_revision', record_id: 'source', revision: 3 };
  const input = [
    candidate('a', { fields: ['s3.hours', 's3.location'] }),
    candidate('b', {
      pin: { record_type: 'evidence', record_id: 'b', revision: 1 },
      sourcePin,
    }),
    candidate('c', { text: 'The studio is downtown.', fields: ['s3.location'] }),
    candidate('d', { type: 'offer' }),
    candidate('e', {
      text: 'Weekend sessions require reservations.',
      fields: ['s3.hours.weekend'],
    }),
    candidate('f', { text: 'Returns are accepted.', fields: [] }),
  ];
  const result = clusterStatements(input);
  expect(result.input.clusters.map(({ statements }) => statements.map(({ id }) => id))).toEqual([
    ['a', 'b'],
    ['a', 'c'],
  ]);
  expect(result.dependsOn).toEqual([sourcePin, ...input.slice(0, 3).map(({ pin }) => pin)]);
  expect(clusterStatements(input.toReversed())).toEqual(result);
  expect(validateOperationInput(detectConflicts, result.input)).toMatchObject({ valid: true });
});

const openingHours = 'The studio is open daily 06:00-23:00.';
const revisedHours = 'The studio is open daily 07:00-22:00.';
const schedulePin = { record_type: 'source_revision', record_id: 'schedule', revision: 1 };
const websitePin = { record_type: 'source_revision', record_id: 'website', revision: 1 };

it.each<{
  name: string;
  first?: Partial<ConflictCandidate>;
  second: Partial<ConflictCandidate>;
  matches: boolean;
}>([
  { name: 'opening hours without field hints', second: {}, matches: true },
  {
    name: 'similar subjects with different field hints',
    first: { fields: ['s3.hours'] },
    second: { fields: ['s3.schedule'] },
    matches: true,
  },
  {
    name: 'case, stop words and time formats at the similarity threshold',
    first: { text: 'THE STUDIO opens at 6 AM.' },
    second: { text: 'The studio opens early on weekdays at 7:00 a.m.' },
    matches: true,
  },
  {
    name: 'unrelated subjects with the same numbers',
    second: { text: 'Deliveries are handled from 06:00-23:00.' },
    matches: false,
  },
  {
    name: 'different fact types',
    second: { type: 'offer' },
    matches: false,
  },
  {
    name: 'the same source revision',
    second: { sourcePin: schedulePin },
    matches: false,
  },
  {
    name: 'the same source revision with an exact field',
    first: { fields: ['s3.hours'] },
    second: { fields: ['s3.hours'], sourcePin: schedulePin },
    matches: true,
  },
  {
    name: 'price-like statements',
    second: { text: 'The studio is open daily. Day pass costs EGP 200.' },
    matches: false,
  },
  {
    name: 'price-like quote',
    second: { priceContext: ['Day pass costs EGP 200'] },
    matches: false,
  },
  {
    name: 'no subject after removing numbers and stop words',
    first: { text: 'It is at 06:00.' },
    second: { text: 'It is at 07:00.' },
    matches: false,
  },
])('groups $name when applicable', ({ first, second, matches }) => {
  const rows = [
    candidate('a', { text: openingHours, fields: [], sourcePin: schedulePin, ...first }),
    candidate('b', { text: revisedHours, fields: [], sourcePin: websitePin, ...second }),
  ];
  const result = clusterStatements(rows);
  expect(result.input.clusters.map(({ statements }) => statements.map(({ id }) => id))).toEqual(
    matches ? [['a', 'b']] : [],
  );
  expect(clusterStatements(rows.toReversed())).toEqual(result);
  if (matches) {
    expect(result.dependsOn).toEqual(
      expect.arrayContaining([schedulePin, ...rows.map(({ pin }) => pin)]),
    );
  }
});

it('excludes price-like text, quotes and conditions while keeping hours', () => {
  const output = clusterStatements([
    candidate('a'),
    candidate('b', { text: 'The studio offers classes starting at 07:00.' }),
    candidate('c', { text: 'The price is 150.' }),
    candidate('d', { text: 'The drop-in rate is 20$.' }),
    candidate('e', { priceContext: ['Day pass for EGP 200'] }),
    candidate('f', { priceContext: ['An entry fee of 20 applies'] }),
  ]);
  expect(output.input.clusters[0]?.statements.map(({ id }) => id)).toEqual(['a', 'b']);
});

it('limits each request to ten distinct clusters of at most eight members', () => {
  const rows = Array.from({ length: 100 }, (_, index) =>
    candidate(String(index), { fields: ['a.field', 'b.field'] }),
  );
  const result = clusterStatements(rows).input;
  expect(result.clusters.map(({ statements }) => statements.length)).toEqual(
    Array<number>(10).fill(8),
  );
  expect(
    new Set(result.clusters.flatMap(({ statements }) => statements.map(({ id }) => id))).size,
  ).toBe(71);
  expect(validateOperationInput(detectConflicts, result)).toMatchObject({ valid: true });
  expect(clusterStatements(rows.slice(0, 2)).input.clusters).toHaveLength(1);
  expect(clusterStatements(rows.slice(0, 1)).input.clusters).toEqual([]);
});

it('rotates windows through the final group and keeps the last member connected', () => {
  const rows = Array.from({ length: 9 }, (_, index) => candidate(String(index)));
  const topics = [
    'Returns',
    'Membership',
    'Parking',
    'Reservations',
    'Payments',
    'Deliveries',
    'Guests',
    'Accessibility',
    'Lockers',
    'Uniforms',
  ];
  for (const [index, text] of topics.entries()) {
    const fields = [`z.field-${String(index)}`];
    rows.push(
      candidate(`extra-${String(index)}a`, { fields, text }),
      candidate(`extra-${String(index)}b`, { fields, text }),
    );
  }
  const first = clusterStatements(rows);
  const second = clusterStatements(rows, first.nextOffset);
  expect(first.input.clusters).toHaveLength(10);
  expect(
    first.input.clusters.slice(0, 2).map(({ statements }) => statements.map(({ id }) => id)),
  ).toEqual([
    ['0', '1', '2', '3', '4', '5', '6', '7'],
    ['7', '8'],
  ]);
  expect(second.input.clusters.flatMap(({ statements }) => statements.map(({ id }) => id))).toEqual(
    ['extra-8a', 'extra-8b', 'extra-9a', 'extra-9b'],
  );
  expect(second.nextOffset).toBe(0);
});

it('pages subject pairs through the same cursor as exact windows', () => {
  const rows = Array.from({ length: 6 }, (_, index) =>
    candidate(String(index), { fields: index < 2 ? ['s3.hours'] : [] }),
  );
  const first = clusterStatements(rows);
  const second = clusterStatements(rows.toReversed(), first.nextOffset);
  const pairs = [...first.input.clusters, ...second.input.clusters].map(({ statements }) =>
    statements.map(({ id }) => id).join(','),
  );

  expect(first.nextOffset).toBe(10);
  expect(first.input.clusters).toHaveLength(10);
  expect(second.input.clusters).toHaveLength(5);
  expect(pairs[0]).toBe('0,1');
  expect(new Set(pairs).size).toBe(15);
  expect(second.nextOffset).toBe(0);
  expect(clusterStatements(rows, 15)).toEqual(first);
});

const input: IngestionDetectConflictsInput = {
  clusters: [
    { cluster_id: 'hours', statements: [candidate('a'), candidate('b'), candidate('c')] },
    { cluster_id: 'returns', statements: [candidate('d'), candidate('e')] },
  ],
};
const conflict = {
  ids: ['a', 'b'],
  topic: 'Hours',
  severity: 'material',
  explanation: 'Different times',
  suggested_question: 'When do we open?',
} as const;
function reported(
  ids: [string, string, ...string[]] = ['a', 'b'],
  consistent: string[] = ['c'],
): IngestionDetectConflictsOutput {
  return { results: [{ cluster_id: 'hours', conflicts: [{ ...conflict, ids }], consistent }] };
}

it('accepts conflicts and consistent statements identified within their cluster', () => {
  expect(checkConflictResults(input, reported())).toBeUndefined();
});

it.each([
  ['duplicate member', reported(['a', 'a']), '/results/0/conflicts/0/ids'],
  ['foreign cluster member', reported(['a', 'd']), '/results/0/conflicts/0/ids'],
  [
    'consistent member also in a conflict',
    reported(['a', 'b'], ['a']),
    '/results/0/conflicts/0/ids',
  ],
  ['unknown consistent member', reported(['a', 'b'], ['missing']), '/results/0/consistent'],
  [
    'duplicate cluster',
    { results: [...reported().results, ...reported().results] },
    '/results/1/cluster_id',
  ],
  [
    'unknown cluster',
    { results: [{ cluster_id: 'missing', conflicts: [], consistent: [] }] },
    '/results/0/cluster_id',
  ],
])('rejects %s', (_case, output, path) => {
  expect(checkConflictResults(input, output)).toMatchObject({ path, keyword: 'semantic' });
});
