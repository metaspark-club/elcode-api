import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { aiOperations } from '../db/schema/ai-integration.js';
import {
  answerAnalyses,
  strategySuggestionBatches,
  strategySuggestions,
} from '../db/schema/strategy-ai.js';

type BatchInsert = typeof strategySuggestionBatches.$inferInsert;
type SuggestionInsert = typeof strategySuggestions.$inferInsert;
export type SuggestionRow = typeof strategySuggestions.$inferSelect;
const SUGGESTION_COOLDOWN_SECONDS = 30;

@Injectable()
export class StrategyAiRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async insertBatch(brandId: string, batch: Omit<BatchInsert, 'brandId'>, tx: Transaction) {
    await tx.insert(strategySuggestionBatches).values({ ...batch, brandId });
  }

  async batch(brandId: string, operationId: string, tx: Transaction) {
    const [batch] = await tx
      .select()
      .from(strategySuggestionBatches)
      .where(
        and(
          eq(strategySuggestionBatches.brandId, brandId),
          eq(strategySuggestionBatches.operationId, operationId),
        ),
      );
    return batch;
  }

  reusableBatches(brandId: string, tx: Transaction) {
    const active = inArray(aiOperations.state, ['queued', 'running']);
    return tx
      .select({
        operationId: strategySuggestionBatches.operationId,
        targets: strategySuggestionBatches.targets,
      })
      .from(strategySuggestionBatches)
      .innerJoin(
        aiOperations,
        and(
          eq(aiOperations.brandId, strategySuggestionBatches.brandId),
          eq(aiOperations.id, strategySuggestionBatches.operationId),
        ),
      )
      .where(
        and(
          eq(strategySuggestionBatches.brandId, brandId),
          or(
            active,
            sql`${aiOperations.finishedAt} >= statement_timestamp() - ${SUGGESTION_COOLDOWN_SECONDS} * interval '1 second'`,
          ),
        ),
      )
      .orderBy(desc(active), desc(aiOperations.createdAt), desc(aiOperations.id));
  }

  async insertSuggestions(
    brandId: string,
    rows: Omit<SuggestionInsert, 'brandId'>[],
    tx: Transaction,
  ) {
    if (rows.length)
      await tx.insert(strategySuggestions).values(rows.map((row) => ({ ...row, brandId })));
  }

  listSuggestions(brandId: string, db: DbExecutor = this.db, onlyOpen = false) {
    return db
      .select()
      .from(strategySuggestions)
      .where(
        and(
          eq(strategySuggestions.brandId, brandId),
          onlyOpen ? eq(strategySuggestions.status, 'open') : undefined,
        ),
      )
      .orderBy(desc(strategySuggestions.createdAt), desc(strategySuggestions.id));
  }

  async getSuggestion(brandId: string, id: string, tx: Transaction) {
    const [row] = await tx
      .select()
      .from(strategySuggestions)
      .where(and(eq(strategySuggestions.brandId, brandId), eq(strategySuggestions.id, id)));
    return row;
  }

  async setStatus(brandId: string, id: string, status: 'accepted' | 'dismissed', tx: Transaction) {
    await tx
      .update(strategySuggestions)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(strategySuggestions.brandId, brandId),
          eq(strategySuggestions.id, id),
          eq(strategySuggestions.status, 'open'),
        ),
      );
  }

  async getAnalysis(
    brandId: string,
    questionId: string,
    revision: number,
    db: DbExecutor = this.db,
  ) {
    const [row] = await db
      .select()
      .from(answerAnalyses)
      .where(
        and(
          eq(answerAnalyses.brandId, brandId),
          eq(answerAnalyses.questionId, questionId),
          eq(answerAnalyses.answerRevision, revision),
        ),
      );
    return row;
  }

  async insertAnalysis(
    brandId: string,
    row: Omit<typeof answerAnalyses.$inferInsert, 'brandId'>,
    tx: Transaction,
  ) {
    await tx.insert(answerAnalyses).values({ ...row, brandId });
  }
}
