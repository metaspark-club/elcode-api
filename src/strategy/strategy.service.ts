import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { RevisionConflictError } from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import type { strategyAnswerRevisions } from '../db/schema/strategy.js';
import { FactsRepository } from '../knowledge/facts.repository.js';
import { FollowUpQuestionsRepository } from '../knowledge/follow-up-questions.repository.js';
import { usableText } from '../ingestion/ingestion.rules.js';
import { SourcesRepository } from '../sources/sources.repository.js';
import { findQuestion, strategyQuestions } from './question-catalog.js';
import {
  answerState,
  answerValueSchema,
  assetReferences,
  assetLinkError,
  factReferences,
  hasAnswerContent,
} from './question-fields.js';
import type { AnswerState, AnswerValue, Question } from './question-fields.js';
import { StrategyAiRepository } from './strategy-ai.repository.js';
import { contextFieldKey } from './strategy-ai.rules.js';
import { StrategyAnalysisScheduler } from './strategy-analysis-scheduler.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import { StrategyEvidenceRepository } from './strategy-evidence.repository.js';
import type { saveAnswerBody } from './strategy.schemas.js';
import { StrategySuggestionsService, suggestionNotFound } from './strategy-suggestions.service.js';

type AnswerRow = typeof strategyAnswerRevisions.$inferSelect;

export interface PublicAnswer {
  question_id: string;
  state: AnswerState;
  revision: number;
  value: AnswerValue;
  updated_at: string | null;
}

function revisionConflict() {
  return new ApiError(409, 'REVISION_CONFLICT', 'The answer has changed since it was loaded.');
}

function editRequired() {
  return new ApiError(409, 'EDIT_REQUIRED', 'Edit and save this suggestion as a strategy answer.');
}

