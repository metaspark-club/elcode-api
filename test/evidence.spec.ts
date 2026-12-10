import { fixtures } from '@elcode-org/contracts';
import type {
  IngestionClassifySourceOutput,
  IngestionExtractEvidenceItem,
  OperationRequest,
} from '@elcode-org/contracts';
import { validateResultEnvelope } from '../src/ai-integration/worker/operation-contract.js';
import { buildOperationRequest, validateResult } from './operation-handlers.js';
import {
  checkScreening,
  classifiedState,
  evidenceIssue,
  normalizeQuote,
} from '../src/ingestion/evidence.rules.js';
import { extractEvidence } from '../src/ingestion/ingestion.rules.js';

const classification = fixtures['ingestion-classify-source-output']?.valid[
  'happy-path'
] as IngestionClassifySourceOutput;
const item = fixtures['ingestion-extract-evidence-item']?.valid[
  'happy-path'
] as IngestionExtractEvidenceItem;
const passage = { text: item.quote, instructionLike: false };

it('accepts exact quotes after whitespace normalization and preserves case', () => {
  const text = `Heading: ${item.quote.replaceAll(' ', '\r\n\u00a0')} Footer`;
  expect(normalizeQuote(text)).toContain(item.quote);
  expect(evidenceIssue(item, { ...passage, text })).toBeUndefined();
  expect(evidenceIssue({ ...item, quote: item.quote.toUpperCase() }, passage)).toBe(
    'quote_mismatch',
  );
});

it.each([
  ['missing', undefined, 'missing_passage'],
  ['flagged', { ...passage, instructionLike: true }, 'unscreened_or_flagged_passage'],
  ['unscreened', { ...passage, instructionLike: null }, 'unscreened_or_flagged_passage'],
] as const)('drops evidence from a %s passage', (_, source, reason) => {
  expect(evidenceIssue(item, source)).toBe(reason);
});

it.each(['The sampler costs EGP 150.', 'The sampler is 150 pounds.', 'Retail price: 150.'])(
  'drops the price claim %s',
  (text) => {
    expect(evidenceIssue({ ...item, text }, passage)).toBe('price');
  },
);

it('keeps non-price numbers and price policy text', () => {
  expect(
    evidenceIssue({ ...item, text: 'Returns are accepted within 30 days.' }, passage),
  ).toBeUndefined();
  expect(
    evidenceIssue({ ...item, text: 'Our pricing policy is reviewed each May.' }, passage),
  ).toBeUndefined();
});

it('checks evidence quotes and conditions for prices', () => {
  const quote = 'The introductory rate is 750 L.E.';
  expect(evidenceIssue({ ...item, quote }, { ...passage, text: quote })).toBe('price');
  expect(evidenceIssue({ ...item, condition: 'LE 500 per month' }, passage)).toBe('price');
});

it.each([
  { valid_from: '2026-02-30' },
  { valid_to: '0000-01-01' },
  { valid_from: '2026-06-01', valid_to: '2026-05-31' },
])('drops invalid calendar dates and reversed ranges (%o)', (dates) => {
  expect(evidenceIssue({ ...item, ...dates }, passage)).toBe('invalid_date');
});

it('rejects a quote longer than 25 words even when it appears in the passage', () => {
  const quote = Array.from({ length: 26 }, () => 'word').join(' ');
  expect(evidenceIssue({ ...item, quote }, { ...passage, text: quote })).toBe('quote_too_long');
});

it.each([
  [{ readable: false }, 'needs_replacement_text'],
  [{ language_supported: false }, 'needs_english_text'],
  [{ readable: false, language_supported: false }, 'needs_replacement_text'],
])('maps classification check %o to %s', (overrides, state) => {
  expect(classifiedState({ ...classification, ...overrides })).toMatchObject({
    state,
    errorReason: expect.any(String) as unknown,
  });
});

it('requires screening to cover each input label exactly once', () => {
  const passage = { label: 'P1', text: 'Information.' };
  const result = { passage: 'P1', instruction_like: false, confidence: 0.97, quote: null };
  expect(checkScreening([passage], { results: [result] })).toBeUndefined();
  expect(checkScreening([passage], { results: [] })).toMatchObject({ path: '/results' });
  expect(checkScreening([passage], { results: [result, result] })).toMatchObject({
    path: '/results/1/passage',
  });
  expect(checkScreening([passage], { results: [{ ...result, passage: 'P2' }] })).toMatchObject({
    path: '/results/0/passage',
  });
});

it('drops an unknown type while keeping valid neighbors and rejects a malformed wrapper', () => {
  const parse = fixtures['operation-request']?.valid['parse-document'] as OperationRequest;
  const operation = {
    brandId: parse.brand_id,
    type: extractEvidence,
    requestId: parse.request_id,
    snapshotId: parse.snapshot_id,
    inputHash: parse.input_hash.slice('sha256:'.length),
  } as const;
  const snapshot = {
    input: { passages: [{ label: item.passage, text: item.quote }] },
    dependsOn: parse.depends_on,
  };
  expect(buildOperationRequest(operation, { ...snapshot, dependsOn: [] })).toEqual({
    refused: 'source_pin_count',
  });
  const built = buildOperationRequest(operation, snapshot);
  if (!('request' in built)) throw new Error('Expected a valid extraction request');
  const { request } = built;
  const id = 'extraction-test';
  const validate = (output: object) =>
    validateResult(
      validateResultEnvelope({
        schema_version: 2,
        operation_id: id,
        operation_type: request.operation_type,
        brand_id: request.brand_id,
        request_id: request.request_id,
        snapshot_id: request.snapshot_id,
        input_hash: request.input_hash,
        output,
        provenance: { prompt_version: null, model: null, pipeline_version: 'test' },
      }),
      request,
      id,
    );
  const unknownItem = { ...item, type: 'price' };
  expect(validate({ items: [item, unknownItem], dropped_items: 1 })).toMatchObject({
    valid: true,
    ingestionResult: {
      items: [item],
      serviceDropped: 1,
      dropped: [{ reason: 'invalid_item_schema', item: unknownItem }],
    },
  });
  expect(validate({ items: [item], dropped_items: -1 })).toMatchObject({
    valid: false,
    code: 'invalid_output',
  });
});
