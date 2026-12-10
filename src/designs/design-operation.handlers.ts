import { Injectable } from '@nestjs/common';
import { validate } from '@elcode-org/contracts';
import { z } from 'zod';
import type {
  ContentGeneratedAsset,
  ContentGenerateVisualDraftOutput,
  ContentInterpretFeedbackInput,
  ContentRegenerateBackgroundInput,
  ContentRewriteCaptionFieldInput,
  DesignDocument,
  OperationRequest,
  OperationResult,
} from '@elcode-org/contracts';
import {
  checkedInput,
  checkedOutput,
  checkOutputSchema,
  diagnosticOutput,
  invalidResult,
  property,
  unsafeOutput,
} from '../ai-integration/worker/operation-contract.js';
import { ContractHandler } from '../ai-integration/worker/operation-handler.js';
import type {
  AcceptContext,
  AcceptedOperation,
  OperationContract,
  OperationHandler,
  OperationIdentity,
  RequestTransport,
  ResultCheck,
  SnapshotContents,
  ValidResult,
} from '../ai-integration/worker/operation-handler.js';
import type { AiOperation } from '../ai-integration/ai-operations.repository.js';
import { checkContentInput, snapshotInput } from '../content/caption-operation.handler.js';
import { assetId } from '../context/context-snapshot.rules.js';
import { ContextRepository } from '../context/context.repository.js';
import type { FileRevisionForPosts } from '../context/context.repository.js';
import { isEligibleForPosts } from '../sources/source-usage.rules.js';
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
import {
  checkGeneratedAsset,
  checkVisualOutput,
  cutoutPrefix,
  generateVisualDraft,
} from './visual-draft.rules.js';

export interface VisualDraftResult {
  output: ContentGenerateVisualDraftOutput;
  fileAssetIds: string[];
}

export interface VisualDraftValidResult extends ValidResult {
  visualResult: VisualDraftResult;
}

export interface DesignAiResult {
  generatedAssets: ContentGeneratedAsset[];
  cutoutSource?: { asset_id: string; source_revision_id: string };
}

export interface DesignAiValidResult extends ValidResult {
  designAiResult: DesignAiResult;
}

type Run = Awaited<ReturnType<VisualDraftResultsService['lock']>>;

/** The pinned photo revisions a visual draft or cut-out loads, with their storage keys. */
export interface PhotoTransport {
  photos: readonly FileRevisionForPosts[];
  /** True once the AI service has the request: a resumed poll keeps a photo no longer eligible. */
  resumed: boolean;
}

function photoTransport(transport: unknown): PhotoTransport {
  return (transport as PhotoTransport | undefined) ?? { photos: [], resumed: false };
}

/** Loads the snapshot's pinned photo revisions. Their storage keys must never come back. */
async function loadPhotos(
  context: ContextRepository,
  operation: AiOperation,
  snapshot: SnapshotContents,
  resumed: boolean,
): Promise<RequestTransport> {
  const photos = await context.photoRevisionsById(
    operation.brandId,
    snapshot.dependsOn.flatMap(({ record_type, record_id }) =>
      record_type === 'source_revision' ? [record_id] : [],
    ),
  );
  return {
    data: { photos, resumed } satisfies PhotoTransport,
    secrets: photos.flatMap(({ s3Key }) => (s3Key ? [s3Key] : [])),
  };
}

/** The pinned photo with this asset id and revision, if its pin matches the loaded revision. */
function pinnedPhoto(
  operation: OperationIdentity,
  snapshot: SnapshotContents,
  { photos }: PhotoTransport,
  id: string,
  revisionId: string,
) {
  const pin = snapshot.dependsOn.find(
    (dependency) =>
      dependency.record_type === 'source_revision' && dependency.record_id === revisionId,
  );
  return photos.find(
    (photo) =>
      photo.brandId === operation.brandId &&
      photo.kind === 'photo' &&
      photo.revisionId === revisionId &&
      assetId(photo.fileId) === id &&
      pin?.revision === photo.revision,
  );
}

/** Storage keys of the snapshot's candidate photos that are pinned and eligible for posts. */
function photoSources(
  operation: OperationIdentity,
  snapshot: SnapshotContents,
  transport: PhotoTransport,
  input: unknown,
) {
  // The input is not validated yet: read the candidates defensively; validation follows.
  const candidates = property(
    property(property(input, 'snapshot'), 'retrieval_candidates'),
    'photos',
  );
  if (!Array.isArray(candidates)) return [];
  return candidates.flatMap((candidate: unknown) => {
    const id = property(candidate, 'asset_id');
    const revisionId = property(candidate, 'source_revision_id');
    if (
      property(candidate, 'brand_id') !== operation.brandId ||
      typeof id !== 'string' ||
      typeof revisionId !== 'string'
    )
      return [];
    const photo = pinnedPhoto(operation, snapshot, transport, id, revisionId);
    return photo?.s3Key && isEligibleForPosts(photo, photo.usage)
      ? [{ asset_id: id, s3_key: photo.s3Key }]
      : [];
  });
}