@Injectable()
export class StrategyService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly brands: BrandsRepository,
    private readonly repository: StrategyAnswersRepository,
    private readonly followUps: FollowUpQuestionsRepository,
    private readonly ai: StrategyAiRepository,
    private readonly suggestions: StrategySuggestionsService,
    private readonly evidence: StrategyEvidenceRepository,
    private readonly analysis: StrategyAnalysisScheduler,
    private readonly facts: FactsRepository,
    private readonly sources: SourcesRepository,
  ) {}

  list(brandId: string): Promise<{ answers: PublicAnswer[] }> {
    return this.db.transaction(
      async (tx) => {
        await this.requireBrand(brandId, tx);
        const rows = await this.repository.listCurrent(brandId, tx);
        const current = new Map(rows.map((row) => [row.questionId, row]));
        const suggestions = await this.ai.listSuggestions(brandId, tx, true);
        const { stale } = await this.suggestions.suggestionState(
          brandId,
          suggestions,
          tx,
          new Map(rows.map((row) => [row.questionId, row.revision])),
        );
        const suggested = new Set(
          suggestions.filter(({ id }) => !stale.has(id)).map((row) => row.questionId),
        );
        return {
          answers: strategyQuestions.map((question) => {
            const row = current.get(question.id);
            const answer: PublicAnswer = row
              ? this.serialize(row)
              : {
                  question_id: question.id,
                  state: 'empty',
                  revision: 0,
                  value: {},
                  updated_at: null,
                };
            if (answer.state === 'empty' && suggested.has(question.id)) answer.state = 'suggested';
            return answer;
          }),
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  save(
    brandId: string,
    questionId: string,
    body: z.infer<typeof saveAnswerBody>,
  ): Promise<PublicAnswer> {
    return this.db.transaction(async (tx) => {
      if (!(await this.brands.lockForStrategy(brandId, tx)))
        throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
      const question = this.requireQuestion(questionId);
      const parsed = answerValueSchema(question).safeParse(body.value);
      if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid answer');
      const refs = factReferences(question, parsed.data);
      if (refs.length) {
        const existing = await this.facts.existingIds(brandId, refs, tx);
        if (refs.some((id) => !existing.has(id)))
          throw new ApiError(400, 'BAD_REQUEST', 'Unknown fact');
      }

      const links = assetReferences(question, parsed.data);
      if (links.length) {
        const found = new Map(
          (
            await this.sources.linkedFiles(
              brandId,
              links.map((l) => l.file_id),
              tx,
            )
          ).map((row) => [row.file.id, row.file]),
        );
        for (const link of links) {
          const error = assetLinkError(link, found.get(link.file_id));
          if (error) throw new ApiError(400, 'BAD_REQUEST', error);
        }
      }

      const previous = await this.repository.getCurrent(brandId, questionId, tx);
      if (body.suggestion_id) {
        const { row: suggestion } = await this.usableSuggestion(
          brandId,
          body.suggestion_id,
          body.expected_revision,
          tx,
          questionId,
          previous,
        );
        const field = question.fields.find(
          (field) => contextFieldKey(question, field) === suggestion.fieldKey,
        );
        const next = parsed.data[field?.key ?? ''];
        if (body.decide_later || !hasAnswerContent(next)) throw editRequired();
      }
      const row = await this.append(
        brandId,
        question,
        parsed.data,
        body.decide_later,
        body.expected_revision,
        previous,
        tx,
      );
      if (body.suggestion_id) await this.ai.setStatus(brandId, body.suggestion_id, 'accepted', tx);
      return this.serialize(row);
    });
  }

  accept(brandId: string, id: string, revision: number) {
    return this.db.transaction(async (tx) => {
      if (!(await this.brands.lockForStrategy(brandId, tx))) throw suggestionNotFound();
      const {
        row: suggestion,
        previous,
        available,
      } = await this.usableSuggestion(brandId, id, revision, tx);
      const question = this.requireQuestion(suggestion.questionId);
      const field = question.fields.find(
        (field) => contextFieldKey(question, field) === suggestion.fieldKey,
      );
      if (field?.kind !== 'text' || field.format !== 'plain') throw editRequired();
      if (hasAnswerContent(previous?.value[field.key])) throw revisionConflict();
      if ([...available.values()].some((status) => status === 'proposed'))
        throw new ApiError(
          409,
          'REVIEW_EVIDENCE_FIRST',
          'Review the cited evidence before accepting this suggestion.',
        );
      const parsed = answerValueSchema(question).safeParse({
        ...previous?.value,
        [field.key]: suggestion.text,
      });
      if (!usableText(suggestion.text) || !parsed.success) throw editRequired();

      const row = await this.append(brandId, question, parsed.data, false, revision, previous, tx);
      await this.ai.setStatus(brandId, id, 'accepted', tx);
      return this.serialize(row);
    });
  }

  getAnalysis(brandId: string, questionId: string) {
    return this.db.transaction(
      async (tx) => {
        await this.requireBrand(brandId, tx);
        this.requireQuestion(questionId);
        const answer = await this.repository.getCurrent(brandId, questionId, tx);
        const analysis =
          answer && (await this.ai.getAnalysis(brandId, questionId, answer.revision, tx));
        return {
          question_id: questionId,
          answer_revision: answer?.revision ?? 0,
          analysis:
            answer && analysis
              ? {
                  answer_id: answer.id,
                  statements: analysis.statements,
                  claims: analysis.claims,
                  gaps: analysis.gaps,
                  created_at: analysis.createdAt.toISOString(),
                }
              : null,
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  private async usableSuggestion(
    brandId: string,
    id: string,
    expectedRevision: number,
    tx: Transaction,
    questionId?: string,
    current?: AnswerRow,
  ) {
    const row = await this.ai.getSuggestion(brandId, id, tx);
    if (!row || (questionId && row.questionId !== questionId)) throw suggestionNotFound();
    const previous = questionId
      ? current
      : await this.repository.getCurrent(brandId, row.questionId, tx);
    if (
      row.answerRevision !== expectedRevision ||
      (previous?.revision ?? 0) !== expectedRevision ||
      (previous && previous.state !== 'empty' && previous.state !== 'suggested')
    )
      throw revisionConflict();
    if (row.status !== 'open')
      throw new ApiError(409, 'SUGGESTION_CLOSED', 'This suggestion is closed.');
    await this.evidence.lockSources(brandId, row.sources, tx);
    const available = await this.evidence.current(brandId, row.sources, tx, true);
    if (row.stale || available.size !== row.sources.length)
      throw new ApiError(
        409,
        'SUGGESTION_STALE',
        'The supporting evidence changed. Generate a new suggestion.',
      );
    return { row, previous, available };
  }

  private async append(
    brandId: string,
    question: Question,
    value: AnswerValue,
    decideLater: boolean,
    expectedRevision: number,
    previous: AnswerRow | undefined,
    tx: Transaction,
  ) {
    try {
      const row = await this.repository.append(
        brandId,
        {
          questionId: question.id,
          value,
          expectedRevision,
          state: answerState(question, value, decideLater),
        },
        tx,
      );
      if (row.state !== 'decide_later') {
        const followUps = await this.followUps.openForStrategyQuestion(brandId, question.id, tx);
        for (const followUp of followUps) {
          if (
            row.state === 'answered' ||
            followUp.fieldKeys.every((key) => hasAnswerContent(row.value[key]))
          )
            await this.followUps.close(
              brandId,
              followUp.id,
              followUp.revision,
              { status: 'answered', answerRevision: row.revision },
              tx,
            );
        }
      }
      await this.analysis.schedule(question, row, previous, tx);
      return row;
    } catch (error) {
      if (error instanceof RevisionConflictError) throw revisionConflict();
      throw error;
    }
  }

  private async requireBrand(brandId: string, tx: Transaction) {
    if (!(await this.brands.getById(brandId, brandId, tx)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  }

  private requireQuestion(questionId: string) {
    const question = findQuestion(questionId);
    if (!question) throw new ApiError(404, 'NOT_FOUND', 'Question not found');
    return question;
  }

  private serialize(row: AnswerRow): PublicAnswer {
    return {
      question_id: row.questionId,
      state: row.state,
      revision: row.revision,
      value: row.value,
      updated_at: row.createdAt.toISOString(),
    };
  }
}
