import { validate, validateOperationOutput } from '@elcode-org/contracts';
import type { OperationRequest, OperationResult, ValidationIssue } from '@elcode-org/contracts';
import { z } from 'zod';
import type { AiOperation } from '../ai-operations.repository.js';
import type { Dependency, Json } from '../input-hash.js';

interface SnapshotContents {
  input: Json;
  dependsOn: Dependency[];
}

export function buildOperationRequest(
  operation: Pick<AiOperation, 'brandId' | 'requestId' | 'type' | 'snapshotId' | 'inputHash'>,
  snapshot: SnapshotContents,
): OperationRequest | undefined {
  const request = {
    schema_version: 2,
    request_id: operation.requestId,
    brand_id: operation.brandId,
    operation_type: operation.type,
    snapshot_id: operation.snapshotId,
    input_hash: `sha256:${operation.inputHash}`,
    depends_on: snapshot.dependsOn,
    input: snapshot.input,
  };
  return validate('operation-request', request).valid ? (request as OperationRequest) : undefined;
}

interface InvalidResult {
  valid: false;
  code: 'invalid_output' | 'invalid_content';
  details: { errors: ValidationIssue[]; output: Json };
}

function property(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && name in value
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

type SemanticRule = (input: unknown, output: unknown) => ValidationIssue | undefined;

const semanticRules = new Map<OperationRequest['operation_type'], SemanticRule>([
  [
    'system.echo',
    (input, output) =>
      property(input, 'message') === property(output, 'message')
        ? undefined
        : { path: '/message', message: 'must equal the input message', keyword: 'semantic' },
  ],
]);

function invalidResult(
  code: InvalidResult['code'],
  errors: ValidationIssue[],
  output: unknown,
): InvalidResult {
  const json = z.json().safeParse(output);
  // Keep the rejected JSON as received, including keys the validator strips from its copy.
  return {
    valid: false,
    code,
    details: { errors, output: json.success ? (output as Json) : null },
  };
}

export function validateResultEnvelope(body: unknown) {
  const validated = validate('operation-result', body);
  if (!validated.valid)
    return invalidResult('invalid_output', validated.errors, property(body, 'output'));
  return { valid: true as const, result: body as OperationResult };
}

export type ResultEnvelope = ReturnType<typeof validateResultEnvelope>;

export function validateResult(
  envelope: ResultEnvelope,
  request: OperationRequest,
  aiOperationId: string,
) {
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
  const outputSchema = validateOperationOutput(result.operation_type, result.output);
  if (!outputSchema.valid)
    return invalidResult('invalid_output', outputSchema.errors, result.output);
  const rule = semanticRules.get(result.operation_type);
  if (!rule) return { valid: false as const, code: 'internal' as const };
  const issue = rule(request.input, result.output);
  if (issue) return invalidResult('invalid_content', [issue], result.output);
  return { valid: true as const, output: result.output as Json, provenance: result.provenance };
}
