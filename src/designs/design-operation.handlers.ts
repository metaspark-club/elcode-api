import { Injectable } from '@nestjs/common';
import { validate } from '@elcode-org/contracts';
import type {
  ContentGeneratedAsset,
  ContentGenerateVisualDraftInput,
  ContentGenerateVisualDraftOutput,
  ContentInterpretFeedbackInput,
  ContentInterpretFeedbackOutput,
  ContentRegenerateBackgroundInput,
  ContentRegenerateBackgroundOutput,
  ContentRewriteCaptionFieldInput,
  ContentRewriteCaptionFieldOutput,
  DesignDocument,
  OperationRequest,
  OperationResult,
} from '@elcode-org/contracts';
import {
  checkOutputSchema,
  diagnosticOutput,
  invalidResult,
  unsafeOutput,
} from '../ai-integration/worker/operation-contract.js';
import { ContractHandler } from '../ai-integration/worker/operation-handler.js';
import type {
  AcceptContext,
  AcceptedOperation,
  OperationContract,
  OperationHandler,
  ResultCheck,
  SnapshotContents,
  ValidResult,
} from '../ai-integration/worker/operation-handler.js';
import { checkContentInput, snapshotInput } from '../content/caption-operation.handler.js';
import {
  checkRewriteOutput,
  rewriteCaptionField,
  withSnapshotId,
} from '../content/caption.rules.js';
import {
  checkBackgroundResult,
  checkFeedbackResult,
  designAiTypes,
  designSummary,
} from './design-ai.rules.js';
import { VisualDraftResultsService } from './visual-draft-results.service.js';
import { checkVisualOutput, generateVisualDraft } from './visual-draft.rules.js';

export interface VisualDraftResult {
  output: ContentGenerateVisualDraftOutput;
  fileAssetIds: string[];
}

export interface VisualDraftValidResult extends ValidResult {
  visualResult: VisualDraftResult;
}

export interface DesignAiResult {
  generatedAssets: ContentGeneratedAsset[];
}

export interface DesignAiValidResult extends ValidResult {
  designAiResult: DesignAiResult;
}

type Run = Awaited<ReturnType<VisualDraftResultsService['lock']>>;

export const visualDraftContract: OperationContract<undefined, VisualDraftValidResult> = {
  types: [generateVisualDraft],
  buildInput: snapshotInput,
  checkRequest(request, snapshot) {
    const refused = checkContentInput(request);
    if (refused) return refused;
    const input = request.input as ContentGenerateVisualDraftInput;
    const postId = input.approved_caption.post_id;
    if (
      input.snapshot.brand_id !== request.brand_id ||
      input.snapshot.snapshot_id !== request.snapshot_id ||
      !snapshot.dependsOn.some(
        (pin) =>
          pin.record_type === 'package_version' && pin.revision === input.snapshot.package_version,
      ) ||
      !['brief_revision', 'caption_revision'].every((type) =>
        snapshot.dependsOn.some((pin) => pin.record_type === type && pin.record_id === postId),
      )
    )
      return 'input_invalid';
    return undefined;
  },
  validate(result, request, _context, aiOperationId) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    const output = diagnosticOutput(result.output);
    if (output === null || diagnosticOutput(result.provenance) === null)
      return unsafeOutput(result.output);
    const visual = result.output as ContentGenerateVisualDraftOutput;
    const checked = checkVisualOutput(
      request.input as ContentGenerateVisualDraftInput,
      visual,
      request.brand_id,
      aiOperationId,
    );
    if (checked.issue) return invalidResult('invalid_content', [checked.issue], result.output);
    return {
      valid: true,
      output,
      visualResult: { output: visual, fileAssetIds: checked.fileAssetIds },
      provenance: result.provenance,
    };
  },
};

/**
 * Pins shared by the design edits (comment, background, poster text): one design revision and one
 * caption revision of the edited post, and the snapshot's identity. `design` is the comment's
 * full document, which its request replaces with a summary.
 */
