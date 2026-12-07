import { Injectable } from '@nestjs/common';
import { and, countDistinct, desc, eq, exists, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgSelect } from 'drizzle-orm/pg-core';
import type { DbExecutor } from '../db/db.js';
import { postFinalApprovals } from '../db/schema/designs.js';
import { postBriefRevisions } from '../db/schema/posts.js';
import { strategyPackageVersions } from '../db/schema/strategy.js';
import { FinalApprovalRepository } from './final-approval.repository.js';
import type { LibraryQuery } from './library.schemas.js';

type CurrentApprovals = ReturnType<FinalApprovalRepository['current']>;
type LibraryFilters = Pick<LibraryQuery, 'q' | 'tag'>;

function itemFields(current: CurrentApprovals) {
  return {
    approvalId: current.approvalId,
    postId: current.postId,
    name: current.name,
    tags: current.tags,
    approvedAt: current.approvedAt,
    packageVersionId: strategyPackageVersions.id,
    packageVersionNumber: strategyPackageVersions.number,
    versionNumber: current.version_number,
    s3Key: current.s3Key,
    width: current.width,
    height: current.height,
  };
}

function hasTag(current: CurrentApprovals, predicate: SQL, db: DbExecutor) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(sql`unnest(${current.tags}) as tag(value)`)
      .where(predicate),
  );
}

@Injectable()
export class LibraryRepository {
  constructor(private readonly approvals: FinalApprovalRepository) {}

  async stats(brandId: string, db: DbExecutor) {
    const current = this.approvals.current(brandId, db);
    const [row] = await db
      .select({
        total: countDistinct(current.postId),
        tags: sql<string[]>`coalesce(array_agg(distinct tag.value order by tag.value)
          filter (where tag.value is not null), '{}')`,
      })
      .from(current)
      .leftJoinLateral(sql`unnest(${current.tags}) as tag(value)`, sql`true`);
    if (!row) throw new Error('Library aggregate did not return a row');
    return row;
  }

  async anchor(brandId: string, cursor: string, db: DbExecutor) {
    const [row] = await db
      .select({
        approvalId: postFinalApprovals.id,
        // Keep the database timestamp's microseconds when comparing pages.
        approvedAt: sql<string>`${postFinalApprovals.approvedAt}::text`,
      })
      .from(postFinalApprovals)
      .where(
        and(eq(postFinalApprovals.brandId, brandId), eq(postFinalApprovals.id, BigInt(cursor))),
      );
    return row;
  }

  page(
    brandId: string,
    { q, tag }: LibraryFilters,
    limit: number,
    anchor: Awaited<ReturnType<LibraryRepository['anchor']>>,
    db: DbExecutor,
  ) {
    const current = this.approvals.current(brandId, db);
    const search = q
      ? sql`(strpos(lower(${current.name}), lower(${q})) > 0 or
          ${hasTag(current, sql`strpos(lower(tag.value), lower(${q})) > 0`, db)})`
      : undefined;
    const exactTag = tag ? hasTag(current, sql`lower(tag.value) = lower(${tag})`, db) : undefined;
    const after = anchor
      ? sql`(${current.approvedAt}, ${current.approvalId}) <
          (${anchor.approvedAt}::timestamptz, ${anchor.approvalId}::bigint)`
      : undefined;
    return this.withPackage(db.select(itemFields(current)).from(current).$dynamic(), current)
      .where(and(search, exactTag, after))
      .orderBy(desc(current.approvedAt), desc(current.approvalId))
      .limit(limit);
  }

  async get(brandId: string, postId: string, db: DbExecutor) {
    const current = this.approvals.current(brandId, db);
    const selection = db
      .select({
        ...itemFields(current),
        captionText: current.captionText,
        captionFactIds: current.captionFactIds,
        document: current.document,
      })
      .from(current)
      .$dynamic();
    const [row] = await this.withPackage(selection, current).where(eq(current.postId, postId));
    return row;
  }

  private withPackage<T extends PgSelect>(query: T, current: CurrentApprovals) {
    return query
      .innerJoin(
        postBriefRevisions,
        and(
          eq(postBriefRevisions.postId, current.postId),
          eq(postBriefRevisions.brandId, current.brandId),
          eq(postBriefRevisions.revision, current.briefRevision),
        ),
      )
      .innerJoin(
        strategyPackageVersions,
        eq(strategyPackageVersions.id, postBriefRevisions.packageVersionId),
      );
  }
}
