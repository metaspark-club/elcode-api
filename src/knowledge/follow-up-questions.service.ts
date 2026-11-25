import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { RevisionConflictError } from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { findQuestion } from '../strategy/question-catalog.js';
import {
  answerState,
  answerValueSchema,
  hasAnswerContent,
  hasValue,
} from '../strategy/question-fields.js';
import { StrategyAnalysisScheduler } from '../strategy/strategy-analysis-scheduler.js';
import { StrategyAnswersRepository } from '../strategy/strategy-answers.repository.js';
import { FollowUpQuestionsRepository } from './follow-up-questions.repository.js';
import type { FollowUpQuestion } from './follow-up-questions.repository.js';
import type { answerFollowUpBody } from './follow-up.schemas.js';

function serialize(question: FollowUpQuestion) {
  return {
    id: question.id,
    question_id: question.questionId,
    field_keys: question.fieldKeys,
    text: question.text,
    status: question.status,
    revision: question.revision,
    answer_revision: question.answerRevision,
    created_at: question.createdAt.toISOString(),
    updated_at: question.updatedAt.toISOString(),
  };
}

function requireOpen(question: FollowUpQuestion, revision: number) {
  if (question.revision !== revision) throw new RevisionConflictError();
  if (question.status !== 'open')
    throw new ApiError(409, 'FOLLOW_UP_CLOSED', 'This follow-up question has already been closed.');
}

function storable(value: unknown): boolean {
  if (typeof value === 'string') return !/[\uD800-\uDFFF]/u.test(value) && !value.includes('\0');
  if (Array.isArray(value)) return value.every(storable);
  if (typeof value === 'object' && value !== null) return Object.values(value).every(storable);
  return true;
}

@Injectable()
export class FollowUpQuestionsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly brands: BrandsRepository,
    private readonly repository: FollowUpQuestionsRepository,
    private readonly answers: StrategyAnswersRepository,
    private readonly analysis: StrategyAnalysisScheduler,
  ) {}

  async list(brandId: string) {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    return { questions: (await this.repository.list(brandId)).map(serialize) };
  }

  dismiss(brandId: string, id: string, revision: number) {
    return this.edit(brandId, id, (question, tx) => {
      requireOpen(question, revision);
      return this.repository.close(brandId, id, revision, { status: 'dismissed' }, tx);
    });
  }

  answer(brandId: string, id: string, body: z.infer<typeof answerFollowUpBody>) {
    return this.edit(brandId, id, async (question, tx) => {
      const target = findQuestion(question.questionId);
      if (!target) throw new Error('Follow-up strategy question is missing');
      const current = await this.answers.getCurrent(brandId, target.id, tx);
      if (
        current &&
        ((current.state !== 'empty' && current.state !== 'decide_later') ||
          question.fieldKeys.some((key) => hasAnswerContent(current.value[key])))
      )
        throw new ApiError(
          409,
          'ANSWER_EXISTS',
          'The target strategy question already has an answer.',
        );
      requireOpen(question, body.expected_revision);
      const parsed = answerValueSchema(target).safeParse(body.value);
      if (
        !parsed.success ||
        !storable(parsed.data) ||
        Object.keys(parsed.data).length !== question.fieldKeys.length ||
        !question.fieldKeys.every((key) =>
          target.fields.some((field) => field.key === key && hasValue(field, parsed.data[key])),
        )
      )
        throw new ApiError(400, 'BAD_REQUEST', 'Provide a valid value for each follow-up field.');
      const value = { ...current?.value, ...parsed.data };
      const answer = await this.answers.append(
        brandId,
        {
          questionId: target.id,
          expectedRevision: current?.revision ?? 0,
          state: answerState(target, value, false),
          value,
        },
        tx,
      );
      await this.analysis.schedule(target, answer, current, tx);
      return this.repository.close(
        brandId,
        id,
        body.expected_revision,
        { status: 'answered', answerRevision: answer.revision },
        tx,
      );
    });
  }

  private async edit(
    brandId: string,
    id: string,
    change: (question: FollowUpQuestion, tx: Transaction) => Promise<FollowUpQuestion>,
  ) {
    try {
      return await this.db.transaction(async (tx) => {
        if (!(await this.brands.lockForStrategy(brandId, tx)))
          throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
        const question = await this.repository.get(brandId, id, tx);
        if (!question) throw new ApiError(404, 'NOT_FOUND', 'Follow-up question not found');
        return serialize(await change(question, tx));
      });
    } catch (error) {
      if (error instanceof RevisionConflictError)
        throw new ApiError(
          409,
          'REVISION_CONFLICT',
          'The follow-up question has changed since it was loaded.',
        );
      throw error;
    }
  }
}
