import { Inject, Injectable } from '@nestjs/common';
import { validate, validateOperationInput } from '@elcode-org/contracts';
import type {
  IngestionClassifySourceOutput,
  IngestionDescribePhotoOutput,
  IngestionExtractEvidenceInput,
  IngestionExtractEvidenceItem,
  IngestionParseDocumentOutput,
  IngestionScreenPassagesOutput,
  OperationResult,
} from '@elcode-org/contracts';
import type { AiOperation } from '../ai-integration/ai-operations.repository.js';
import type { Json } from '../ai-integration/input-hash.js';
import {
  checkedInput,
  checkedOutput,
  checkOutputSchema,
  diagnosticOutput,
  invalidResult,
  property,
  unsafeOutput,
} from '../ai-integration/worker/operation-contract.js';
import { ContractHandler, failureReasons } from '../ai-integration/worker/operation-handler.js';
import type {
  AcceptContext,
  AcceptedOperation,
  OperationContract,
  OperationFailure,
  OperationHandler,
  ValidResult,
} from '../ai-integration/worker/operation-handler.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import type { Transaction } from '../db/db.js';
import { checkScreening } from './evidence.rules.js';
import { IngestionProgressService } from './ingestion-progress.service.js';
import { IngestionRepository } from './ingestion.repository.js';
import {
  checkParseOutput,
  classifySource,
  describePhoto,
  extractEvidence,
  parseDocument,
  processingFailure,
  screenPassages,
  signedFileInputForSchema,
} from './ingestion.rules.js';
import { checkPhotoDescription } from './photo-description.rules.js';

