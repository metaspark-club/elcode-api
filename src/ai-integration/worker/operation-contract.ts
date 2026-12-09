import {
  isOperationInput,
  isOperationOutput,
  validate,
  validateOperationOutput,
} from '@elcode-org/contracts';
import type {
  OperationInputs,
  OperationOutputs,
  OperationRequest,
  OperationResult,
  OperationType,
  ValidationIssue,
} from '@elcode-org/contracts';
import { z } from 'zod';
import type { Json } from '../input-hash.js';
import type {
  AnyOperationContract,
  InvalidResult,
  OperationIdentity,
  RequestRefusal,
  ResultCheck,
  SnapshotContents,
  ValidResult,
} from './operation-handler.js';

export type { RequestRefusal, SnapshotContents } from './operation-handler.js';

export type BuiltRequest =
  { request: OperationRequest; context?: unknown } | { refused: RequestRefusal };

/**
 * Builds the request for an operation through its handler's contract. A type with no contract
 * sends its snapshot input as it is, checked only against the request envelope.
 */
export function buildOperationRequest(
  contract: AnyOperationContract | undefined,
  operation: OperationIdentity,
  snapshot: SnapshotContents,
  transport?: unknown,
): BuiltRequest {
  const built = contract
    ? contract.buildInput(operation, snapshot, transport)
    : { input: snapshot.input, context: undefined };
  if ('refused' in built) return built;
  const request = {
    schema_version: 2,
    request_id: operation.requestId,
    brand_id: operation.brandId,
    operation_type: operation.type,
    snapshot_id: operation.snapshotId,
    input_hash: `sha256:${operation.inputHash}`,
    depends_on: snapshot.dependsOn,
    input: built.input,
  };
  if (!validate('operation-request', request).valid) return { refused: 'request_invalid' };
  // The envelope schema has validated the request.
  const valid = request as OperationRequest;
  const refused = contract?.checkRequest?.(valid, snapshot, built.context);
  if (refused) return { refused };
  return built.context === undefined
    ? { request: valid }
    : { request: valid, context: built.context };
}

export function property(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && name in value
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

export function diagnosticOutput(output: unknown): Json {
  const json = z.json().safeParse(output);
  // JSON.stringify emits these escapes for characters that Postgres JSONB cannot store.
  const unsafeJson = /(^|[^\\])(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i;
  // Keep the rejected JSON as received, including keys the validator strips from its copy.
  return json.success && !unsafeJson.test(JSON.stringify(json.data)) ? (output as Json) : null;
}

export function invalidResult(
  code: InvalidResult['code'],
  errors: ValidationIssue[],
  output: unknown,
): InvalidResult {
  return { valid: false, code, details: { errors, output: diagnosticOutput(output) } };
}

export function unsafeOutput(output: unknown) {
  return invalidResult(
    'invalid_content',
    [{ path: '', message: 'must contain storable text', keyword: 'semantic' }],
    output,
  );
}

/** Checks the output against its operation's schema; `checked` replaces parts checked elsewhere. */
export function checkOutputSchema(result: OperationResult, checked: unknown = result.output) {
  const outputSchema = validateOperationOutput(result.operation_type, checked);
  return outputSchema.valid
    ? undefined
    : invalidResult('invalid_output', outputSchema.errors, result.output);
}

/**
 * A request's input, typed by the contracts guard (D-47). The request was validated when it was
 * built, so a mismatch means a contract read input it never checked: an internal error.
 */
export function checkedInput<T extends OperationType>(type: T, input: unknown): OperationInputs[T] {
  if (!isOperationInput(type, input)) throw new Error(`Unchecked ${type} input`);
  return input;
}

/**
 * An output after `checkOutputSchema` passed for it, typed by the contracts guard (D-47). A
 * mismatch means the schema check was skipped: an internal error.
 */
export function checkedOutput<T extends OperationType>(
  type: T,
  output: unknown,
): OperationOutputs[T] {
  if (!isOperationOutput(type, output)) throw new Error(`Unchecked ${type} output`);
  return output;
}

/** The accepted result with no feature value: the output must be storable JSON. */
export function storableResult(result: OperationResult): ResultCheck<ValidResult> {
  const output = diagnosticOutput(result.output);
  if (output === null) return unsafeOutput(result.output);
  return { valid: true, output, provenance: result.provenance };
}

export function validateResultEnvelope(body: unknown) {
  const validated = validate('operation-result', body);
  if (!validated.valid)
    return invalidResult('invalid_output', validated.errors, property(body, 'output'));
  return { valid: true as const, result: body as OperationResult };
}

export type ResultEnvelope = ReturnType<typeof validateResultEnvelope>;

export function validateResult(
  contract: AnyOperationContract | undefined,
  envelope: ResultEnvelope,
  request: OperationRequest,
  aiOperationId: string,
  context?: unknown,
): ResultCheck<ValidResult> {
  if (!envelope.valid) return envelope;
  const { result } = envelope;
  const identity = {
    operation_id: aiOperationId,
    request_id: request.request_id,
    brand_id: request.brand_id,
    snapshot_id: request.snapshot_id,
    input_hash: request.input_hash,
    operation_type: request.operation_type,
  } satisfies Partial<OperationResult>;
  const errors: ValidationIssue[] = [];
  for (const field of Object.keys(identity) as (keyof typeof identity)[]) {
    if (result[field] !== identity[field]) {
      errors.push({
        path: `/${field}`,
        message: 'must match the submitted operation',
        keyword: 'identity',
      });
    }
  }
  if (errors.length) return invalidResult('invalid_output', errors, result.output);
  if (contract) return contract.validate(result, request, context, aiOperationId);
  // A type with no handler has no rules to accept it by.
  return checkOutputSchema(result) ?? { valid: false, code: 'internal' };
}
