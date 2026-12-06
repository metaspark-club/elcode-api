import { validate, validateOperationInput } from '@elcode-org/contracts';
import type { OperationRequest, SystemEchoInput } from '@elcode-org/contracts';
import {
  describePhoto,
  parseDocument,
  signedFileInputForSchema,
} from '../ingestion/ingestion.rules.js';
import { isContentOperation } from './content.js';
import { MockAiError } from './errors.js';
import { isIngestionOperation } from './ingestion.js';

export type MockRequest = OperationRequest;

function assertRequest(body: unknown): asserts body is OperationRequest {
  const result = validate('operation-request', body);
  if (!result.valid) {
    throw new MockAiError(400, {
      code: 'invalid_request',
      message: 'Invalid operation request',
      retryable: false,
      details: { errors: result.errors },
    });
  }
}

function inputForSchema(request: OperationRequest) {
  const { input, operation_type: type } = request;
  return type === parseDocument || type === describePhoto ? signedFileInputForSchema(input) : input;
}

/** The mock answers `system.echo`, the ingestion and the text content operations (D-36). */
export function assertMockRequest(body: unknown): asserts body is MockRequest {
  assertRequest(body);
  if (
    body.operation_type !== 'system.echo' &&
    !isIngestionOperation(body.operation_type) &&
    !isContentOperation(body.operation_type)
  ) {
    throw new MockAiError(400, {
      code: 'unsupported_operation',
      message: 'The mock does not answer this operation type',
      retryable: false,
    });
  }
  const result = validateOperationInput(body.operation_type, inputForSchema(body));
  if (!result.valid) {
    throw new MockAiError(400, {
      code: 'invalid_request',
      message: 'Invalid operation input',
      retryable: false,
      details: { errors: result.errors },
    });
  }
}

/** The test scenario marker; only `system.echo` inputs carry one. */
export function echoScenario(request: MockRequest): SystemEchoInput['mock_scenario'] {
  return request.operation_type === 'system.echo'
    ? (request.input as SystemEchoInput).mock_scenario
    : undefined;
}
