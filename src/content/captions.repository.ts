import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { RevisionConflictError } from '../common/errors/persistence.errors.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import {
  postCaptionRevisions,
  postCaptionRewrites,
  postCaptionRuns,
} from '../db/schema/captions.js';
import { posts } from '../db/schema/posts.js';

@Injectable()
export class CaptionsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /** Serialises writes that depend on a post's current caption or brief. */
  async lockPost(brandId: string, postId: string, tx: Transaction) {
    const [post] = await tx
      .select({ id: posts.id, state: posts.state })
      .from(posts)
      .where(and(eq(posts.brandId, brandId), eq(posts.id, postId)))
      .for('update');
    return post;
  }

  async latestRun(brandId: string, postId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(postCaptionRuns)
      .where(and(eq(postCaptionRuns.brandId, brandId), eq(postCaptionRuns.postId, postId)))
      .orderBy(desc(postCaptionRuns.createdAt), desc(postCaptionRuns.id))
      .limit(1);
    return row;
  }

  async insertRun(
    brandId: string,
    data: { postId: string; operationId: string; briefRevision: number },
    db: DbExecutor = this.db,
  ) {
    await db.insert(postCaptionRuns).values({ ...data, brandId });
  }

  async latestRewrite(brandId: string, postId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(postCaptionRewrites)
      .where(and(eq(postCaptionRewrites.brandId, brandId), eq(postCaptionRewrites.postId, postId)))
      .orderBy(desc(postCaptionRewrites.createdAt), desc(postCaptionRewrites.id))
      .limit(1);
    return row;
  }

  async getRewrite(brandId: string, postId: string, id: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(postCaptionRewrites)
      .where(
        and(
          eq(postCaptionRewrites.brandId, brandId),
          eq(postCaptionRewrites.postId, postId),
          eq(postCaptionRewrites.id, id),
        ),
      );
    return row;
  }

  async insertRewrite(
    brandId: string,
    data: Omit<typeof postCaptionRewrites.$inferInsert, 'id' | 'brandId' | 'createdAt'>,
    db: DbExecutor = this.db,
  ) {
    await db.insert(postCaptionRewrites).values({ ...data, brandId });
  }

  async latestCaption(brandId: string, postId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(postCaptionRevisions)
      .where(
        and(eq(postCaptionRevisions.brandId, brandId), eq(postCaptionRevisions.postId, postId)),
      )
      .orderBy(desc(postCaptionRevisions.revision))
      .limit(1);
    return row;
  }

  /**
   * The post's caption, with `approved` true only when its latest revision is approved and was
   * saved for the post's current brief. Every reader that reports or relies on approval uses this.
   */
  async currentCaption(brandId: string, postId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select({ caption: postCaptionRevisions, briefRevision: posts.currentBriefRevision })
      .from(postCaptionRevisions)
      .innerJoin(
        posts,
        and(
          eq(posts.id, postCaptionRevisions.postId),
          eq(posts.brandId, postCaptionRevisions.brandId),
        ),
      )
      .where(
        and(eq(postCaptionRevisions.brandId, brandId), eq(postCaptionRevisions.postId, postId)),
      )
      .orderBy(desc(postCaptionRevisions.revision))
      .limit(1);
    if (!row) return undefined;
    const { caption, briefRevision } = row;
    return { ...caption, approved: caption.approved && caption.briefRevision === briefRevision };
  }

  /** Appends the next revision and moves the post to the matching state. */
  async append(
    brandId: string,
    postId: string,
    expectedRevision: number,
    data: { text: string; briefRevision: number; approved: boolean; factIds: string[] },
    tx: Transaction,
  ) {
    await this.lockPost(brandId, postId, tx);
    const current = await this.latestCaption(brandId, postId, tx);
    if ((current?.revision ?? 0) !== expectedRevision) throw new RevisionConflictError();
    const [inserted] = await tx
      .insert(postCaptionRevisions)
      .values({ ...data, brandId, postId, revision: expectedRevision + 1 })
      .returning({ id: postCaptionRevisions.id });
    if (!inserted) throw new Error('Caption insert did not return a row');
    await this.setState(brandId, postId, data.approved, tx);
    return inserted.id;
  }

  async setState(brandId: string, postId: string, approved: boolean, tx: Transaction) {
    await tx
      .update(posts)
      .set({ state: approved ? 'caption_approved' : 'drafting' })
      .where(and(eq(posts.brandId, brandId), eq(posts.id, postId)));
  }
}
