import { validate, validateOperationInput, validateOperationOutput } from '@elcode-org/contracts';
import type {
  ContentGeneratedAsset,
  ContentGenerateVisualDraftInput,
  ContentGenerateVisualDraftOutput,
  ContentInterpretFeedbackInput,
  ContentInterpretFeedbackOutput,
  ContentRegenerateBackgroundInput,
  ContentRegenerateBackgroundOutput,
  ContentRemoveBackgroundInput,
  ContentRemoveBackgroundOutput,
  ContentRewriteCaptionFieldInput,
  ContentRewriteCaptionFieldOutput,
  DesignDocument,
  IngestionClassifySourceOutput,
  IngestionDescribePhotoOutput,
  IngestionDetectConflictsInput,
  IngestionDetectConflictsOutput,
  IngestionAnalyseAnswersInput,
  IngestionAnalyseAnswersOutput,
  IngestionSuggestAnswersInput,
  IngestionSuggestAnswersOutput,
  IngestionExtractEvidenceInput,
  IngestionExtractEvidenceItem,
  IngestionExtractEvidenceOutput,
  IngestionGenerateQuestionsInput,
  IngestionGenerateQuestionsOutput,
  IngestionParseDocumentOutput,
  IngestionScreenPassagesInput,
  IngestionScreenPassagesOutput,
  OperationRequest,
  OperationResult,
  ValidationIssue,
} from '@elcode-org/contracts';
import { z } from 'zod';
import {
  checkCaptionOutput,
  checkRewriteOutput,
  generateCaptions,
  rewriteCaptionField,
  withSnapshotId,
} from '../../content/caption.rules.js';
import { assetId } from '../../context/context-snapshot.rules.js';
import type { FileRevisionForPosts } from '../../context/context.repository.js';
import {
  checkBackgroundResult,
  checkFeedbackResult,
  designAiTypes,
  designSummary,
} from '../../designs/design-ai.rules.js';
import {
  checkGeneratedAsset,
  checkVisualOutput,
  cutoutPrefix,
  generateVisualDraft,
} from '../../designs/visual-draft.rules.js';
import { checkScreening } from '../../ingestion/evidence.rules.js';
import {
  checkParseOutput,
  classifySource,
  describePhoto,
  extractEvidence,
  isProcessingOperation,
  parseDocument,
  screenPassages,
  signedFileInputForSchema,
} from '../../ingestion/ingestion.rules.js';
import { checkPhotoDescription } from '../../ingestion/photo-description.rules.js';
import { isEligibleForPosts } from '../../sources/source-usage.rules.js';
import { checkConflictResults, detectConflicts } from '../../knowledge/conflict-detection.rules.js';
import {
  checkFollowUpOutput,
  generateQuestions,
} from '../../knowledge/follow-up-question.rules.js';
import {
  analyseAnswers,
  checkAnalysis,
  checkSuggestions,
  completeUnanswerable,
  isStrategyAiOperation,
  suggestAnswers,
} from '../../strategy/strategy-ai.rules.js';
import type { StrategyAiResult } from '../../strategy/strategy-ai-results.service.js';
import type { AiOperation } from '../ai-operations.repository.js';
import type { Dependency, Json } from '../input-hash.js';

interface SnapshotContents {
  input: Json;
  dependsOn: Dependency[];
}

/** Content operations whose input embeds the context snapshot under the stored snapshot's ID. */
const embedsSnapshot = (type: string) =>
  type === generateCaptions ||
  type === rewriteCaptionField ||
  type === generateVisualDraft ||
  type === designAiTypes.comment ||
  type === designAiTypes.background;

/** Why the worker refused to send an operation. A code only: never values from the input. */
export type RequestRefusal =
  | 'request_invalid'
  | 'input_invalid'
  | 'statement_not_pinned'
  | 'source_pin_count'
  | 'source_pin_mismatch'
  | 'source_photo_unavailable'
  | 'answer_pins_mismatch';

export type BuiltRequest =
  | { request: OperationRequest; feedbackDesign?: DesignDocument; cutoutLayerId?: string }
  | { refused: RequestRefusal };

const cutoutInput = z.strictObject({
  layer_id: z.string().regex(/^\S+$/u),
  asset_id: z.string(),
  source_revision_id: z.string(),
  language: z.string(),
});

