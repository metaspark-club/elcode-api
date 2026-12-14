import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { postCaptionRevisions } from '../db/schema/captions.js';
import { designs } from '../db/schema/designs.js';
import { photoDescriptions } from '../db/schema/ingestion.js';
import { posts } from '../db/schema/posts.js';
import { sourceUsageDecisions } from '../db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../db/schema/sources.js';
import { strategyPackageVersions } from '../db/schema/strategy.js';
import {
  currentSourceRevision,
  fileForRevision,
  usageForRevision,
} from '../sources/sources.repository.js';

/** A file revision with everything the posts eligibility rule (D-13) looks at. */
export type FileRevisionForPosts = Awaited<
  ReturnType<ContextRepository['describedPhotos']>
>[number];

@Injectable()
export class ContextRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  private revisions(brandId: string, db: DbExecutor = this.db) {
    return db
      .select({
        revisionId: sourceRevisions.id,
        brandId: sourceRevisions.brandId,
        fileId: sourceRevisions.fileId,
        revision: sourceRevisions.revision,
        currentRevision: sourceFiles.currentRevision,
        kind: sourceFiles.kind,
        processingState: sourceRevisions.processingState,
        mimeType: sourceRevisions.mimeType,
        s3Key: sourceRevisions.s3Key,
        archived: sourceFiles.archived,
        createdAt: sourceRevisions.createdAt,
        usage: sourceUsageDecisions,
        description: photoDescriptions.output,
        aiPeoplePresent: photoDescriptions.peoplePresent,
      })
      .from(sourceRevisions)
      .innerJoin(sourceFiles, fileForRevision())
      .leftJoin(sourceUsageDecisions, usageForRevision())
      .leftJoin(
        photoDescriptions,
        and(
          eq(photoDescriptions.brandId, sourceRevisions.brandId),
          eq(photoDescriptions.fileId, sourceRevisions.fileId),
          eq(photoDescriptions.revision, sourceRevisions.revision),
        ),
      )
      .where(eq(sourceRevisions.brandId, brandId))
      .$dynamic();
  }

  currentFileRevisions(brandId: string, fileIds: string[], db: DbExecutor) {
    if (fileIds.length === 0) return Promise.resolve([]);
    return this.revisions(brandId, db).where(
      and(
        eq(sourceRevisions.brandId, brandId),
        currentSourceRevision(),
        inArray(sourceRevisions.fileId, fileIds),
      ),
    );
  }

  photoRevisionsById(brandId: string, revisionIds: string[]) {
    if (revisionIds.length === 0) return Promise.resolve([]);
    return this.revisions(brandId).where(
      and(
        eq(sourceRevisions.brandId, brandId),
        eq(sourceFiles.kind, 'photo'),
        inArray(sql`${sourceRevisions.id}::text`, revisionIds),
      ),
    );
  }

  /** Current described photos marked use in posts, newest first; callers apply the full rule. */
  describedPhotos(brandId: string) {
    return this.revisions(brandId)
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          eq(sourceFiles.kind, 'photo'),
          currentSourceRevision(),
          eq(sourceUsageDecisions.decision, 'use_in_posts'),
          isNotNull(photoDescriptions.id),
        ),
      )
      .orderBy(desc(sourceRevisions.createdAt), desc(sourceRevisions.id));
  }

  /** Current documents and notes marked use in posts; callers apply the full rule. */
  documentsForPosts(brandId: string) {
    return this.revisions(brandId).where(
      and(
        eq(sourceRevisions.brandId, brandId),
        inArray(sourceFiles.kind, ['document', 'note']),
        currentSourceRevision(),
        eq(sourceUsageDecisions.decision, 'use_in_posts'),
      ),
    );
  }

  /** The given revisions of the brand's files, whatever their state. */
  fileRevisions(brandId: string, pins: ReadonlyArray<{ fileId: string; revision: number }>) {
    if (pins.length === 0) return Promise.resolve([]);
    return this.revisions(brandId).where(
      and(
        eq(sourceRevisions.brandId, brandId),
        or(
          ...pins.map((pin) =>
            and(eq(sourceRevisions.fileId, pin.fileId), eq(sourceRevisions.revision, pin.revision)),
          ),
        ),
      ),
    );
  }

  /** File IDs of the brand's source revisions, for fact locators. */
  async filesOfRevisions(
    brandId: string,
    revisionIds: readonly string[],
    db: DbExecutor = this.db,
  ) {
    if (revisionIds.length === 0) return new Map<string, string>();
    const rows = await db
      .select({ id: sql<string>`${sourceRevisions.id}::text`, fileId: sourceRevisions.fileId })
      .from(sourceRevisions)
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          inArray(sql`${sourceRevisions.id}::text`, [...revisionIds]),
        ),
      );
    return new Map(rows.map((row) => [row.id, row.fileId]));
  }

  /** Freshness (D-19): a published version never changes, so its revision is its number. */
  async packageVersionForShare(brandId: string, versionId: string, tx: Transaction) {
    const [row] = await tx
      .select({ number: strategyPackageVersions.number })
      .from(strategyPackageVersions)
      .where(
        and(
          eq(strategyPackageVersions.brandId, brandId),
          eq(strategyPackageVersions.id, versionId),
        ),
      );
    return row?.number;
  }

  /** Freshness (D-19): a post's brief revision is current while the post points at it. */
  async briefRevisionForShare(brandId: string, postId: string, tx: Transaction) {
    const [row] = await tx
      .select({ revision: posts.currentBriefRevision })
      .from(posts)
      .where(and(eq(posts.brandId, brandId), eq(posts.id, postId)))
      .for('share');
    return row?.revision;
  }

  /** A post's latest caption revision, after the lock caption writes take (D-37). */
  async captionRevisionForShare(brandId: string, postId: string, tx: Transaction) {
    const [post] = await tx
      .select({ id: posts.id })
      .from(posts)
      .where(and(eq(posts.brandId, brandId), eq(posts.id, postId)))
      .for('share');
    if (!post) return undefined;
    const [row] = await tx
      .select({ revision: postCaptionRevisions.revision })
      .from(postCaptionRevisions)
      .where(
        and(eq(postCaptionRevisions.brandId, brandId), eq(postCaptionRevisions.postId, postId)),
      )
      .orderBy(desc(postCaptionRevisions.revision))
      .limit(1);
    return row?.revision;
  }

  async designRevisionForShare(brandId: string, postId: string, tx: Transaction) {
    const [row] = await tx
      .select({ revision: designs.draftRevision })
      .from(designs)
      .where(and(eq(designs.brandId, brandId), eq(designs.postId, postId)))
      .for('share');
    return row?.revision;
  }
}
