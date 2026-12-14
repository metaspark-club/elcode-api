import type { IngestionEmbedTextsInput, IngestionEmbedTextsOutput } from '@elcode-org/contracts';
import type { PackageContent } from '../src/strategy/strategy-package.rules.js';
import {
  checkEmbeddings,
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_DIMENSIONS,
  embeddingInput,
  embeddingItemId,
  parseEmbeddingItemId,
} from '../src/retrieval/embedding.rules.js';
import { briefQuery } from '../src/retrieval/brief-query.js';

const ID = '019a8f00-0000-7000-8000-000000000010';
const OTHER = '019a8f00-0000-7000-8000-000000000011';

describe('embedding items', () => {
  it('round-trips the item behind an item ID and rejects anything else', () => {
    const key = { itemType: 'fact', itemId: ID, itemRevision: 3 } as const;
    expect(parseEmbeddingItemId(embeddingItemId(key))).toEqual(key);
    for (const value of ['', 'fact', `fact:${ID}`, `other:${ID}:1`, `fact:${ID}:0`, 'fact:x:1'])
      expect(parseEmbeddingItemId(value)).toBeUndefined();
  });

  it('gives the same hash to the same text and another hash to changed text or another type', () => {
    const a = embeddingInput('fact', { statement: 'Open daily', condition: null });
    expect(embeddingInput('fact', { statement: ' Open  daily ', condition: null })?.hash).toBe(
      a?.hash,
    );
    expect(
      embeddingInput('fact', { statement: 'Open daily', condition: 'Members' })?.hash,
    ).not.toBe(a?.hash);
    expect(embeddingInput('passage', { text: 'Open daily', headings: [] })?.hash).not.toBe(a?.hash);
  });

  it('sends the fields the ingestion service builds each text from', () => {
    expect(
      embeddingInput('fact', { statement: 'Free trial', condition: 'New members' }),
    ).toMatchObject({ type: 'fact', fields: { statement: 'Free trial Condition: New members' } });
    expect(embeddingInput('passage', { text: 'Text', headings: ['A', ' '] })).toMatchObject({
      type: 'passage',
      fields: { text: 'Text', heading_path: ['A'] },
    });
    expect(
      embeddingInput('photo_description', {
        description: 'A gym',
        subjects: ['gym'],
        setting: 'indoor',
        mood: ['bright', 'calm'],
        tags: ['space'],
      }),
    ).toMatchObject({
      type: 'photo_description',
      fields: {
        description: 'A gym',
        subjects: ['gym'],
        setting: 'indoor',
        mood: 'bright, calm',
        tags: ['space'],
      },
    });
    // The contract has no query type; ranking is per type, so the shared wording is harmless.
    expect(embeddingInput('query', { text: 'Book a trial' })).toMatchObject({
      type: 'passage',
      fields: { text: 'Book a trial' },
    });
  });

  it('has nothing to embed for text without a visible character', () => {
    expect(embeddingInput('query', { text: ' \n' })).toBeUndefined();
    expect(embeddingInput('passage', { text: '', headings: ['Heading'] })).toBeUndefined();
  });
});

describe('a full batch of the longest texts', () => {
  it("fits the ingestion service's 5 MB request limit", () => {
    // A control-like character takes six bytes in JSON, the most any character does.
    const long = '\u0001x'.repeat(200_000);
    const item = embeddingInput('passage', { text: long, headings: Array<string>(50).fill(long) });
    const items = Array(EMBEDDING_BATCH_SIZE).fill(item);
    expect(Buffer.byteLength(JSON.stringify({ items }))).toBeLessThan(4_500_000);
  });

  it('never cuts a character in half', () => {
    const input = embeddingInput('query', { text: 'a' + '😀'.repeat(20_000) });
    expect(String(input?.fields.text)).not.toMatch(/\p{Surrogate}/u);
  });
});

describe('embedding results', () => {
  const first = embeddingItemId({ itemType: 'fact', itemId: ID, itemRevision: 1 });
  const second = embeddingItemId({ itemType: 'fact', itemId: OTHER, itemRevision: 1 });
  const item = (item_id: string) => ({
    item_id,
    type: 'fact' as const,
    fields: { statement: 'Open' },
  });
  const input: IngestionEmbedTextsInput = { items: [item(first), item(second)] };
  const output = (ids: string[], value = 0.5) =>
    ({
      dimensions: 1024,
      results: ids.map((item_id) => ({
        item_id,
        text: 'Open',
        vector: Array<number>(EMBEDDING_DIMENSIONS).fill(value),
      })),
    }) as unknown as IngestionEmbedTextsOutput;

  it('accepts one usable vector per requested item, in any order', () => {
    expect(checkEmbeddings(input, output([second, first]))).toBeUndefined();
  });

  it.each([
    ['a missing item', [first]],
    ['a repeated item', [first, first]],
    ['an extra item', [first, second, 'fact:other:1']],
    ['an unknown item', [first, 'fact:other:1']],
  ])('rejects %s', (_name, ids) => {
    expect(checkEmbeddings(input, output(ids))).toMatchObject({ keyword: 'semantic' });
  });

  it.each([
    ['a zero vector', 0],
    ['numbers too small to store', 1e-60],
    ['numbers too large to store', 1e200],
  ])('rejects %s', (_name, value) => {
    expect(checkEmbeddings(input, output([first, second], value))).toMatchObject({
      keyword: 'semantic',
    });
  });
});

describe('the text a brief is matched by', () => {
  const question = (id: string, key: string, rows: unknown[], state = 'answered') => ({
    question_id: id,
    revision: 1,
    state,
    value: { [key]: rows },
  });
  const content = {
    sections: [
      {
        section_id: 's',
        review: null,
        questions: [
          question('3.1', 's3.segments', [
            { id: 'a1', name: 'Busy parents', type: 'primary', description: 'Parents nearby' },
            { id: 'a2', name: 'Students', description: 'Campus' },
          ]),
          question('3.2', 's3.segments', [{ id: 'x', segment: 'a1', pains: ['No time'] }]),
          question('4.1', 's4.objectives', [{ id: 'o1', statement: 'Fill morning classes' }]),
          question('7.1', 's7.pillars', [
            { id: 'p1', name: 'Coaching', purpose: 'Show expertise', topics: ['Form', 'Safety'] },
            { id: 'p2', name: 'Community', topics: ['Events'] },
          ]),
          question('4.5', 's4.ctas', [
            { id: 'cta1', wording: 'Book a trial', destination: 'https://example.com/x' },
          ]),
        ],
      },
    ],
  } as unknown as PackageContent;
  const none = {
    objective_id: null,
    segment_id: null,
    pillar_id: null,
    campaign_id: null,
    cta_id: null,
  };

  it('is the wording of the chosen rows only, without IDs, choices or links', () => {
    const text = briefQuery(content, {
      ...none,
      objective_id: 'o1',
      segment_id: 'a1',
      pillar_id: 'p1',
      cta_id: 'cta1',
    });
    for (const part of [
      'Fill morning classes',
      'Busy parents',
      'Parents nearby',
      'No time',
      'Coaching',
      'Form',
      'Book a trial',
    ])
      expect(text).toContain(part);
    for (const part of ['Students', 'Community', 'primary', 'a1', 'example.com'])
      expect(text).not.toContain(part);
  });

  it('is empty for a brief with nothing chosen', () => {
    expect(briefQuery(content, none)).toBe('');
  });
});
