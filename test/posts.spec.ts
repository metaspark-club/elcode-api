import {
  briefReferences,
  missingBriefFields,
  unknownBriefReferences,
} from '../src/content/brief.rules.js';
import type { BriefSelection } from '../src/content/brief.rules.js';
import { strategyQuestions } from '../src/strategy/question-catalog.js';
import type { VersionContent } from '../src/strategy/strategy-package.rules.js';
import { createPostBody, saveBriefBody } from '../src/content/posts.schemas.js';

const empty: BriefSelection = {
  objective_id: null,
  segment_id: null,
  pillar_id: null,
  campaign_id: null,
  cta_id: null,
};

function version(
  rows: Record<string, string[]>,
  state: 'answered' | 'decide_later' = 'answered',
): VersionContent {
  return {
    gaps: [],
    facts: [],
    assets: [],
    sections: [
      {
        section_id: 'all',
        review: null,
        questions: Object.values(briefReferences).map(({ questionId, fieldKey }) => ({
          question_id: questionId,
          revision: 1,
          state,
          value: { [fieldKey]: (rows[fieldKey] ?? []).map((id) => ({ id, name: id })) },
        })),
      },
    ],
  };
}

describe('brief references', () => {
  it('point at list fields of the strategy catalog', () => {
    for (const { questionId, fieldKey } of Object.values(briefReferences)) {
      const field = strategyQuestions
        .find((q) => q.id === questionId)
        ?.fields.find((f) => f.key === fieldKey);
      expect(field?.kind).toBe('list');
    }
  });

  it('lists the required fields that are still empty', () => {
    expect(missingBriefFields(empty)).toEqual(['objective_id', 'segment_id', 'pillar_id']);
    expect(
      missingBriefFields({ ...empty, objective_id: 'o1', segment_id: 's1', pillar_id: 'p1' }),
    ).toEqual([]);
    expect(missingBriefFields({ ...empty, pillar_id: 'p1' })).toEqual([
      'objective_id',
      'segment_id',
    ]);
  });

  it('accepts row IDs that exist in the version and names those that do not', () => {
    const content = version({
      's4.objectives': ['o1'],
      's3.segments': ['s1', 's2'],
      's7.pillars': ['p1'],
      's7.campaigns': ['c1'],
      's4.ctas': ['cta1'],
    });
    const chosen = {
      objective_id: 'o1',
      segment_id: 's2',
      pillar_id: 'p1',
      campaign_id: 'c1',
      cta_id: 'cta1',
    };
    expect(unknownBriefReferences(chosen, content)).toEqual([]);
    expect(unknownBriefReferences(empty, content)).toEqual([]);
    expect(unknownBriefReferences({ ...chosen, segment_id: 's9', cta_id: 'o1' }, content)).toEqual([
      'segment_id',
      'cta_id',
    ]);
  });

  it('never takes rows from an answer marked Decide later', () => {
    const content = version({ 's7.pillars': ['p1'] }, 'decide_later');
    expect(unknownBriefReferences({ ...empty, pillar_id: 'p1' }, content)).toEqual(['pillar_id']);
  });
});

describe('post and brief bodies', () => {
  const brief = {
    expected_revision: 1,
    package_version: 1,
    ...empty,
    customer_action: 'book',
    prices: [{ item: 'Trial class', amount: 15, currency: 'EUR' }],
  };

  it('accept a valid brief and post', () => {
    expect(saveBriefBody.safeParse(brief).success).toBe(true);
    expect(saveBriefBody.safeParse({ ...brief, prices: [] }).success).toBe(true);
    expect(createPostBody.safeParse({ name: ' Spring trial ', package_version: 2 }).data).toEqual({
      name: 'Spring trial',
      package_version: 2,
    });
  });

  it.each([
    ['a lower-case currency', { prices: [{ item: 'x', amount: 1, currency: 'eur' }] }],
    ['a zero amount', { prices: [{ item: 'x', amount: 0, currency: 'EUR' }] }],
    ['an empty item', { prices: [{ item: ' ', amount: 1, currency: 'EUR' }] }],
    ['an extra price field', { prices: [{ item: 'x', amount: 1, currency: 'EUR', note: 'y' }] }],
    [
      '21 prices',
      { prices: Array.from({ length: 21 }, () => ({ item: 'x', amount: 1, currency: 'EUR' })) },
    ],
    ['an unknown customer action', { customer_action: 'email' }],
    ['a malformed row ID', { pillar_id: 'has space' }],
    ['an extra field', { language: 'en' }],
    ['a missing field', { cta_id: undefined }],
  ])('reject %s', (_label, change) => {
    expect(saveBriefBody.safeParse({ ...brief, ...change }).success).toBe(false);
  });

  it('reject an empty or long post name', () => {
    expect(createPostBody.safeParse({ name: '  ', package_version: 1 }).success).toBe(false);
    expect(createPostBody.safeParse({ name: 'x'.repeat(121), package_version: 1 }).success).toBe(
      false,
    );
  });
});