export function buildOperationRequest(
  operation: Pick<AiOperation, 'brandId' | 'requestId' | 'type' | 'snapshotId' | 'inputHash'>,
  snapshot: SnapshotContents,
  photos: readonly FileRevisionForPosts[] = [],
  alreadySubmitted = false,
): BuiltRequest {
  const refused = (reason: RequestRefusal): BuiltRequest => ({ refused: reason });
  let input: unknown = embedsSnapshot(operation.type)
    ? withSnapshotId(snapshot.input, operation.snapshotId)
    : snapshot.input;
  let feedbackDesign: DesignDocument | undefined;
  let cutoutLayerId: string | undefined;
  const photoPin = (id: string) =>
    snapshot.dependsOn.find((pin) => pin.record_type === 'source_revision' && pin.record_id === id);
  const pinnedPhoto = (id: string, revisionId: string) =>
    photos.find(
      (photo) =>
        photo.brandId === operation.brandId &&
        photo.kind === 'photo' &&
        photo.revisionId === revisionId &&
        assetId(photo.fileId) === id &&
        photoPin(revisionId)?.revision === photo.revision,
    );
  if (operation.type === designAiTypes.remove_background) {
    const parsed = cutoutInput.safeParse(input);
    if (!parsed.success) return refused('input_invalid');
    const { layer_id, ...reference } = parsed.data;
    if (!photoPin(reference.source_revision_id)) return refused('source_pin_mismatch');
    const photo = pinnedPhoto(reference.asset_id, reference.source_revision_id);
    // A resumed poll can finish with a stale proposal after the source changes.
    if (!photo?.s3Key || (!alreadySubmitted && !isEligibleForPosts(photo, photo.usage)))
      return refused('source_photo_unavailable');
    input = { ...reference, s3_key: photo.s3Key };
    cutoutLayerId = layer_id;
  }
  if (operation.type === designAiTypes.comment) {
    const { design_document, ...feedback } = input as Record<string, unknown>;
    if (!validate('design-document', design_document).valid) return refused('input_invalid');
    feedbackDesign = design_document as DesignDocument;
    input = { ...feedback, design_summary: designSummary(feedbackDesign) };
  }
  const request = {
    schema_version: 2,
    request_id: operation.requestId,
    brand_id: operation.brandId,
    operation_type: operation.type,
    snapshot_id: operation.snapshotId,
    input_hash: `sha256:${operation.inputHash}`,
    depends_on: snapshot.dependsOn,
    input,
  };
  if (!validate('operation-request', request).valid) return refused('request_invalid');
  if (
    (embedsSnapshot(operation.type) || operation.type === designAiTypes.remove_background) &&
    !validateOperationInput(operation.type, request.input).valid
  )
    return refused('input_invalid');
  if (operation.type === generateVisualDraft) {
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
      return refused('input_invalid');
    const photoSources = input.snapshot.retrieval_candidates.photos.flatMap((candidate) => {
      if (candidate.brand_id !== operation.brandId) return [];
      const photo = pinnedPhoto(candidate.asset_id, candidate.source_revision_id);
      return photo?.s3Key && isEligibleForPosts(photo, photo.usage)
        ? [{ asset_id: candidate.asset_id, s3_key: photo.s3Key }]
        : [];
    });
    if (photoSources.length) {
      request.input = { ...input, photo_sources: photoSources };
      if (!validateOperationInput(operation.type, request.input).valid)
        return refused('input_invalid');
    }
  }
  if (
    operation.type === designAiTypes.comment ||
    operation.type === designAiTypes.background ||
    (operation.type === rewriteCaptionField && property(input, 'target_kind') === 'layer')
  ) {
    const content = input as
      | ContentInterpretFeedbackInput
      | ContentRegenerateBackgroundInput
      | ContentRewriteCaptionFieldInput;
    const designPins = snapshot.dependsOn.filter(
      ({ record_type }) => record_type === 'design_revision',
    );
    const designPin = designPins[0];
    const postId =
      feedbackDesign?.post_id ??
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
      (operation.type !== designAiTypes.comment &&
        !snapshot.dependsOn.some(
          ({ record_type, revision }) =>
            record_type === 'package_version' && revision === content.snapshot.package_version,
        )) ||
      (operation.type === designAiTypes.comment &&
        (!('gate' in content) || content.gate !== 'canvas' || content.remember_ticked))
    )
      return refused('input_invalid');
  } else if (
    operation.type === rewriteCaptionField &&
    snapshot.dependsOn.some(({ record_type }) => record_type === 'design_revision')
  ) {
    return refused('input_invalid');
  }
  if (operation.type === detectConflicts) {
    if (!validateOperationInput(detectConflicts, snapshot.input).valid)
      return refused('input_invalid');
    const validatedInput: unknown = snapshot.input;
    const input = validatedInput as IngestionDetectConflictsInput;
    const statementIds = new Set(
      snapshot.dependsOn
        .filter(({ record_type }) => record_type === 'fact' || record_type === 'evidence')
        .map(({ record_id }) => record_id),
    );
    if (input.clusters.some(({ statements }) => statements.some(({ id }) => !statementIds.has(id))))
      return refused('statement_not_pinned');
  }
  if (
    operation.type === generateQuestions &&
    !validateOperationInput(generateQuestions, snapshot.input).valid
  )
    return refused('input_invalid');
  if (isProcessingOperation(operation.type)) {
    const pins = snapshot.dependsOn.filter(({ record_type }) => record_type === 'source_revision');
    if (pins.length !== 1) return refused('source_pin_count');
    if (operation.type === parseDocument) {
      if (pins[0]?.record_id !== property(snapshot.input, 'source_revision_id'))
        return refused('source_pin_mismatch');
    } else if (operation.type === describePhoto) {
      if (pins[0]?.record_id !== property(snapshot.input, 'source_revision_id'))
        return refused('source_pin_mismatch');
      if (!validateOperationInput(describePhoto, signedFileInputForSchema(snapshot.input)).valid)
        return refused('input_invalid');
    } else if (!validateOperationInput(operation.type, snapshot.input).valid)
      return refused('input_invalid');
  }
  if (isStrategyAiOperation(operation.type)) {
    if (!validateOperationInput(operation.type, snapshot.input).valid)
      return refused('input_invalid');
    if (operation.type === analyseAnswers) {
      // The operation-specific contract above validated the snapshot input.
      const { answers } = (request as OperationRequest).input as IngestionAnalyseAnswersInput;
      const ids = new Set(answers.map(({ answer_id }) => answer_id));
      for (const pin of snapshot.dependsOn) {
        if (pin.record_type !== 'answer_revision' || !ids.delete(pin.record_id))
          return refused('answer_pins_mismatch');
      }
      if (ids.size > 0 || answers.length !== snapshot.dependsOn.length)
        return refused('answer_pins_mismatch');
    }
  }
  return {
    request: request as OperationRequest,
    ...(feedbackDesign && { feedbackDesign }),
    ...(cutoutLayerId && { cutoutLayerId }),
  };
}

