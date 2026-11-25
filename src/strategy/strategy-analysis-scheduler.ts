import { Inject, Injectable } from '@nestjs/common';
import { AiOperationsRepository } from '../ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import type { Transaction } from '../db/db.js';
import type { strategyAnswerRevisions } from '../db/schema/strategy.js';
import type { Question } from './question-fields.js';
import {
  analyseAnswers,
  answerForAnalysis,
  ANSWER_ANALYSIS_DEBOUNCE_MS,
} from './strategy-ai.rules.js';

type AnswerRow = typeof strategyAnswerRevisions.$inferSelect;

@Injectable()
export class StrategyAnalysisScheduler {
  constructor(
    private readonly creator: AiOperationsService,
    private readonly operations: AiOperationsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async schedule(
    question: Question,
    saved: AnswerRow,
    previous: AnswerRow | undefined,
    tx: Transaction,
  ) {
    const { brandId, id, revision } = saved;
    if (previous) {
      const prior = await this.operations.getByRequestId(brandId, previous.id, tx);
      if (prior?.type === analyseAnswers) {
        const operation = await this.operations.getForUpdate(brandId, prior.id, tx);
        if (operation?.state === 'queued' || operation?.state === 'running')
          await this.operations.transition(brandId, prior.id, operation.state, 'cancelled', {}, tx);
      }
    }
    const answer = answerForAnalysis(question, id, saved.value);
    if (!answer) return;

    const nextAttemptAt = new Date(Date.now() + ANSWER_ANALYSIS_DEBOUNCE_MS);
    await this.creator.createInTransaction(
      brandId,
      {
        type: analyseAnswers,
        requestId: id,
        input: { answers: [{ ...answer }] },
        dependsOn: [{ record_type: 'answer_revision', record_id: id, revision }],
        nextAttemptAt,
        deadlineAt: new Date(nextAttemptAt.getTime() + this.config.OPERATION_DEADLINE_MS),
      },
      tx,
    );
  }
}
