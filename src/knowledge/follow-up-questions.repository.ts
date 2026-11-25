import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { RevisionConflictError } from '../common/errors/persistence.errors.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { aiOperations } from '../db/schema/ai-integration.js';
import { followUpQuestions } from '../db/schema/follow-up-questions.js';
import { generateQuestions } from './follow-up-question.rules.js';

export type FollowUpQuestion = typeof followUpQuestions.$inferSelect;
type NewQuestion = Pick<FollowUpQuestion, 'questionId' | 'fieldKeys' | 'text' | 'operationId'>;

@Injectable()
export class FollowUpQuestionsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  list(brandId: string, db: DbExecutor = this.db) {
    return db
      .select()
      .from(followUpQuestions)
      .where(eq(followUpQuestions.brandId, brandId))
      .orderBy(asc(followUpQuestions.createdAt), asc(followUpQuestions.id));
  }

  async get(brandId: string, id: string, tx: Transaction) {
    const [row] = await tx
      .select()
      .from(followUpQuestions)
      .where(and(eq(followUpQuestions.brandId, brandId), eq(followUpQuestions.id, id)));
    return row;
  }

  async firstOpen(brandId: string, tx: Transaction) {
    const [row] = await tx
      .select({ id: followUpQuestions.id })
      .from(followUpQuestions)
      .where(and(eq(followUpQuestions.brandId, brandId), eq(followUpQuestions.status, 'open')))
      .orderBy(asc(followUpQuestions.createdAt), asc(followUpQuestions.id))
      .limit(1);
    return row?.id;
  }

  insert(brandId: string, questions: NewQuestion[], tx: Transaction) {
    return tx
      .insert(followUpQuestions)
      .values(questions.map((question) => ({ ...question, brandId })));
  }

  async close(
    brandId: string,
    id: string,
    expectedRevision: number,
    resolution: { status: 'answered'; answerRevision: number } | { status: 'dismissed' },
    tx: Transaction,
  ) {
    const [row] = await tx
      .update(followUpQuestions)
      .set({ ...resolution, revision: expectedRevision + 1, updatedAt: sql`statement_timestamp()` })
      .where(
        and(
          eq(followUpQuestions.brandId, brandId),
          eq(followUpQuestions.id, id),
          eq(followUpQuestions.status, 'open'),
          eq(followUpQuestions.revision, expectedRevision),
        ),
      )
      .returning();
    if (!row) throw new RevisionConflictError();
    return row;
  }

  openForStrategyQuestion(brandId: string, questionId: string, tx: Transaction) {
    return tx
      .select()
      .from(followUpQuestions)
      .where(
        and(
          eq(followUpQuestions.brandId, brandId),
          eq(followUpQuestions.questionId, questionId),
          eq(followUpQuestions.status, 'open'),
        ),
      );
  }

  async activeGeneration(brandId: string, tx: Transaction) {
    const [row] = await tx
      .select({ id: aiOperations.id })
      .from(aiOperations)
      .where(
        and(
          eq(aiOperations.brandId, brandId),
          eq(aiOperations.type, generateQuestions),
          inArray(aiOperations.state, ['queued', 'running']),
        ),
      )
      .orderBy(desc(aiOperations.createdAt), desc(aiOperations.id))
      .limit(1);
    return row?.id;
  }
}