function checkDesignPins(
  request: OperationRequest,
  snapshot: SnapshotContents,
  design?: DesignDocument,
) {
  const type = request.operation_type;
  const content = request.input as
    | ContentInterpretFeedbackInput
    | ContentRegenerateBackgroundInput
    | ContentRewriteCaptionFieldInput;
  const designPins = snapshot.dependsOn.filter(
    ({ record_type }) => record_type === 'design_revision',
  );
  const designPin = designPins[0];
  const postId =
    design?.post_id ??
    ('design_document' in content ? content.design_document.post_id : designPin?.record_id);
  const captionPins = snapshot.dependsOn.filter(
    ({ record_type }) => record_type === 'caption_revision',
  );
  if (
    content.snapshot.brand_id !== request.brand_id ||
    content.snapshot.snapshot_id !== request.snapshot_id ||
    designPins.length !== 1 ||
    designPin?.record_id !== postId ||
    captionPins.length !== 1 ||
    captionPins[0]?.record_id !== postId ||
    (type !== designAiTypes.comment &&
      !snapshot.dependsOn.some(
        ({ record_type, revision }) =>
          record_type === 'package_version' && revision === content.snapshot.package_version,
      )) ||
    (type === designAiTypes.comment &&
      (!('gate' in content) || content.gate !== 'canvas' || content.remember_ticked))
  )
    return 'input_invalid' as const;
  return undefined;
}

/** Stores a design edit's checked output with the generated assets it registers. */
function designAiResult(
  result: OperationResult,
  output: unknown,
  generatedAssets: ContentGeneratedAsset[] = [],
): ResultCheck<DesignAiValidResult> {
  const json = diagnosticOutput(output);
  if (json === null || diagnosticOutput(result.provenance) === null)
    return unsafeOutput(result.output);
  return {
    valid: true,
    output: json,
    designAiResult: { generatedAssets },
    provenance: result.provenance,
  };
}

/** Comment edits and new backgrounds. The comment's context is the full design document. */
export const designEditContract: OperationContract<
  DesignDocument | undefined,
  DesignAiValidResult
> = {
  types: [designAiTypes.comment, designAiTypes.background],
  buildInput(operation, snapshot) {
    const input = withSnapshotId(snapshot.input, operation.snapshotId);
    if (operation.type !== designAiTypes.comment) return { input, context: undefined };
    const { design_document, ...feedback } = input as Record<string, unknown>;
    if (!validate('design-document', design_document).valid) return { refused: 'input_invalid' };
    const design = design_document as DesignDocument;
    return { input: { ...feedback, design_summary: designSummary(design) }, context: design };
  },
  checkRequest: (request, snapshot, design) =>
    checkContentInput(request) ?? checkDesignPins(request, snapshot, design),
  validate(result, request, design, aiOperationId) {
    // A malformed patch is dropped independently of the routing response.
    const comment = result.operation_type === designAiTypes.comment;
    const schema = checkOutputSchema(
      result,
      comment && Object.hasOwn(result.output, 'property_patch')
        ? { ...result.output, property_patch: null }
        : result.output,
    );
    if (schema) return schema;
    if (comment) {
      if (!design) return { valid: false, code: 'internal' };
      const checked = checkFeedbackResult(
        request.input as ContentInterpretFeedbackInput,
        result.output as ContentInterpretFeedbackOutput,
        design,
      );
      if (checked.issue) return invalidResult('invalid_content', [checked.issue], result.output);
      return designAiResult(result, checked.result);
    }
    const produced = result.output as ContentRegenerateBackgroundOutput;
    if (diagnosticOutput(produced) === null) return unsafeOutput(produced);
    const checked = checkBackgroundResult(
      (request.input as ContentRegenerateBackgroundInput).design_document,
      produced,
      request.brand_id,
      aiOperationId,
    );
    if (checked.issue) return invalidResult('invalid_content', [checked.issue], result.output);
    return designAiResult(result, checked.result, produced.generated_assets);
  },
};

