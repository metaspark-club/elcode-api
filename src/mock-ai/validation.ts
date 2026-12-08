import { validate, validateOperationInput } from '@elcode-org/contracts';
import type {
  ContentRegenerateBackgroundInput,
  ContentRemoveBackgroundInput,
  OperationRequest,
  SystemEchoInput,
} from '@elcode-org/contracts';
import { designAiTypes } from '../designs/design-ai.rules.js';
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
  assertDesignPin(body);
  if (body.operation_type === designAiTypes.remove_background) {
    const { source_revision_id } = body.input as ContentRemoveBackgroundInput;
    if (
      body.depends_on.filter(
        (pin) => pin.record_type === 'source_revision' && pin.record_id === source_revision_id,
      ).length !== 1
    )
      throw new MockAiError(422, {
        code: 'invalid_request',
        message: 'Source pin must match the photo revision',
        retryable: false,
      });
  }
}

/** The AI service rejects a design whose version differs from its design_revision pin. */
function assertDesignPin(request: OperationRequest) {
  if (request.operation_type !== 'content.regenerate_background') return;
  const { version } = (request.input as ContentRegenerateBackgroundInput).design_document;
  if (
    request.depends_on.some(
      (pin) => pin.record_type === 'design_revision' && pin.revision !== version,
    )
  ) {
    throw new MockAiError(422, {
      code: 'invalid_request',
      message: 'Design pin must match the embedded design version',
      retryable: false,
    });
  }
}

/** The test scenario marker; only `system.echo` inputs carry one. */
export function echoScenario(request: MockRequest): SystemEchoInput['mock_scenario'] {
  return request.operation_type === 'system.echo'
    ? (request.input as SystemEchoInput).mock_scenario
    : undefined;
}
