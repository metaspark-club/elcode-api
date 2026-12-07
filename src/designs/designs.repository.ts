import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { postCaptionRevisions } from '../db/schema/captions.js';
import { designRenders, designs, designVersions } from '../db/schema/designs.js';
import { posts } from '../db/schema/posts.js';

type DraftValues = Pick<DesignRow, 'captionRevisionId' | 'document'>;
export type DesignRow = typeof designs.$inferSelect;
export type DesignVersion = typeof designVersions.$inferSelect;

const versionSummary = {
  number: designVersions.number,
  captionRevisionId: designVersions.captionRevisionId,
  createdAt: designVersions.createdAt,
  render: {
    state: designRenders.state,
    s3Key: designRenders.s3Key,
    failure: designRenders.failure,
  },
};

@Injectable()
export class DesignsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async get(brandId: string, postId: string, db: DbExecutor = this.db) {
    const [design] = await db
      .select()
      .from(designs)
      .where(and(eq(designs.brandId, brandId), eq(designs.postId, postId)));
    return design;
  }

  async insert(brandId: string, postId: string, values: DraftValues, tx: Transaction) {
    const [design] = await tx
      .insert(designs)
      .values({ brandId, postId, ...values })
      .returning();
    if (!design) throw new Error('Design insert did not return a row');
    return design;
  }

  async updateDraft(design: DesignRow, values: DraftValues, tx: Transaction) {
    const [updated] = await tx
      .update(designs)
      .set({ ...values, draftRevision: design.draftRevision + 1 })
      .where(and(eq(designs.brandId, design.brandId), eq(designs.id, design.id)))
      .returning();
    if (!updated) throw new Error('Design update did not return a row');
    return updated;
  }

  async markDesignEditing(brandId: string, postId: string, tx: Transaction) {
    await tx
      .update(posts)
      .set({ state: 'design_editing' })
      .where(
        and(
          eq(posts.brandId, brandId),
          eq(posts.id, postId),
          inArray(posts.state, ['caption_approved', 'approved']),
        ),
      );
  }

  listVersions(design: DesignRow, db: DbExecutor) {
    return db
      .select(versionSummary)
      .from(designVersions)
      .innerJoin(designRenders, eq(designRenders.versionId, designVersions.id))
      .where(this.versionScope(design))
      .orderBy(desc(designVersions.number));
  }

  async getVersion(design: DesignRow, number: number, db: DbExecutor = this.db) {
    const [version] = await this.versionWithCaption(db).where(
      and(this.versionScope(design), eq(designVersions.number, number)),
    );
    return version;
  }

  async latestVersion(design: DesignRow, db: DbExecutor) {
    const [version] = await this.versionWithCaption(db)
      .where(this.versionScope(design))
      .orderBy(desc(designVersions.number))
      .limit(1);
    return version;
  }

  private versionWithCaption(db: DbExecutor) {
    return db
      .select({
        ...versionSummary,
        id: designVersions.id,
        brandId: designVersions.brandId,
        postId: designVersions.postId,
        document: designVersions.document,
        captionText: postCaptionRevisions.text,
        captionFactIds: postCaptionRevisions.factIds,
      })
      .from(designVersions)
      .innerJoin(designRenders, eq(designRenders.versionId, designVersions.id))
      .innerJoin(
        postCaptionRevisions,
        and(
          eq(postCaptionRevisions.brandId, designVersions.brandId),
          eq(postCaptionRevisions.postId, designVersions.postId),
          eq(postCaptionRevisions.id, designVersions.captionRevisionId),
        ),
      );
  }

  async appendVersion(design: DesignRow, captionRevisionId: string, tx: Transaction) {
    const [latest] = await tx
      .select({ number: designVersions.number })
      .from(designVersions)
      .where(this.versionScope(design))
      .orderBy(desc(designVersions.number))
      .limit(1);
    const { brandId, postId, id: designId, document } = design;
    const [version] = await tx
      .insert(designVersions)
      .values({
        brandId,
        postId,
        designId,
        number: (latest?.number ?? 0) + 1,
        document,
        captionRevisionId,
      })
      .returning();
    if (!version) throw new Error('Design version insert did not return a row');
    return version;
  }

  private versionScope(design: DesignRow) {
    return and(eq(designVersions.brandId, design.brandId), eq(designVersions.designId, design.id));
  }
}
