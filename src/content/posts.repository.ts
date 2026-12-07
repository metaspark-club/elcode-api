import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import {
  PersistenceNotFoundError,
  RevisionConflictError,
} from '../common/errors/persistence.errors.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { postBriefRevisions, posts } from '../db/schema/posts.js';
import type { BriefPrice, BriefRevisionRow, PostRow } from '../db/schema/posts.js';
import { strategyPackageVersions } from '../db/schema/strategy.js';
import type { CustomerAction } from '../settings/workspace-settings.rules.js';
import type { BriefSelection } from './brief.rules.js';

/** What a brief revision holds besides its numbering. */
export interface BriefContent extends BriefSelection {
  packageVersionId: string;
  customerAction: CustomerAction;
  prices: BriefPrice[];
}

export interface CurrentPost {
  post: PostRow;
  brief: BriefRevisionRow;
  packageVersionNumber: number;
}

function briefValues(content: BriefContent) {
  return {
    packageVersionId: content.packageVersionId,
    objectiveId: content.objective_id,
    segmentId: content.segment_id,
    pillarId: content.pillar_id,
    campaignId: content.campaign_id,
    ctaId: content.cta_id,
    customerAction: content.customerAction,
    prices: content.prices,
  };
}

@Injectable()
export class PostsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  private current(db: DbExecutor) {
    return db
      .select({
        post: posts,
        brief: postBriefRevisions,
        packageVersionNumber: strategyPackageVersions.number,
      })
      .from(posts)
      .innerJoin(
        postBriefRevisions,
        and(
          eq(postBriefRevisions.postId, posts.id),
          eq(postBriefRevisions.brandId, posts.brandId),
          eq(postBriefRevisions.revision, posts.currentBriefRevision),
        ),
      )
      .innerJoin(
        strategyPackageVersions,
        and(
          eq(strategyPackageVersions.id, postBriefRevisions.packageVersionId),
          eq(strategyPackageVersions.brandId, postBriefRevisions.brandId),
        ),
      )
      .$dynamic();
  }

  /** The brand's posts with their current briefs, most recently changed first. */
  list(brandId: string, db: DbExecutor = this.db): Promise<CurrentPost[]> {
    return this.current(db)
      .where(eq(posts.brandId, brandId))
      .orderBy(desc(postBriefRevisions.createdAt), desc(posts.id));
  }

  async get(brandId: string, postId: string, db: DbExecutor = this.db) {
    const [row] = await this.current(db).where(
      and(eq(posts.brandId, brandId), eq(posts.id, postId)),
    );
    return row;
  }

  /** A new post in `drafting` with brief revision 1. */
  create(
    brandId: string,
    name: string,
    brief: BriefContent,
    transaction?: Transaction,
  ): Promise<CurrentPost> {
    const create = async (tx: Transaction) => {
      const [post] = await tx.insert(posts).values({ brandId, name }).returning();
      if (!post) throw new PersistenceNotFoundError();
      await tx
        .insert(postBriefRevisions)
        .values({ brandId, postId: post.id, revision: 1, ...briefValues(brief) });
      const row = await this.get(brandId, post.id, tx);
      if (!row) throw new PersistenceNotFoundError();
      return row;
    };
    return transaction ? create(transaction) : this.db.transaction(create);
  }

  /** Appends the next brief revision if the current one is still `expectedRevision`. */
  async appendBrief(
    brandId: string,
    postId: string,
    expectedRevision: number,
    brief: BriefContent,
  ): Promise<CurrentPost> {
    return this.db.transaction(async (tx) => {
      const next = expectedRevision + 1;
      // Compare-and-set on the pointer: it takes the row lock and fences concurrent writers.
      const [moved] = await tx
        .update(posts)
        .set({ currentBriefRevision: next, state: 'drafting' })
        .where(
          and(
            eq(posts.brandId, brandId),
            eq(posts.id, postId),
            eq(posts.currentBriefRevision, expectedRevision),
          ),
        )
        .returning({ id: posts.id });
      if (!moved) throw new RevisionConflictError();
      await tx
        .insert(postBriefRevisions)
        .values({ brandId, postId, revision: next, ...briefValues(brief) });
      const row = await this.get(brandId, postId, tx);
      if (!row) throw new PersistenceNotFoundError();
      return row;
    });
  }
}