interface InvalidResult {
  valid: false;
  code: 'invalid_output' | 'invalid_content';
  details: { errors: ValidationIssue[]; output: Json };
}

export interface DroppedEvidence {
  reason: string;
  item: Json;
}

export interface ConflictResult {
  input: IngestionDetectConflictsInput;
  output: IngestionDetectConflictsOutput;
}

export interface VisualDraftResult {
  output: ContentGenerateVisualDraftOutput;
  fileAssetIds: string[];
}

export interface DesignAiResult {
  generatedAssets: ContentGeneratedAsset[];
  cutoutSource?: { asset_id: string; source_revision_id: string };
}

export type IngestionResult =
  | { type: typeof parseDocument; output: IngestionParseDocumentOutput }
  | { type: typeof screenPassages; output: IngestionScreenPassagesOutput }
  | { type: typeof classifySource; output: IngestionClassifySourceOutput }
  | { type: typeof describePhoto; output: IngestionDescribePhotoOutput }
  | {
      type: typeof extractEvidence;
      input: IngestionExtractEvidenceInput;
      items: IngestionExtractEvidenceItem[];
      serviceDropped: number;
      dropped: DroppedEvidence[];
    };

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

export function diagnosticOutput(output: unknown): Json {
  const json = z.json().safeParse(output);
  // JSON.stringify emits these escapes for characters that Postgres JSONB cannot store.
  const unsafeJson = /(^|[^\\])(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i;
  // Keep the rejected JSON as received, including keys the validator strips from its copy.
  return json.success && !unsafeJson.test(JSON.stringify(json.data)) ? (output as Json) : null;
}

function invalidResult(
  code: InvalidResult['code'],
  errors: ValidationIssue[],
  output: unknown,
): InvalidResult {
  return { valid: false, code, details: { errors, output: diagnosticOutput(output) } };
}

function unsafeOutput(output: unknown) {
  return invalidResult(
    'invalid_content',
    [{ path: '', message: 'must contain storable text', keyword: 'semantic' }],
    output,
  );
}

function extractResult(result: OperationResult, input: IngestionExtractEvidenceInput) {
  const rawItems = property(result.output, 'items');
  // Check the wrapper independently so an invalid item cannot discard the valid items.
  const shape = validateOperationOutput(
    extractEvidence,
    Array.isArray(rawItems) ? { ...result.output, items: [] } : result.output,
  );
  if (!shape.valid) return invalidResult('invalid_output', shape.errors, result.output);
  const { dropped_items } = result.output as IngestionExtractEvidenceOutput;
  if (!Number.isSafeInteger(dropped_items) || !Array.isArray(rawItems))
    return unsafeOutput(result.output);
  const items: IngestionExtractEvidenceItem[] = [];
  const dropped: DroppedEvidence[] = [];
  for (const rawItem of rawItems) {
    const checked = validate('ingestion-extract-evidence-item', rawItem);
    const item = diagnosticOutput(rawItem);
    if (checked.valid && item !== null) {
      items.push(rawItem as IngestionExtractEvidenceItem);
    } else {
      dropped.push({ reason: checked.valid ? 'invalid_text' : 'invalid_item_schema', item });
    }
  }
  return acceptedIngestion(result, {
    type: extractEvidence,
    input,
    items,
    serviceDropped: dropped_items,
    dropped,
  });
}

function acceptedIngestion(result: OperationResult, ingestionResult: IngestionResult) {
  return {
    valid: true as const,
    output: diagnosticOutput(result.output),
    ingestionResult,
    provenance: result.provenance,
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
  feedbackDesign?: DesignDocument,
  cutoutLayerId?: string,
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
  if (isProcessingOperation(result.operation_type) && diagnosticOutput(result.provenance) === null)
    return unsafeOutput(result.output);
  if (result.operation_type === extractEvidence) {
    // buildOperationRequest already validated the ingestion input for this operation.
    return extractResult(result, request.input as IngestionExtractEvidenceInput);
  }
  // A malformed patch is dropped independently of the routing response.
  const feedback =
    result.operation_type === designAiTypes.comment &&
    Object.hasOwn(result.output, 'property_patch');
  const outputSchema = validateOperationOutput(
    result.operation_type,
    feedback ? { ...result.output, property_patch: null } : result.output,
  );
  if (!outputSchema.valid)
    return invalidResult('invalid_output', outputSchema.errors, result.output);
  if (result.operation_type === detectConflicts) {
    const output = diagnosticOutput(result.output);
    if (output === null || diagnosticOutput(result.provenance) === null)
      return unsafeOutput(result.output);
    const conflictResult: ConflictResult = {
      input: request.input as IngestionDetectConflictsInput,
      output: result.output as IngestionDetectConflictsOutput,
    };
    const issue = checkConflictResults(conflictResult.input, conflictResult.output);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return { valid: true as const, output, conflictResult, provenance: result.provenance };
  }
  if (result.operation_type === generateQuestions) {
    const output = diagnosticOutput(result.output);
    if (output === null || diagnosticOutput(result.provenance) === null)
      return unsafeOutput(result.output);
    // The input and output were checked against the installed operation schemas.
    const followUpResult = result.output as IngestionGenerateQuestionsOutput;
    const issue = checkFollowUpOutput(
      request.input as IngestionGenerateQuestionsInput,
      followUpResult,
    );
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return { valid: true as const, output, followUpResult, provenance: result.provenance };
  }
  if (result.operation_type === parseDocument) {
    // The operation-specific schema has validated this output.
    const parsedDocument = result.output as IngestionParseDocumentOutput;
    const issue = checkParseOutput(parsedDocument);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return acceptedIngestion(result, { type: parseDocument, output: parsedDocument });
  }
  if (result.operation_type === screenPassages) {
    const output = result.output as IngestionScreenPassagesOutput;
    const { passages } = request.input as IngestionScreenPassagesInput;
    const issue = checkScreening(passages, output);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return acceptedIngestion(result, { type: screenPassages, output });
  }
  if (result.operation_type === classifySource) {
    if (diagnosticOutput(result.output) === null) return unsafeOutput(result.output);
    return acceptedIngestion(result, {
      type: classifySource,
      output: result.output as IngestionClassifySourceOutput,
    });
  }
  if (result.operation_type === describePhoto) {
    const output = result.output as IngestionDescribePhotoOutput;
    const issue = checkPhotoDescription(output);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return acceptedIngestion(result, { type: describePhoto, output });
  }
  if (result.operation_type === suggestAnswers || result.operation_type === analyseAnswers) {
    const output = diagnosticOutput(result.output);
    if (output === null || diagnosticOutput(result.provenance) === null)
      return unsafeOutput(result.output);
    const strategyResult: StrategyAiResult =
      result.operation_type === suggestAnswers
        ? { type: suggestAnswers, output: result.output as IngestionSuggestAnswersOutput }
        : { type: analyseAnswers, output: result.output as IngestionAnalyseAnswersOutput };
    const issue =
      strategyResult.type === suggestAnswers
        ? checkSuggestions(request.input as IngestionSuggestAnswersInput, strategyResult.output)
        : checkAnalysis(request.input as IngestionAnalyseAnswersInput, strategyResult.output);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    if (strategyResult.type === suggestAnswers) {
      const completed = completeUnanswerable(
        request.input as IngestionSuggestAnswersInput,
        strategyResult.output,
      );
      return {
        valid: true as const,
        output: {
          ...completed,
          suggestions: completed.suggestions.map((suggestion) => ({ ...suggestion })),
        },
        strategyResult: { type: suggestAnswers, output: completed } satisfies StrategyAiResult,
        provenance: result.provenance,
      };
    }
    return { valid: true as const, output, strategyResult, provenance: result.provenance };
  }
  if (result.operation_type === generateVisualDraft) {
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
      valid: true as const,
      output,
      visualResult: {
        output: visual,
        fileAssetIds: checked.fileAssetIds,
      } satisfies VisualDraftResult,
      provenance: result.provenance,
    };
  }
  if (
    result.operation_type === designAiTypes.comment ||
    result.operation_type === designAiTypes.background ||
    result.operation_type === designAiTypes.remove_background ||
    (result.operation_type === rewriteCaptionField &&
      property(request.input, 'target_kind') === 'layer')
  ) {
    const designAiResult: DesignAiResult = { generatedAssets: [] };
    let output: unknown;
    if (result.operation_type === designAiTypes.comment) {
      if (!feedbackDesign) return { valid: false as const, code: 'internal' as const };
      const checked = checkFeedbackResult(
        request.input as ContentInterpretFeedbackInput,
        result.output as ContentInterpretFeedbackOutput,
        feedbackDesign,
      );
      if (checked.issue) return invalidResult('invalid_content', [checked.issue], result.output);
      output = checked.result;
    } else if (result.operation_type === designAiTypes.background) {
      const produced = result.output as ContentRegenerateBackgroundOutput;
      if (diagnosticOutput(produced) === null) return unsafeOutput(produced);
      const checked = checkBackgroundResult(
        (request.input as ContentRegenerateBackgroundInput).design_document,
        produced,
        request.brand_id,
        aiOperationId,
      );
      if (checked.issue) return invalidResult('invalid_content', [checked.issue], result.output);
      output = checked.result;
      designAiResult.generatedAssets = produced.generated_assets;
    } else if (result.operation_type === designAiTypes.remove_background) {
      if (!cutoutLayerId) return { valid: false as const, code: 'internal' as const };
      const { mask_asset, warnings } = result.output as ContentRemoveBackgroundOutput;
      const issue = checkGeneratedAsset(mask_asset, '/mask_asset', [
        cutoutPrefix(request.brand_id),
      ]);
      if (issue) return invalidResult('invalid_content', [issue], null);
      const input = request.input as ContentRemoveBackgroundInput;
      designAiResult.cutoutSource = {
        asset_id: input.asset_id,
        source_revision_id: input.source_revision_id,
      };
      output = { layer_id: cutoutLayerId, mask_asset_id: mask_asset.asset_id, warnings };
      designAiResult.generatedAssets = [mask_asset];
    } else {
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
          [
            {
              path: '/options',
              message: 'must match their metadata in order',
              keyword: 'semantic',
            },
          ],
          result.output,
        );
      output = { layer_id: input.layer_id, options, warnings };
    }
    const json = diagnosticOutput(output);
    if (json === null || diagnosticOutput(result.provenance) === null)
      return unsafeOutput(result.output);
    return { valid: true as const, output: json, designAiResult, provenance: result.provenance };
  }
  if (embedsSnapshot(result.operation_type)) {
    const output = diagnosticOutput(result.output);
    if (output === null) return unsafeOutput(result.output);
    const issue = (
      result.operation_type === generateCaptions ? checkCaptionOutput : checkRewriteOutput
    )(request.input, result.output);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return { valid: true as const, output, provenance: result.provenance };
  }
  const rule = semanticRules.get(result.operation_type);
  if (!rule) return { valid: false as const, code: 'internal' as const };
  const issue = rule(request.input, result.output);
  if (issue) return invalidResult('invalid_content', [issue], result.output);
  return { valid: true as const, output: result.output as Json, provenance: result.provenance };
}