export const visualDraftContract: OperationContract<undefined, VisualDraftValidResult> = {
  types: [generateVisualDraft],
  buildInput(operation, snapshot, transport) {
    const { input } = snapshotInput(operation, snapshot);
    const sources = photoSources(operation, snapshot, photoTransport(transport), input);
    return {
      input: sources.length ? { ...(input as object), photo_sources: sources } : input,
      context: undefined,
    };
  },
  checkRequest(request, snapshot) {
    const refused = checkContentInput(request);
    if (refused) return refused;
    const input = checkedInput(generateVisualDraft, request.input);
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
    const visual = checkedOutput(generateVisualDraft, result.output);
    const checked = checkVisualOutput(
      checkedInput(generateVisualDraft, request.input),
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
    const checkedShape =
      comment && Object.hasOwn(result.output, 'property_patch')
        ? { ...result.output, property_patch: null }
        : result.output;
    const schema = checkOutputSchema(result, checkedShape);
    if (schema) return schema;
    if (comment) {
      if (!design) return { valid: false, code: 'internal' };
      const checked = checkFeedbackResult(
        checkedInput(designAiTypes.comment, request.input),
        {
          ...checkedOutput(designAiTypes.comment, checkedShape),
          property_patch: property(result.output, 'property_patch'),
        },
        design,
      );
      if (checked.issue) return invalidResult('invalid_content', [checked.issue], result.output);
      return designAiResult(result, checked.result);
    }
    const produced = checkedOutput(designAiTypes.background, result.output);
    if (diagnosticOutput(produced) === null) return unsafeOutput(produced);
    const checked = checkBackgroundResult(
      checkedInput(designAiTypes.background, request.input).design_document,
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
    const input = checkedInput(rewriteCaptionField, request.input);
    if (input.target_kind !== 'layer') return { valid: false, code: 'internal' };
    const output = checkedOutput(rewriteCaptionField, result.output);
    const { options, warnings, lint, audits } = output;
    const issue = checkRewriteOutput(input, output);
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

const cutoutInput = z.strictObject({
  layer_id: z.string().regex(/^\S+$/u),
  asset_id: z.string(),
  source_revision_id: z.string(),
  language: z.string(),
});

/**
 * Subject cut-outs (`content.remove_background`, MI-081). The request carries the pinned photo's
 * storage key in place of the layer id, which the run keeps as its context.
 */
export const cutoutContract: OperationContract<string, DesignAiValidResult> = {
  types: [designAiTypes.remove_background],
  buildInput(operation, snapshot, transport) {
    const parsed = cutoutInput.safeParse(snapshot.input);
    if (!parsed.success) return { refused: 'input_invalid' };
    const { layer_id, ...reference } = parsed.data;
    const photos = photoTransport(transport);
    if (
      !snapshot.dependsOn.some(
        (pin) =>
          pin.record_type === 'source_revision' && pin.record_id === reference.source_revision_id,
      )
    )
      return { refused: 'source_pin_mismatch' };
    const photo = pinnedPhoto(
      operation,
      snapshot,
      photos,
      reference.asset_id,
      reference.source_revision_id,
    );
    // A resumed poll can finish with a stale proposal after the source changes.
    if (!photo?.s3Key || (!photos.resumed && !isEligibleForPosts(photo, photo.usage)))
      return { refused: 'source_photo_unavailable' };
    return { input: { ...reference, s3_key: photo.s3Key }, context: layer_id };
  },
  checkRequest: checkContentInput,
  validate(result, request, layerId) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    if (!layerId) return { valid: false, code: 'internal' };
    const { mask_asset, warnings } = checkedOutput(designAiTypes.remove_background, result.output);
    const issue = checkGeneratedAsset(mask_asset, '/mask_asset', [cutoutPrefix(request.brand_id)]);
    if (issue) return invalidResult('invalid_content', [issue], null);
    const input = checkedInput(designAiTypes.remove_background, request.input);
    const checked = designAiResult(
      result,
      { layer_id: layerId, mask_asset_id: mask_asset.asset_id, warnings },
      [mask_asset],
    );
    if (!checked.valid) return checked;
    checked.designAiResult.cutoutSource = {
      asset_id: input.asset_id,
      source_revision_id: input.source_revision_id,
    };
    return checked;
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
  constructor(
    visuals: VisualDraftResultsService,
    private readonly context: ContextRepository,
  ) {
    super(visualDraftContract, visuals);
  }

  loadTransport(operation: AiOperation, snapshot: SnapshotContents, resumed: boolean) {
    return loadPhotos(this.context, operation, snapshot, resumed);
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

/**
 * Shared acceptance for design edits: check freshness, register generated assets, then store the
 * proposal. A cut-out whose source photo changed is stored stale and registers nothing.
 */
abstract class DesignEditHandler<C> extends PostLockedHandler<C, DesignAiValidResult> {
  async accept(
    _operation: AcceptedOperation,
    { output, provenance, designAiResult: { cutoutSource, generatedAssets } }: DesignAiValidResult,
    run: Run,
    context: AcceptContext,
  ) {
    const fresh =
      (await context.isFresh()) &&
      (!cutoutSource || (await this.visuals.isCutoutSourceCurrent(run, cutoutSource, context.tx)));
    const issue =
      (!cutoutSource || fresh) &&
      (await this.visuals.registerGenerated(run, generatedAssets, context.tx));
    if (issue) return issue;
    await context.storeProposal(output, provenance, fresh);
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

@Injectable()
export class CutoutOperationHandler
  extends DesignEditHandler<string>
  implements OperationHandler<string, DesignAiValidResult, Run>
{
  constructor(
    visuals: VisualDraftResultsService,
    private readonly context: ContextRepository,
  ) {
    super(cutoutContract, visuals);
  }

  loadTransport(operation: AiOperation, snapshot: SnapshotContents, resumed: boolean) {
    return loadPhotos(this.context, operation, snapshot, resumed);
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
