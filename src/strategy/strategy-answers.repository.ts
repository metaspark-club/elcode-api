import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, max } from 'drizzle-orm';
import {
  PersistenceNotFoundError,
  RevisionConflictError,
} from '../common/errors/persistence.errors.js';
import { isUniqueViolation } from '../db/database-error.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { strategyAnswerRevisions } from '../db/schema/strategy.js';
import type { AnswerState, AnswerValue } from './question-fields.js';

@Injectable()
export class StrategyAnswersRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  listCurrent(brandId: string, db: DbExecutor = this.db) {
    return db
      .selectDistinctOn([strategyAnswerRevisions.questionId])
      .from(strategyAnswerRevisions)
      .where(eq(strategyAnswerRevisions.brandId, brandId))
      .orderBy(strategyAnswerRevisions.questionId, desc(strategyAnswerRevisions.revision));
  }

  async getCurrent(brandId: string, questionId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(strategyAnswerRevisions)
      .where(
        and(
          eq(strategyAnswerRevisions.brandId, brandId),
          eq(strategyAnswerRevisions.questionId, questionId),
        ),
      )
      .orderBy(desc(strategyAnswerRevisions.revision))
      .limit(1);
    return row;
  }

  async append(
    brandId: string,
    data: { questionId: string; expectedRevision: number; state: AnswerState; value: AnswerValue },
    db: DbExecutor = this.db,
  ) {
    try {
      return await db.transaction(async (tx) => {
        const [current] = await tx
          .select({ revision: max(strategyAnswerRevisions.revision) })
          .from(strategyAnswerRevisions)
          .where(
            and(
              eq(strategyAnswerRevisions.brandId, brandId),
              eq(strategyAnswerRevisions.questionId, data.questionId),
            ),
          );
        if ((current?.revision ?? 0) !== data.expectedRevision) throw new RevisionConflictError();
        const [row] = await tx
          .insert(strategyAnswerRevisions)
          .values({
            brandId,
            questionId: data.questionId,
            revision: data.expectedRevision + 1,
            state: data.state,
            value: data.value,
          })
          .returning();
        if (!row) throw new PersistenceNotFoundError();
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error, 'strategy_answer_revisions_brand_question_revision_unique')) {
        throw new RevisionConflictError();
      }
      throw error;
    }
  }
}
