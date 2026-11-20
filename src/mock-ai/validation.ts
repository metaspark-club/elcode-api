import { validate, validateOperationInput } from '@elcode-org/contracts';
import type { OperationRequest, SystemEchoInput } from '@elcode-org/contracts';
import { MockAiError } from './errors.js';

export type EchoRequest = OperationRequest & { input: SystemEchoInput };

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

export function assertEchoRequest(body: unknown): asserts body is EchoRequest {
  assertRequest(body);
  const result = validateOperationInput(body.operation_type, body.input);
  if (!result.valid) {
    throw new MockAiError(400, {
      code: 'invalid_request',
      message: 'Invalid operation input',
      retryable: false,
      details: { errors: result.errors },
    });
  }
}
