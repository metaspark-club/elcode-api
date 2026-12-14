import { Injectable } from '@nestjs/common';
import {
  checkedInput,
  checkedOutput,
  checkOutputSchema,
  invalidResult,
  unsafeOutput,
  diagnosticOutput,
} from '../ai-integration/worker/operation-contract.js';
import { ContractHandler } from '../ai-integration/worker/operation-handler.js';
import type {
  AcceptContext,
  AcceptedOperation,
  InvalidResult,
  OperationContract,
  OperationHandler,
  ValidResult,
} from '../ai-integration/worker/operation-handler.js';
import {
  checkEmbeddings,
  embeddingHash,
  embedTexts,
  parseEmbeddingItemId,
} from './embedding.rules.js';
import { EmbeddingsRepository } from './embeddings.repository.js';
import type { NewEmbedding } from './embeddings.repository.js';

export interface EmbeddingValidResult extends ValidResult {
  embeddings: NewEmbedding[];
}

/** Diagnostics never keep the output: thousands of numbers that explain nothing. */
const withoutOutput = (invalid: InvalidResult): InvalidResult => ({
  ...invalid,
  details: { ...invalid.details, output: null },
});

export const embeddingContract: OperationContract<undefined, EmbeddingValidResult> = {
  types: [embedTexts],
  buildInput: (_operation, snapshot) => ({ input: snapshot.input, context: undefined }),
  validate(result, request) {
    const schema = checkOutputSchema(result);
    if (schema) return withoutOutput(schema);
    if (diagnosticOutput(result.provenance) === null) return withoutOutput(unsafeOutput(null));
    const input = checkedInput(embedTexts, request.input);
    const output = checkedOutput(embedTexts, result.output);
    const issue = checkEmbeddings(input, output);
    if (issue) return invalidResult('invalid_content', [issue], null);
    const { provenance } = result;
    const model = provenance.model ?? provenance.calls?.[0]?.model;
    if (!model)
      return invalidResult(
        'invalid_content',
        [{ path: '/provenance/model', message: 'must name the model', keyword: 'semantic' }],
        null,
      );
    const vectors = new Map(output.results.map(({ item_id, vector }) => [item_id, [...vector]]));
    const embeddings = input.items.flatMap((item) => {
      const key = parseEmbeddingItemId(item.item_id);
      const embedding = vectors.get(item.item_id);
      if (!key || !embedding) return [];
      return [
        {
          ...key,
          inputHash: embeddingHash(item),
          embedding,
          model,
          pipelineVersion: provenance.pipeline_version,
        },
      ];
    });
    return { valid: true, output: null, provenance, embeddings };
  },
};

/** Saves vectors in their own table (D-48). They are never a proposal: nobody reviews them. */
@Injectable()
export class EmbeddingOperationHandler
  extends ContractHandler<undefined, EmbeddingValidResult>
  implements OperationHandler<undefined, EmbeddingValidResult>
{
  constructor(private readonly embeddings: EmbeddingsRepository) {
    super(embeddingContract);
  }

  ignoresRepeatedResult() {
    return true;
  }

  /** An item that changed while it was being embedded is dropped; the sweep sends it again. */
  async accept(
    { brandId }: AcceptedOperation,
    { embeddings }: EmbeddingValidResult,
    _locked: undefined,
    { tx }: AcceptContext,
  ) {
    await this.embeddings.save(
      brandId,
      await this.embeddings.stillCurrent(brandId, embeddings, tx),
      tx,
    );
    return undefined;
  }
}
