import { Inject, Injectable } from '@nestjs/common';
import { validateOperationInput } from '@elcode-org/contracts';
import {
  checkedInput,
  checkedOutput,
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
    const issue = checkCaptionOutput(
      checkedInput(generateCaptions, request.input),
      checkedOutput(generateCaptions, result.output),
    );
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
    const issue = checkRewriteOutput(
      checkedInput(rewriteCaptionField, request.input),
      checkedOutput(rewriteCaptionField, result.output),
    );
    return issue ? invalidResult('invalid_content', [issue], result.output) : stored;
  },
};

/** Which owner a caption-field rewrite belongs to, read once from its input. */
export type RewriteTarget = 'caption' | 'layer';

/** A valid rewrite result, carrying the target its request was routed by. */
export type RewriteValidResult = ValidResult & { rewriteTarget: RewriteTarget };

const rewriteTarget = (input: unknown): RewriteTarget =>
  property(input, 'target_kind') === 'layer' ? 'layer' : 'caption';

/**
 * `content.rewrite_caption_field` has two owners: a caption field, or poster text on the canvas
 * (`target_kind: 'layer'`), whose every step belongs to the layer handler. Every step routes by
 * `rewriteTarget`: the build and request checks from the input, and the lock and acceptance from
 * the target the validated result carries.
 */
export function captionFieldRewriteContract(
  layer: AnyOperationContract,
): OperationContract<unknown, RewriteValidResult> {
  const contractFor = (target: RewriteTarget): AnyOperationContract =>
    target === 'layer' ? layer : captionRewriteContract;
  return {
    types: [rewriteCaptionField],
    buildInput: (operation, snapshot) =>
      contractFor(rewriteTarget(snapshot.input)).buildInput(operation, snapshot),
    checkRequest: (request, snapshot, context) =>
      contractFor(rewriteTarget(request.input)).checkRequest?.(request, snapshot, context),
    validate: (result, request, context, aiOperationId) => {
      const target = rewriteTarget(request.input);
      const checked = contractFor(target).validate(result, request, context, aiOperationId);
      return checked.valid ? { ...checked, rewriteTarget: target } : checked;
    },
  };
}

@Injectable()
export class CaptionFieldRewriteHandler
  extends ContractHandler<unknown, RewriteValidResult>
  implements OperationHandler<unknown, RewriteValidResult, unknown>
{
  constructor(@Inject(LAYER_REWRITE_HANDLER) private readonly layer: AnyOperationHandler) {
    super(captionFieldRewriteContract(layer));
  }

  /** The caption path takes no lock and rejects a repeated result; the layer path is the layer handler's. */
  async lock(operation: AcceptedOperation, result: RewriteValidResult, context: AcceptContext) {
    return result.rewriteTarget === 'layer'
      ? this.layer.lock?.(operation, result, context)
      : undefined;
  }

  ignoresRepeatedResult(result: RewriteValidResult) {
    return (
      result.rewriteTarget === 'layer' && (this.layer.ignoresRepeatedResult?.(result) ?? false)
    );
  }

  accept(
    operation: AcceptedOperation,
    result: RewriteValidResult,
    locked: unknown,
    context: AcceptContext,
  ) {
    return result.rewriteTarget === 'layer'
      ? this.layer.accept(operation, result, locked, context)
      : acceptProposal(operation, result, locked, context);
  }
}
