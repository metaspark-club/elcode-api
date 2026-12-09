import { randomUUID } from 'node:crypto';
import type { IngestionGenerateQuestionsOutput } from '@elcode-org/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import type { Json } from '../ai-integration/input-hash.js';
import { ApiError } from '../common/errors/api.error.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { IngestionRepository } from '../ingestion/ingestion.repository.js';
import { StrategyAnswersRepository } from '../strategy/strategy-answers.repository.js';
import { StrategyPackageRepository } from '../strategy/strategy-package.repository.js';
import { currentAnswers } from '../strategy/strategy-package.rules.js';
import { ConflictsRepository } from './conflicts.repository.js';
import { FollowUpBatchesRepository } from './follow-up-batches.repository.js';
import {
  brandSummary,
  generateQuestions,
  MAX_OPEN_QUESTIONS,
  selectFollowUps,
  strategyGaps,
  wireGap,
} from './follow-up-question.rules.js';
import { FollowUpQuestionsRepository } from './follow-up-questions.repository.js';
import { brandNotFound } from '../common/parse.js';
import { deadlineFromNow } from '../ai-integration/operation-deadline.js';

@Injectable()
export class FollowUpGenerationService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly brands: BrandsRepository,
    private readonly answers: StrategyAnswersRepository,
    private readonly packages: StrategyPackageRepository,
    private readonly questions: FollowUpQuestionsRepository,
    private readonly creator: AiOperationsService,
    private readonly batches: FollowUpBatchesRepository,
    private readonly ingestion: IngestionRepository,
    private readonly conflicts: ConflictsRepository,
  ) {}

  manual(brandId: string) {
    return this.db.transaction(async (tx) => {
      const brand = await this.brands.lockForStrategy(brandId, tx);
      if (!brand) throw brandNotFound();
      const active = await this.questions.activeGeneration(brandId, tx);
      if (active) return { operation_id: active };
      const context = await this.context(brandId, brand.name, tx);
      if (context.openCount >= MAX_OPEN_QUESTIONS)
        throw new ApiError(
          409,
          'FOLLOW_UP_LIMIT',
          'Answer or dismiss an open question before generating more.',
        );
      if (context.gaps.length === 0)
        throw new ApiError(
          409,
          'NO_FOLLOW_UP_GAPS',
          'There are no strategy gaps available for follow-up questions.',
        );
      const operation = await this.enqueue(brandId, context.input, tx);
      return { operation_id: operation.id };
    });
  }

  afterQuietPeriod(brandId: string, cutoff: Date) {
    return this.db.transaction(async (tx) => {
      if (!(await this.batches.lock(brandId, cutoff, tx))) return;
      const brand = await this.brands.lockForStrategy(brandId, tx);
      if (!brand || !(await this.ingestion.batchIsQuiet(brandId, cutoff, tx))) return;
      if (await this.conflicts.hasActiveDetection(brandId, tx)) return;
      if (await this.questions.activeGeneration(brandId, tx)) return;
      const context = await this.context(brandId, brand.name, tx);
      if (context.openCount < MAX_OPEN_QUESTIONS && context.gaps.length > 0)
        await this.enqueue(brandId, context.input, tx);
      await this.batches.consume(brandId, tx);
    });
  }

  /** Lock order step 2 (D-45): the brand strategy lock, taken before the operation row. */
  async lock(brandId: string, tx: Transaction) {
    return Boolean(await this.brands.lockForStrategy(brandId, tx));
  }

  // The output has been checked against the original input. Recheck only its targets and capacity.
  // `brandLocked` is what `lock` returned in the same transaction.
  async accept(
    brandLocked: boolean,
    brandId: string,
    operationId: string,
    output: IngestionGenerateQuestionsOutput,
    tx: Transaction,
  ) {
    if (!brandLocked) return;
    const answers = currentAnswers(await this.answers.listCurrent(brandId, tx));
    const history = await this.questions.list(brandId, tx);
    const gaps = strategyGaps(
      answers,
      history,
      new Set(output.questions.flatMap(({ field_keys }) => field_keys)),
    );
    const selected = selectFollowUps(output, gaps, history);
    if (output.questions.length && !selected.length) return;
    if (selected.length) {
      await this.questions.insert(
        brandId,
        selected.map(({ questionId, question }) => ({
          operationId,
          questionId,
          fieldKeys: question.field_keys,
          text: question.text.trim(),
        })),
        tx,
      );
    }
    return { questions: selected.map(({ question }) => question) };
  }

  private async context(brandId: string, brandName: string, tx: Transaction) {
    const latest = await this.packages.latestVersion(brandId, tx);
    const answers = currentAnswers(await this.answers.listCurrent(brandId, tx));
    const history = await this.questions.list(brandId, tx);
    const open = history.filter(({ status }) => status === 'open');
    const gaps = strategyGaps(answers, history);
    const conflicts = await this.conflicts.followUpContext(brandId, tx);
    const input = {
      brand_summary: brandSummary(brandName, answers, latest?.content),
      gaps: gaps.map((gap, index) => ({ ...wireGap(gap, index) })),
      conflicts,
      already_asked: history.slice(-5).map(({ text }) => text),
    };
    return { input, gaps, history, openCount: open.length };
  }

  private enqueue(brandId: string, input: Json, tx: Transaction) {
    return this.creator.createInTransaction(
      brandId,
      {
        type: generateQuestions,
        requestId: randomUUID(),
        input,
        dependsOn: [],
        deadlineAt: deadlineFromNow(this.config),
      },
      tx,
    );
  }
}