/** Poster text rewrites: `content.rewrite_caption_field` with `target_kind: 'layer'`. */
export const posterTextContract: OperationContract<undefined, DesignAiValidResult> = {
  types: [rewriteCaptionField],
  buildInput: snapshotInput,
  checkRequest: (request, snapshot) =>
    checkContentInput(request) ?? checkDesignPins(request, snapshot),
  validate(result, request) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    const input = request.input as Extract<
      ContentRewriteCaptionFieldInput,
      { target_kind: 'layer' }
    >;
    const { options, warnings, lint, audits } = result.output as ContentRewriteCaptionFieldOutput;
    const issue = checkRewriteOutput(input, result.output);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    if (
      lint.some(({ option_index }, index) => option_index !== index + 1) ||
      audits.some(({ candidate }, index) => candidate !== String(index + 1))
    )
      return invalidResult(
        'invalid_content',
        [{ path: '/options', message: 'must match their metadata in order', keyword: 'semantic' }],
        result.output,
      );
    return designAiResult(result, { layer_id: input.layer_id, options, warnings });
  },
};

/** Lock order step 3: generation, caption saves and draft edits serialize on the post row. */
abstract class PostLockedHandler<C, V extends ValidResult> extends ContractHandler<C, V> {
  constructor(
    contract: OperationContract<C, V>,
    protected readonly visuals: VisualDraftResultsService,
  ) {
    super(contract);
  }

  lock({ brandId, id }: AcceptedOperation, _result: ValidResult, { tx }: AcceptContext) {
    return this.visuals.lock(brandId, id, tx);
  }

  ignoresRepeatedResult() {
    return true;
  }
}

@Injectable()
export class VisualDraftOperationHandler
  extends PostLockedHandler<undefined, VisualDraftValidResult>
  implements OperationHandler<undefined, VisualDraftValidResult, Run>
{
  constructor(visuals: VisualDraftResultsService) {
    super(visualDraftContract, visuals);
  }

  async accept(
    _operation: AcceptedOperation,
    { output, provenance, visualResult }: VisualDraftValidResult,
    run: Run,
    context: AcceptContext,
  ) {
    const issue = await this.visuals.register(run, visualResult, context.tx);
    if (issue) return issue;
    const fresh = await context.isFresh();
    const proposal = await context.storeProposal(output, provenance, fresh);
    if (fresh && (await this.visuals.applyFirstDesign(run, visualResult, context.tx)))
      await context.applyProposal(proposal.id);
    return undefined;
  }
}

/** Shared acceptance for design edits: register generated assets, then store the proposal. */
abstract class DesignEditHandler<C> extends PostLockedHandler<C, DesignAiValidResult> {
  async accept(
    _operation: AcceptedOperation,
    { output, provenance, designAiResult: { generatedAssets } }: DesignAiValidResult,
    run: Run,
    context: AcceptContext,
  ) {
    const issue = await this.visuals.registerGenerated(run, generatedAssets, context.tx);
    if (issue) return issue;
    await context.storeProposal(output, provenance, await context.isFresh());
    return undefined;
  }
}

@Injectable()
export class DesignAiOperationHandler
  extends DesignEditHandler<DesignDocument | undefined>
  implements OperationHandler<DesignDocument | undefined, DesignAiValidResult, Run>
{
  constructor(visuals: VisualDraftResultsService) {
    super(designEditContract, visuals);
  }
}

/** Not registered by type: the caption-field rewrite handler hands layer rewrites to it. */
@Injectable()
export class PosterTextOperationHandler
  extends DesignEditHandler<undefined>
  implements OperationHandler<undefined, DesignAiValidResult, Run>
{
  constructor(visuals: VisualDraftResultsService) {
    super(posterTextContract, visuals);
  }
}
