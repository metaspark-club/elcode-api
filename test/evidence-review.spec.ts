import { serializeEvidence } from '../src/knowledge/evidence-review.response.js';
import { evidenceStatuses, evidenceTransition } from '../src/knowledge/evidence-review.rules.js';
import type { EvidenceDecision, EvidenceStatus } from '../src/knowledge/evidence-review.rules.js';
import { confirmEvidenceBody } from '../src/knowledge/evidence-review.schemas.js';
import { confirmedFact } from '../src/knowledge/evidence-review.service.js';

const allowed: [EvidenceStatus, EvidenceDecision, EvidenceStatus][] = [
  ['proposed', 'confirm', 'confirmed'],
  ['proposed', 'reject', 'rejected'],
  ['rejected', 'reopen', 'proposed'],
];

it.each(allowed)('moves %s via %s to %s', (status, action, result) => {
  expect(evidenceTransition(status, action)).toBe(result);
});

it('rejects every other decision for each status', () => {
  for (const status of evidenceStatuses)
    for (const action of ['confirm', 'reject', 'reopen'] as const)
      if (!allowed.some(([from, event]) => from === status && event === action))
        expect(evidenceTransition(status, action)).toBeUndefined();
});

const evidence = {
  item: {
    id: 'evidence-id',
    type: 'offer',
    passageOrdinal: 2,
    quote: 'Book on the website.',
    condition: null,
    validFrom: null,
    validTo: null,
  },
  location: { page: 4, heading_path: ['Offers', 'Group sessions'] },
  sourceRevisionId: 'source-revision',
} as const;
const body = {
  expected_revision: 1,
  statement: 'Book group sessions online.',
  type: 'policy',
  support_level: 'documented',
  public_use: 'conditional',
  condition: 'During the trial',
  valid_from: '2028-02-29',
  valid_to: '2028-03-31',
} as const;

it('maps the corrected claim and its dates and conditions without changing the evidence quote', () => {
  expect(
    confirmedFact(
      {
        ...evidence,
        location: { ...evidence.location, heading_path: [...evidence.location.heading_path] },
      },
      confirmEvidenceBody.parse(body),
    ),
  ).toEqual({
    evidenceId: 'evidence-id',
    status: 'confirmed',
    content: {
      statement: body.statement,
      type: 'policy',
      publicUse: 'conditional',
      condition: body.condition,
      validFrom: body.valid_from,
      validTo: body.valid_to,
    },
    extras: {
      source: 'evidence',
      supportLevel: 'documented',
      sourceLocator: {
        source_revision_id: 'source-revision',
        passage_label: 'P2',
        page: 4,
        heading: 'Offers / Group sessions',
        quote: 'Book on the website.',
      },
    },
  });
});

it('requires an explicit public-use choice and rejects the price type', () => {
  expect(confirmEvidenceBody.safeParse({ ...body, public_use: undefined }).success).toBe(false);
  expect(confirmEvidenceBody.safeParse({ ...body, type: 'price' }).success).toBe(false);
});

it.each([
  [{ condition: null }, /requires a condition/],
  [{ valid_to: '2028-02-28' }, /valid-to date/],
  [{ statement: 'Our offer costs\u008550 EGP' }, /prices cannot become facts/i],
] as const)('applies fact validation to confirmation %p', (edit, error) => {
  expect(() =>
    confirmedFact({ ...evidence, location: {} }, confirmEvidenceBody.parse({ ...body, ...edit })),
  ).toThrow(error);
});

it.each(['slogan', 'quotation', 'instruction_like'] as const)(
  'keeps extraction-only %s out of the fact ledger',
  (type) => {
    expect(() =>
      confirmedFact({ ...evidence, location: {}, item: { ...evidence.item, type } }, body),
    ).toThrow('This evidence type cannot become a fact.');
  },
);

it('keeps extracted dates and requires a decision when the condition is omitted', () => {
  const row = {
    ...evidence,
    location: {},
    item: {
      ...evidence.item,
      condition: 'During staffed hours',
      validFrom: '2026-11-25',
      validTo: '2027-11-25',
    },
  };
  expect(() =>
    confirmedFact(row, confirmEvidenceBody.parse({ ...body, condition: undefined })),
  ).toThrow('Choose whether to keep or dismiss the detected condition.');
  expect(
    confirmedFact(
      row,
      confirmEvidenceBody.parse({
        ...body,
        condition: undefined,
        condition_decision: 'keep',
        valid_from: undefined,
        valid_to: null,
      }),
    ),
  ).toMatchObject({
    content: { condition: 'During staffed hours', validFrom: '2026-11-25', validTo: null },
  });
  // A conditional choice with its own condition still needs a decision on the detected one.
  expect(() => confirmedFact(row, confirmEvidenceBody.parse(body))).toThrow(
    'Choose whether to keep or dismiss the detected condition.',
  );
  const publicBody = { ...body, public_use: 'yes', condition: null };
  expect(() => confirmedFact(row, confirmEvidenceBody.parse(publicBody))).toThrow(
    'Choose whether to keep or dismiss the detected condition.',
  );
  expect(
    confirmedFact(
      row,
      confirmEvidenceBody.parse({
        ...publicBody,
        condition_decision: 'keep',
        condition: 'After 09:00',
      }),
    ),
  ).toMatchObject({ content: { publicUse: 'conditional', condition: 'After 09:00' } });
  expect(
    confirmedFact(row, confirmEvidenceBody.parse({ ...publicBody, condition_decision: 'dismiss' })),
  ).toMatchObject({ content: { publicUse: 'yes', condition: null } });
  expect(
    confirmedFact(
      row,
      confirmEvidenceBody.parse({ ...body, public_use: 'internal', condition_decision: 'keep' }),
    ),
  ).toMatchObject({ content: { publicUse: 'internal', condition: null } });
});

it('suggests internal use for sensitive evidence before any decision is made', () => {
  const proposed = serializeEvidence({
    ...evidence,
    location: {},
    passageId: 'passage-id',
    active: true,
    archived: false,
    item: {
      ...evidence.item,
      brandId: 'brand-id',
      fileId: 'file-id',
      revision: 1,
      operationId: 'operation-id',
      runNumber: 1,
      status: 'proposed',
      reviewRevision: 1,
      reviewedBy: null,
      reviewedAt: null,
      statement: 'The owner shared private financial targets.',
      supportLevel: 'stated',
      entities: [],
      fieldHints: [],
      sensitivity: 'internal',
      confidence: 0.9,
    },
  });
  expect(proposed).toMatchObject({
    sensitivity: 'internal',
    default_public_use: 'internal',
    reviewed_by: null,
  });
});
