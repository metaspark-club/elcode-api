import { Inject, Injectable } from '@nestjs/common';
import { validateOperationInput } from '@elcode-org/contracts';
import {
  checkOutputSchema,
  invalidResult,
  property,
  storableResult,
} from '../ai-integration/worker/operation-contract.js';
import { acceptProposal, ContractHandler } from '../ai-integration/worker/operation-handler.js';
import type {
  AcceptContext,
  AcceptedOperation,
  AnyOperationContract,
  AnyOperationHandler,
  OperationContract,
  OperationHandler,
  OperationIdentity,
  SnapshotContents,
  ValidResult,
} from '../ai-integration/worker/operation-handler.js';
import type { OperationRequest } from '@elcode-org/contracts';
import {
  checkCaptionOutput,
  checkRewriteOutput,
  generateCaptions,
  rewriteCaptionField,
  withSnapshotId,
} from './caption.rules.js';

/**
 * The handler for poster text rewrites: `content.rewrite_caption_field` with `target_kind: 'layer'`.
 * The designs module provides it; the caption-field rewrite handler hands those requests to it.
 */
export const LAYER_REWRITE_HANDLER = Symbol('LAYER_REWRITE_HANDLER');

/** Content requests carry the context snapshot under the stored snapshot's ID. */
export function snapshotInput(operation: OperationIdentity, snapshot: SnapshotContents) {
  return { input: withSnapshotId(snapshot.input, operation.snapshotId), context: undefined };
}

export function checkContentInput(request: OperationRequest) {
  return validateOperationInput(request.operation_type, request.input).valid
    ? undefined
    : ('input_invalid' as const);
}

export const captionsHandler: OperationHandler = {
  types: [generateCaptions],
  buildInput: snapshotInput,
  checkRequest: checkContentInput,
  validate(result, request) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    const stored = storableResult(result);
    if (!stored.valid) return stored;
    const issue = checkCaptionOutput(request.input, result.output);
    return issue ? invalidResult('invalid_content', [issue], result.output) : stored;
  },
  accept: acceptProposal,
};

/** A rewrite of one caption field. A caption rewrite never pins a design revision. */
const captionRewriteContract: OperationContract = {
  types: [rewriteCaptionField],
  buildInput: snapshotInput,
  checkRequest(request, snapshot) {
    const refused = checkContentInput(request);
    if (refused) return refused;
    if (snapshot.dependsOn.some(({ record_type }) => record_type === 'design_revision'))
      return 'input_invalid';
    return undefined;
  },
  validate(result, request) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    const stored = storableResult(result);
    if (!stored.valid) return stored;
    const issue = checkRewriteOutput(request.input, result.output);
    return issue ? invalidResult('invalid_content', [issue], result.output) : stored;
  },
};

const targetsLayer = (input: unknown) => property(input, 'target_kind') === 'layer';

/**
 * `content.rewrite_caption_field` has two owners: a caption field, or poster text on the canvas
 * (`target_kind: 'layer'`), whose every step belongs to the layer handler.
 */
export function captionFieldRewriteContract(layer: AnyOperationContract): AnyOperationContract {
  const contractFor = (input: unknown): AnyOperationContract =>
    targetsLayer(input) ? layer : captionRewriteContract;
  return {
    types: [rewriteCaptionField],
    buildInput: (operation, snapshot) =>
      contractFor(snapshot.input).buildInput(operation, snapshot),
    checkRequest: (request, snapshot, context) =>
      contractFor(request.input).checkRequest?.(request, snapshot, context),
    validate: (result, request, context, aiOperationId) =>
      contractFor(request.input).validate(result, request, context, aiOperationId),
  };
}

@Injectable()
export class CaptionFieldRewriteHandler
  extends ContractHandler<unknown, ValidResult>
  implements AnyOperationHandler
{
  constructor(@Inject(LAYER_REWRITE_HANDLER) private readonly layer: AnyOperationHandler) {
    super(captionFieldRewriteContract(layer));
  }

  /** Only the layer handler's results carry design results; the caption path takes no lock. */
  private layerResult(result: ValidResult) {
    return 'designAiResult' in result;
  }

  async lock(operation: AcceptedOperation, result: ValidResult, context: AcceptContext) {
    return this.layerResult(result) ? this.layer.lock?.(operation, result, context) : undefined;
  }

  ignoresRepeatedResult(result: ValidResult) {
    return this.layerResult(result) && (this.layer.ignoresRepeatedResult?.(result) ?? false);
  }

  accept(
    operation: AcceptedOperation,
    result: ValidResult,
    locked: unknown,
    context: AcceptContext,
  ) {
    return this.layerResult(result)
      ? this.layer.accept(operation, result, locked, context)
      : acceptProposal(operation, result, locked, context);
  }
}
