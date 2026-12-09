import { Injectable } from '@nestjs/common';
import { validateOperationInput } from '@elcode-org/contracts';
import type { IngestionGenerateQuestionsOutput } from '@elcode-org/contracts';
import {
  checkedInput,
  checkedOutput,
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
import { FollowUpGenerationService } from './follow-up-generation.service.js';
import { checkFollowUpOutput, generateQuestions } from './follow-up-question.rules.js';

export interface FollowUpValidResult extends ValidResult {
  followUpResult: IngestionGenerateQuestionsOutput;
}

export const followUpContract: OperationContract<undefined, FollowUpValidResult> = {
  types: [generateQuestions],
  buildInput: (_operation, snapshot) => ({ input: snapshot.input, context: undefined }),
  checkRequest: (_request, snapshot) =>
    validateOperationInput(generateQuestions, snapshot.input).valid ? undefined : 'input_invalid',
  validate(result, request) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    const output = diagnosticOutput(result.output);
    if (output === null || diagnosticOutput(result.provenance) === null)
      return unsafeOutput(result.output);
    const followUpResult = checkedOutput(generateQuestions, result.output);
    const issue = checkFollowUpOutput(
      checkedInput(generateQuestions, request.input),
      followUpResult,
    );
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return { valid: true, output, followUpResult, provenance: result.provenance };
  },
};

@Injectable()
export class FollowUpOperationHandler
  extends ContractHandler<undefined, FollowUpValidResult>
  implements OperationHandler<undefined, FollowUpValidResult, boolean>
{
  constructor(private readonly followUps: FollowUpGenerationService) {
    super(followUpContract);
  }

  ignoresRepeatedResult() {
    return true;
  }

  /** Lock order step 2: the brand strategy lock, as answer saves and the follow-up sweep take it. */
  lock({ brandId }: AcceptedOperation, _result: FollowUpValidResult, context: AcceptContext) {
    return this.followUps.lock(brandId, context.tx);
  }

  async accept(
    { brandId, id }: AcceptedOperation,
    { output, provenance, followUpResult }: FollowUpValidResult,
    brandLocked: boolean,
    context: AcceptContext,
  ) {
    const selected = await this.followUps.accept(
      brandLocked,
      brandId,
      id,
      followUpResult,
      context.tx,
    );
    const available = selected && {
      questions: selected.questions.map((question) => ({ ...question })),
    };
    await context.storeProposal(available ?? output, provenance, Boolean(available));
    return undefined;
  }
}
