import { Injectable } from '@nestjs/common';
import type {
  IngestionAnalyseAnswersOutput,
  IngestionSuggestAnswersOutput,
} from '@elcode-org/contracts';
import type { Dependency } from '../ai-integration/input-hash.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { Transaction } from '../db/db.js';
import { StrategyAiRepository } from './strategy-ai.repository.js';
import { analyseAnswers, suggestAnswers } from './strategy-ai.rules.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import { StrategyEvidenceRepository } from './strategy-evidence.repository.js';
import { sameRevisions } from './strategy-package.rules.js';

export type StrategyAiResult =
  | { type: typeof analyseAnswers; output: IngestionAnalyseAnswersOutput }
  | { type: typeof suggestAnswers; output: IngestionSuggestAnswersOutput };

@Injectable()
export class StrategyAiResultsService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly answers: StrategyAnswersRepository,
    private readonly ai: StrategyAiRepository,
    private readonly evidence: StrategyEvidenceRepository,
  ) {}

  async lock(brandId: string, tx: Transaction) {
    if (!(await this.brands.lockForStrategy(brandId, tx)))
      throw new Error('Strategy brand missing');
  }

  async apply(
    brandId: string,
    operationId: string,
    dependencies: Dependency[],
    result: StrategyAiResult,
    tx: Transaction,
  ) {
    const answers = await this.answers.listCurrent(brandId, tx);
    if (result.type === analyseAnswers) {
      // The scheduler sends one answer per operation. Older revisions may finish in flight.
      const [pin] = dependencies;
      const answer = answers.find(
        ({ id, revision }) => id === pin?.record_id && revision === pin.revision,
      );
      if (!answer) return false;
      const { statements, claims, gaps } = result.output;
      await this.ai.insertAnalysis(
        brandId,
        {
          questionId: answer.questionId,
          answerRevision: answer.revision,
          operationId,
          statements,
          claims,
          gaps,
        },
        tx,
      );
      return true;
    }

    const batch = await this.ai.batch(brandId, operationId, tx);
    if (!batch) throw new Error('Strategy suggestion batch missing');
    await this.evidence.lockSources(brandId, batch.sources, tx);
    const available = await this.evidence.current(brandId, batch.sources, tx, true);
    const current = new Map(answers.map((row) => [row.questionId, row.revision]));
    const currentGaps = Object.fromEntries(
      answers
        .filter(({ state }) => state === 'decide_later')
        .map(({ questionId, revision }) => [questionId, revision]),
    );
    const sharedStale =
      available.size !== batch.sources.length || !sameRevisions(currentGaps, batch.gaps);
    const evidence = new Map(batch.sources.map((source) => [source.evidence_id, source]));
    const targets = new Map(batch.targets.map((target) => [target.fieldKey, target]));
    const targetStale = ({ questionId, answerRevision }: (typeof batch.targets)[number]) =>
      answerRevision !== (current.get(questionId) ?? 0);
    await this.ai.insertSuggestions(
      brandId,
      result.output.suggestions.map((suggestion) => {
        const target = targets.get(suggestion.field_key);
        if (!target) throw new Error('Strategy suggestion target missing');
        const sources = [...new Set(suggestion.supporting_ids)].map((id) => {
          const source = evidence.get(id);
          if (!source) throw new Error('Strategy suggestion source missing');
          return source;
        });
        return {
          ...target,
          operationId,
          text: suggestion.answer,
          sources,
          stale: sharedStale || targetStale(target),
        };
      }),
      tx,
    );
    return !sharedStale && !batch.targets.some(targetStale);
  }
}
