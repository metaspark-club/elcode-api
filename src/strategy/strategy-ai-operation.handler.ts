import { Injectable } from '@nestjs/common';
import { validateOperationInput } from '@elcode-org/contracts';
import type {
  IngestionAnalyseAnswersInput,
  IngestionAnalyseAnswersOutput,
  IngestionSuggestAnswersInput,
  IngestionSuggestAnswersOutput,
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
import { StrategyAiResultsService } from './strategy-ai-results.service.js';
import type { StrategyAiResult } from './strategy-ai-results.service.js';
import {
  analyseAnswers,
  checkAnalysis,
  checkSuggestions,
  completeUnanswerable,
  suggestAnswers,
} from './strategy-ai.rules.js';

export interface StrategyValidResult extends ValidResult {
  strategyResult: StrategyAiResult;
}

export const strategyAiContract: OperationContract<undefined, StrategyValidResult> = {
  types: [suggestAnswers, analyseAnswers],
  buildInput: (_operation, snapshot) => ({ input: snapshot.input, context: undefined }),
  checkRequest(request, snapshot) {
    if (!validateOperationInput(request.operation_type, snapshot.input).valid)
      return 'input_invalid';
    if (request.operation_type === analyseAnswers) {
      // The operation-specific contract above validated the snapshot input.
      const { answers } = request.input as IngestionAnalyseAnswersInput;
      const ids = new Set(answers.map(({ answer_id }) => answer_id));
      for (const pin of snapshot.dependsOn) {
        if (pin.record_type !== 'answer_revision' || !ids.delete(pin.record_id))
          return 'answer_pins_mismatch';
      }
      if (ids.size > 0 || answers.length !== snapshot.dependsOn.length)
        return 'answer_pins_mismatch';
    }
    return undefined;
  },
  validate(result, request) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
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
        valid: true,
        output: {
          ...completed,
          suggestions: completed.suggestions.map((suggestion) => ({ ...suggestion })),
        },
        strategyResult: { type: suggestAnswers, output: completed },
        provenance: result.provenance,
      };
    }
    return { valid: true, output, strategyResult, provenance: result.provenance };
  },
};

@Injectable()
export class StrategyAiOperationHandler
  extends ContractHandler<undefined, StrategyValidResult>
  implements OperationHandler<undefined, StrategyValidResult>
{
  constructor(private readonly strategy: StrategyAiResultsService) {
    super(strategyAiContract);
  }

  /** Lock order step 2: answer saves cancel older analyses under the same brand lock. */
  async lock({ brandId }: AcceptedOperation, _result: StrategyValidResult, context: AcceptContext) {
    await this.strategy.lock(brandId, context.tx);
    return undefined;
  }

  ignoresRepeatedResult() {
    return true;
  }

  async accept(
    { brandId, id, type }: AcceptedOperation,
    { output, provenance, strategyResult }: StrategyValidResult,
    _locked: undefined,
    context: AcceptContext,
  ) {
    if (strategyResult.type !== type) throw new Error('Strategy result was not validated');
    const fresh = await this.strategy.apply(
      brandId,
      id,
      context.dependencies,
      strategyResult,
      context.tx,
    );
    await context.storeProposal(output, provenance, fresh);
    return undefined;
  }
}
