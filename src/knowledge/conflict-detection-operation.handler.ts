import { Injectable } from '@nestjs/common';
import { validateOperationInput } from '@elcode-org/contracts';
import type {
  IngestionDetectConflictsInput,
  IngestionDetectConflictsOutput,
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
  ValidResult,
} from '../ai-integration/worker/operation-handler.js';
import { checkConflictResults, detectConflicts } from './conflict-detection.rules.js';
import { ConflictsService } from './conflicts.service.js';

export interface ConflictResult {
  input: IngestionDetectConflictsInput;
  output: IngestionDetectConflictsOutput;
}

export interface ConflictValidResult extends ValidResult {
  conflictResult: ConflictResult;
}

export const conflictDetectionContract: OperationContract<undefined, ConflictValidResult> = {
  types: [detectConflicts],
  buildInput: (_operation, snapshot) => ({ input: snapshot.input, context: undefined }),
  checkRequest(_request, snapshot) {
    if (!validateOperationInput(detectConflicts, snapshot.input).valid) return 'input_invalid';
    const validatedInput: unknown = snapshot.input;
    const input = validatedInput as IngestionDetectConflictsInput;
    const statementIds = new Set(
      snapshot.dependsOn
        .filter(({ record_type }) => record_type === 'fact' || record_type === 'evidence')
        .map(({ record_id }) => record_id),
    );
    if (input.clusters.some(({ statements }) => statements.some(({ id }) => !statementIds.has(id))))
      return 'statement_not_pinned';
    return undefined;
  },
  validate(result, request) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    const output = diagnosticOutput(result.output);
    if (output === null || diagnosticOutput(result.provenance) === null)
      return unsafeOutput(result.output);
    const conflictResult: ConflictResult = {
      input: request.input as IngestionDetectConflictsInput,
      output: result.output as IngestionDetectConflictsOutput,
    };
    const issue = checkConflictResults(conflictResult.input, conflictResult.output);
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return { valid: true, output, conflictResult, provenance: result.provenance };
  },
};

@Injectable()
export class ConflictDetectionOperationHandler
  extends ContractHandler<undefined, ConflictValidResult>
  implements OperationHandler<undefined, ConflictValidResult, boolean>
{
  constructor(private readonly conflicts: ConflictsService) {
    super(conflictDetectionContract);
  }

  /** Lock order step 1: the ingestion freshness reads, as source writes lock them first. */
  lock(_operation: AcceptedOperation, _result: ConflictValidResult, context: AcceptContext) {
    return context.isFresh();
  }

  ignoresRepeatedResult() {
    return true;
  }

  async accept(
    { brandId, id }: AcceptedOperation,
    { output, provenance, conflictResult }: ConflictValidResult,
    fresh: boolean,
    context: AcceptContext,
  ) {
    await context.storeProposal(output, provenance, fresh);
    if (fresh)
      await this.conflicts.applyDetection(
        brandId,
        id,
        conflictResult.input,
        conflictResult.output,
        context.dependencies,
        context.tx,
      );
    return undefined;
  }
}
