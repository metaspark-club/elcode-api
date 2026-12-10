import { fixtures } from '@elcode-org/contracts';
import type { IngestionParseDocumentOutput, OperationRequest } from '@elcode-org/contracts';
import { validateResultEnvelope } from '../src/ai-integration/worker/operation-contract.js';
import { buildOperationRequest, validateResult } from './operation-handlers.js';
import { parseFailure, parsedState, parseDocument } from '../src/ingestion/ingestion.rules.js';

const output = fixtures['ingestion-parse-document-output']?.valid[
  'happy-path'
] as IngestionParseDocumentOutput;
const request = fixtures['operation-request']?.valid['parse-document'] as OperationRequest;
const limits = { maxPages: 200, minTextCoverage: 0.2 };
const aiId = 'ingestion-test';
const envelope = {
  schema_version: 2,
  operation_type: parseDocument,
  operation_id: aiId,
  request_id: request.request_id,
  brand_id: request.brand_id,
  snapshot_id: request.snapshot_id,
  input_hash: request.input_hash,
  provenance: { prompt_version: null, model: null, pipeline_version: 'test' },
};

function check(value: unknown) {
  return validateResult(validateResultEnvelope({ ...envelope, output: value }), request, aiId);
}

it('accepts parse output with no echoed source revision and continues analysing English text', () => {
  expect(check(output)).toMatchObject({
    valid: true,
    ingestionResult: { type: parseDocument, output },
  });
  expect(parsedState(output, limits)).toMatchObject({ state: 'analysing', errorReason: null });
  expect(parsedState({ ...output, language: 'en-GB' }, limits).state).toBe('analysing');
});

it('uses the request pin and refuses a mismatched source revision ID', () => {
  const operation = {
    brandId: request.brand_id,
    type: parseDocument,
    requestId: request.request_id,
    snapshotId: request.snapshot_id,
    inputHash: request.input_hash.slice('sha256:'.length),
  } satisfies Parameters<typeof buildOperationRequest>[0];
  const input = {
    text: 'An English sentence.',
    source_revision_id: request.depends_on[0]?.record_id,
  };
  const snapshot = { input, dependsOn: request.depends_on };
  expect(buildOperationRequest(operation, snapshot)).toMatchObject({
    request: { depends_on: request.depends_on },
  });
  expect(
    buildOperationRequest(operation, {
      ...snapshot,
      input: { ...input, source_revision_id: request.snapshot_id },
    }),
  ).toEqual({ refused: 'source_pin_mismatch' });
  expect(buildOperationRequest(operation, { ...snapshot, dependsOn: [] })).toEqual({
    refused: 'source_pin_count',
  });
  expect(
    validateResult(
      validateResultEnvelope({
        ...envelope,
        snapshot_id: request.brand_id,
        output,
      }),
      request,
      aiId,
    ),
  ).toMatchObject({ valid: false, code: 'invalid_output' });
});

it.each([0, 0.95])('requests replacement text without passages at coverage %s', (text_coverage) => {
  const unreadable = { ...output, passages: [], text_coverage, language: 'und' };
  expect(check(unreadable)).toMatchObject({ valid: true });
  expect(parsedState(unreadable, limits)).toMatchObject({
    state: 'needs_replacement_text',
    warning: null,
  });
});

it('allows the page limit inclusively and stops a larger document before language checks', () => {
  expect(parsedState({ ...output, page_count: 200 }, limits).state).toBe('analysing');
  expect(parsedState({ ...output, page_count: 201, language: 'es' }, limits)).toEqual({
    state: 'needs_replacement_text',
    errorReason: 'too many pages (limit 200)',
    warning: null,
  });
});

it.each([
  [0, 'parts of this file have no text layer'],
  [0.19, 'parts of this file have no text layer'],
  [0.2, null],
] as const)('continues with passages at coverage %s', (text_coverage, warning) => {
  expect(parsedState({ ...output, text_coverage }, limits)).toEqual({
    state: 'analysing',
    errorReason: null,
    warning,
  });
});

it('accepts readable non-English text and requests English text', () => {
  const nonEnglish = { ...output, language: 'es' };
  expect(check(nonEnglish)).toMatchObject({ valid: true });
  expect(parsedState(nonEnglish, limits).state).toBe('needs_english_text');
  expect(parsedState(nonEnglish, limits).errorReason).toContain('English');
});

it('rejects duplicate ordinals, out-of-range pages, reversed ranges, and blank headings', () => {
  const passage = output.passages[0];
  if (!passage) throw new Error('Parse fixture is missing its passage');
  expect(check({ ...output, passages: [passage, passage] })).toMatchObject({
    valid: false,
    code: 'invalid_content',
    details: { errors: [{ path: '/passages/1/ordinal' }] },
  });
  for (const locator of [
    { page: 3 },
    { page: 2, page_end: 1 },
    { page_end: 1 },
    { heading_path: [' '] },
  ]) {
    expect(check({ ...output, passages: [{ ...passage, locator }] })).toMatchObject({
      valid: false,
      code: 'invalid_content',
      details: { errors: [{ path: '/passages/0/locator' }] },
    });
  }
});

it('rejects text that Postgres cannot store and records a safe diagnostic', () => {
  const passage = output.passages[0];
  expect(
    check({ ...output, passages: [{ ...passage, text: 'text\0that cannot be stored' }] }),
  ).toMatchObject({
    valid: false,
    code: 'invalid_content',
    details: { output: null },
  });
});

it.each([
  ['no_text_layer', 'scanned image without text; paste the text'],
  ['file_unreadable', 'The file could not be read. Paste its text to continue.'],
  [
    'unsupported_file_type',
    'The parser cannot open this type of file. Paste its text to continue.',
  ],
  ['file_too_large', 'too many pages (limit 150)'],
])('maps terminal %s to replacement text with a plain reason', (code, errorReason) => {
  const outcome = parseFailure('Operation failed.', { code, maxPages: 150 });
  expect(outcome).toEqual({ state: 'needs_replacement_text', errorReason });
});

it('maps exhausted, timed out, and unrecognized remote errors to failed', () => {
  expect(parseFailure('Operation timed out.')).toEqual({
    state: 'failed',
    errorReason: 'Operation timed out.',
  });
  expect(parseFailure('Retries exhausted.').state).toBe('failed');
  expect(
    parseFailure('Operation failed.', { code: 'unsupported_operation', maxPages: 200 }).state,
  ).toBe('failed');
});
