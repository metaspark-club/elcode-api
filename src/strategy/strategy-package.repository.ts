import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  DuplicateRecordError,
  PersistenceNotFoundError,
} from '../common/errors/persistence.errors.js';
import { isUniqueViolation } from '../db/database-error.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { strategyPackageVersions, strategySectionReviews } from '../db/schema/strategy.js';
import type {
  AnswerRevisions,
  PackageContent,
  ReviewableSectionId,
  ReviewRecord,
} from './strategy-package.rules.js';

@Injectable()
export class StrategyPackageRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async latestReviews(
    brandId: string,
    db: DbExecutor = this.db,
  ): Promise<Map<string, ReviewRecord>> {
    const rows = await db
      .selectDistinctOn([strategySectionReviews.sectionId])
      .from(strategySectionReviews)
      .where(eq(strategySectionReviews.brandId, brandId))
      .orderBy(
        strategySectionReviews.sectionId,
        desc(strategySectionReviews.createdAt),
        desc(strategySectionReviews.id),
      );
    return new Map(rows.map((row) => [row.sectionId, row]));
  }
  async appendReview(
    brandId: string,
    data: { sectionId: ReviewableSectionId; answerRevisions: AnswerRevisions; withGaps: boolean },
    db: DbExecutor = this.db,
  ): Promise<ReviewRecord> {
    const [row] = await db
      .insert(strategySectionReviews)
      .values({ brandId, ...data })
      .returning();
    if (!row) throw new PersistenceNotFoundError();
    return row;
  }
  async latestVersion(brandId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(strategyPackageVersions)
      .where(eq(strategyPackageVersions.brandId, brandId))
      .orderBy(desc(strategyPackageVersions.number))
      .limit(1);
    return row;
  }
  listVersions(brandId: string, db: DbExecutor = this.db) {
    return db
      .select({
        id: strategyPackageVersions.id,
        number: strategyPackageVersions.number,
        publishedAt: strategyPackageVersions.publishedAt,
        gapCount: sql<number>`jsonb_array_length(${strategyPackageVersions.content}->'gaps')`,
      })
      .from(strategyPackageVersions)
      .where(eq(strategyPackageVersions.brandId, brandId))
      .orderBy(desc(strategyPackageVersions.number));
  }
  async getVersion(brandId: string, number: number, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(strategyPackageVersions)
      .where(
        and(
          eq(strategyPackageVersions.brandId, brandId),
          eq(strategyPackageVersions.number, number),
        ),
      );
    return row;
  }
  async insertVersion(
    brandId: string,
    data: { number: number; content: PackageContent },
    db: DbExecutor,
  ) {
    try {
      const [row] = await db
        .insert(strategyPackageVersions)
        .values({ brandId, ...data })
        .returning();
      if (!row) throw new PersistenceNotFoundError();
      return row;
    } catch (error) {
      if (isUniqueViolation(error, 'strategy_package_versions_brand_number_unique'))
        throw new DuplicateRecordError();
      throw error;
    }
  }
  repeatableRead<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(fn, { isolationLevel: 'repeatable read' });
  }
}
