import { Injectable } from '@nestjs/common';
import { validateOperationInput } from '@elcode-org/contracts';
import type {
  IngestionGenerateQuestionsInput,
  IngestionGenerateQuestionsOutput,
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
    // The input and output were checked against the installed operation schemas.
    const followUpResult = result.output as IngestionGenerateQuestionsOutput;
    const issue = checkFollowUpOutput(
      request.input as IngestionGenerateQuestionsInput,
      followUpResult,
    );
    if (issue) return invalidResult('invalid_content', [issue], result.output);
    return { valid: true, output, followUpResult, provenance: result.provenance };
  },
};

@Injectable()
export class FollowUpOperationHandler
  extends ContractHandler<undefined, FollowUpValidResult>
  implements OperationHandler<undefined, FollowUpValidResult>
{
  constructor(private readonly followUps: FollowUpGenerationService) {
    super(followUpContract);
  }

  ignoresRepeatedResult() {
    return true;
  }

  async accept(
    { brandId, id }: AcceptedOperation,
    { output, provenance, followUpResult }: FollowUpValidResult,
    _locked: undefined,
    context: AcceptContext,
  ) {
    const selected = await this.followUps.accept(brandId, id, followUpResult, context.tx);
    const available = selected && {
      questions: selected.questions.map((question) => ({ ...question })),
    };
    await context.storeProposal(available ?? output, provenance, Boolean(available));
    return undefined;
  }
}
