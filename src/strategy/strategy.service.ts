import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { RevisionConflictError } from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { FactsRepository } from '../knowledge/facts.repository.js';
import type { strategyAnswerRevisions } from '../db/schema/strategy.js';
import { findQuestion, strategyQuestions } from './question-catalog.js';
import { answerState, answerValueSchema, factReferences } from './question-fields.js';
import type { AnswerState, AnswerValue } from './question-fields.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import type { saveAnswerBody } from './strategy.schemas.js';

export interface PublicAnswer {
  question_id: string;
  state: AnswerState;
  revision: number;
  value: AnswerValue;
  updated_at: string | null;
}

@Injectable()
export class StrategyService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly repository: StrategyAnswersRepository,
    private readonly facts: FactsRepository,
  ) {}

  async list(brandId: string): Promise<{ answers: PublicAnswer[] }> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const current = new Map(
      (await this.repository.listCurrent(brandId)).map((row) => [row.questionId, row]),
    );
    return {
      answers: strategyQuestions.map((question) => {
        const row = current.get(question.id);
        return row
          ? this.serialize(row)
          : { question_id: question.id, state: 'empty', revision: 0, value: {}, updated_at: null };
      }),
    };
  }

  async save(
    brandId: string,
    questionId: string,
    body: z.infer<typeof saveAnswerBody>,
  ): Promise<PublicAnswer> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const question = findQuestion(questionId);
    if (!question) throw new ApiError(404, 'NOT_FOUND', 'Question not found');
    const parsed = answerValueSchema(question).safeParse(body.value);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid answer');
    const refs = factReferences(question, parsed.data);
    if (refs.length) {
      const existing = await this.facts.existingIds(brandId, refs);
      if (refs.some((id) => !existing.has(id)))
        throw new ApiError(400, 'BAD_REQUEST', 'Unknown fact');
    }
    try {
      return this.serialize(
        await this.repository.append(brandId, {
          questionId,
          expectedRevision: body.expected_revision,
          state: answerState(question, parsed.data, body.decide_later),
          value: parsed.data,
        }),
      );
    } catch (error) {
      if (error instanceof RevisionConflictError) {
        throw new ApiError(409, 'REVISION_CONFLICT', 'The answer has changed since it was loaded.');
      }
      throw error;
    }
  }

  private serialize(row: typeof strategyAnswerRevisions.$inferSelect): PublicAnswer {
    return {
      question_id: row.questionId,
      state: row.state,
      revision: row.revision,
      value: row.value,
      updated_at: row.createdAt.toISOString(),
    };
  }
}