export interface DroppedEvidence {
  reason: string;
  item: Json;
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

export interface IngestionValidResult extends ValidResult {
  ingestionResult: IngestionResult;
}

function accepted(result: OperationResult, ingestionResult: IngestionResult) {
  return {
    valid: true as const,
    output: diagnosticOutput(result.output),
    ingestionResult,
    provenance: result.provenance,
  };
}

function extractResult(result: OperationResult, input: IngestionExtractEvidenceInput) {
  const rawItems = property(result.output, 'items');
  // Check the wrapper independently so an invalid item cannot discard the valid items.
  const wrapper = Array.isArray(rawItems) ? { ...result.output, items: [] } : result.output;
  const shape = checkOutputSchema(result, wrapper);
  if (shape) return shape;
  const { dropped_items } = checkedOutput(extractEvidence, wrapper);
  if (!Number.isSafeInteger(dropped_items) || !Array.isArray(rawItems))
    return unsafeOutput(result.output);
  const kept: unknown[] = [];
  const dropped: DroppedEvidence[] = [];
  for (const rawItem of rawItems) {
    const checked = validate('ingestion-extract-evidence-item', rawItem);
    const item = diagnosticOutput(rawItem);
    if (checked.valid && item !== null) {
      kept.push(rawItem);
    } else {
      dropped.push({ reason: checked.valid ? 'invalid_text' : 'invalid_item_schema', item });
    }
  }
  // Every kept item passed the item schema, so the output with only those items is valid.
  const { items } = checkedOutput(extractEvidence, { ...wrapper, items: kept });
  return accepted(result, {
    type: extractEvidence,
    input,
    items,
    serviceDropped: dropped_items,
    dropped,
  });
}

/** Source processing: parse, screen, classify, extract and describe one pinned source revision. */
export const ingestionContract: OperationContract<undefined, IngestionValidResult> = {
  types: [parseDocument, screenPassages, classifySource, extractEvidence, describePhoto],
  buildInput: (_operation, snapshot) => ({ input: snapshot.input, context: undefined }),
  checkRequest(request, snapshot) {
    const type = request.operation_type;
    const pins = snapshot.dependsOn.filter(({ record_type }) => record_type === 'source_revision');
    if (pins.length !== 1) return 'source_pin_count';
    if (type === parseDocument) {
      if (pins[0]?.record_id !== property(snapshot.input, 'source_revision_id'))
        return 'source_pin_mismatch';
    } else if (type === describePhoto) {
      if (pins[0]?.record_id !== property(snapshot.input, 'source_revision_id'))
        return 'source_pin_mismatch';
      if (!validateOperationInput(describePhoto, signedFileInputForSchema(snapshot.input)).valid)
        return 'input_invalid';
    } else if (!validateOperationInput(type, snapshot.input).valid) return 'input_invalid';
    return undefined;
  },
  validate(result, request) {
    if (diagnosticOutput(result.provenance) === null) return unsafeOutput(result.output);
    if (result.operation_type === extractEvidence) {
      // checkRequest already validated the ingestion input for this operation.
      return extractResult(result, checkedInput(extractEvidence, request.input));
    }
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    if (result.operation_type === parseDocument) {
      const parsedDocument = checkedOutput(parseDocument, result.output);
      const issue = checkParseOutput(parsedDocument);
      if (issue) return invalidResult('invalid_content', [issue], result.output);
      return accepted(result, { type: parseDocument, output: parsedDocument });
    }
    if (result.operation_type === screenPassages) {
      const output = checkedOutput(screenPassages, result.output);
      const { passages } = checkedInput(screenPassages, request.input);
      const issue = checkScreening(passages, output);
      if (issue) return invalidResult('invalid_content', [issue], result.output);
      return accepted(result, { type: screenPassages, output });
    }
    if (result.operation_type === classifySource) {
      if (diagnosticOutput(result.output) === null) return unsafeOutput(result.output);
      return accepted(result, {
        type: classifySource,
        output: checkedOutput(classifySource, result.output),
      });
    }
    const output = checkedOutput(describePhoto, result.output);
    const issue = checkPhotoDescription(output);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return accepted(result, { type: describePhoto, output });
  },
};

@Injectable()
export class IngestionOperationHandler
  extends ContractHandler<undefined, IngestionValidResult>
  implements OperationHandler<undefined, IngestionValidResult, boolean>
{
  readonly acceptsLateCancelledResult = true;

  constructor(
    private readonly ingestion: IngestionRepository,
    private readonly progress: IngestionProgressService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    super(ingestionContract);
  }

  async afterSubmit(operation: AiOperation) {
    if (operation.type === parseDocument || operation.type === describePhoto)
      await this.ingestion.markAnalysing(operation.brandId, operation.id);
  }

  /** Lock order step 1: source writes lock the file before cancelling the operation. */
  lock(_operation: AcceptedOperation, _result: IngestionValidResult, context: AcceptContext) {
    return context.isFresh();
  }

  async onCancelled(
    operation: AcceptedOperation,
    { output, provenance, ingestionResult }: IngestionValidResult,
    context: AcceptContext,
  ) {
    if (operation.type === ingestionResult.type)
      await context.storeProposal(output, provenance, false);
  }

  ignoresRepeatedResult() {
    return true;
  }

  async accept(
    { brandId, id, type }: AcceptedOperation,
    { output, provenance, ingestionResult }: IngestionValidResult,
    fresh: boolean,
    context: AcceptContext,
  ) {
    if (ingestionResult.type !== type) throw new Error('Ingestion result was not validated');
    const { dependencies, tx } = context;
    const pin = dependencies.find(({ record_type }) => record_type === 'source_revision');
    const job = fresh && pin && (await this.ingestion.jobForResult(brandId, id, pin, tx));
    if (job) await this.progress.apply(job, pin, ingestionResult, provenance, tx);
    else {
      await context.storeProposal(output, provenance, false);
      await this.ingestion.finish(
        brandId,
        id,
        processingFailure(type, failureReasons.internal),
        tx,
      );
    }
    return undefined;
  }

  async onFailed(
    { brandId, id, type }: AcceptedOperation,
    failure: OperationFailure,
    tx: Transaction,
  ) {
    await this.ingestion.finish(
      brandId,
      id,
      processingFailure(
        type,
        failureReasons[failure.code],
        failure.code === 'ai_failed'
          ? { code: failure.details.code, maxPages: this.config.INGESTION_MAX_PAGES }
          : undefined,
      ),
      tx,
    );
  }
}
