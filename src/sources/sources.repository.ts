import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, max, ne, or, sql } from 'drizzle-orm';
import { PersistenceNotFoundError } from '../common/errors/persistence.errors.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { photoDescriptions } from '../db/schema/ingestion.js';
import { sourceUsageDecisionLog, sourceUsageDecisions } from '../db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../db/schema/sources.js';

export type SourceFile = typeof sourceFiles.$inferSelect;
export type SourceRevision = typeof sourceRevisions.$inferSelect;
export type SourceUsageDecision = typeof sourceUsageDecisions.$inferSelect;
type UsageKey = Pick<SourceUsageDecision, 'brandId' | 'fileId' | 'sourceRevision'>;
type UsageWrite = Omit<SourceUsageDecision, keyof UsageKey | 'createdAt' | 'updatedAt'>;

export function usageForRevision() {
  return and(
    eq(sourceUsageDecisions.brandId, sourceRevisions.brandId),
    eq(sourceUsageDecisions.fileId, sourceRevisions.fileId),
    eq(sourceUsageDecisions.sourceRevision, sourceRevisions.revision),
  );
}

export function fileForRevision() {
  return and(
    eq(sourceFiles.brandId, sourceRevisions.brandId),
    eq(sourceFiles.id, sourceRevisions.fileId),
  );
}

export function currentSourceRevision() {
  return and(
    eq(sourceFiles.archived, false),
    eq(sourceFiles.currentRevision, sourceRevisions.revision),
    eq(sourceRevisions.processingState, 'stored'),
  );
}

/** The revision's usage decision is scoped to the same brand, file and version. */
export function sourceAllowsPostFacts() {
  return and(currentSourceRevision(), eq(sourceUsageDecisions.decision, 'use_in_posts'));
}

function descriptionForRevision() {
  return and(
    eq(photoDescriptions.brandId, sourceRevisions.brandId),
    eq(photoDescriptions.fileId, sourceRevisions.fileId),
    eq(photoDescriptions.revision, sourceRevisions.revision),
  );
}

@Injectable()
export class SourcesRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(run);
  }

  /** The brand's files with their current stored revision, for strategy links (D-29). */
  async linkedFiles(
    brandId: string,
    fileIds: readonly string[],
    db: DbExecutor = this.db,
  ): Promise<Array<{ file: SourceFile; revision: SourceRevision }>> {
    if (!fileIds.length) return [];
    return db
      .select({ file: sourceFiles, revision: sourceRevisions })
      .from(sourceFiles)
      .innerJoin(
        sourceRevisions,
        and(
          eq(sourceRevisions.brandId, sourceFiles.brandId),
          eq(sourceRevisions.fileId, sourceFiles.id),
          eq(sourceRevisions.revision, sourceFiles.currentRevision),
        ),
      )
      .where(and(eq(sourceFiles.brandId, brandId), inArray(sourceFiles.id, fileIds)));
  }

  list(brandId: string, archived: boolean) {
    return this.db
      .select()
      .from(sourceFiles)
      .where(
        and(
          eq(sourceFiles.brandId, brandId),
          eq(sourceFiles.archived, archived),
          isNotNull(sourceFiles.currentRevision),
        ),
      )
      .orderBy(desc(sourceFiles.createdAt), sourceFiles.id);
  }

  listReviewQueue(brandId: string, db: DbExecutor = this.db) {
    return db
      .select({ file: sourceFiles, aiPeoplePresent: photoDescriptions.peoplePresent })
      .from(sourceFiles)
      .innerJoin(
        sourceRevisions,
        and(
          eq(sourceRevisions.brandId, sourceFiles.brandId),
          eq(sourceRevisions.fileId, sourceFiles.id),
          eq(sourceRevisions.revision, sourceFiles.currentRevision),
          eq(sourceRevisions.processingState, 'stored'),
        ),
      )
      .leftJoin(sourceUsageDecisions, usageForRevision())
      .leftJoin(photoDescriptions, descriptionForRevision())
      .where(
        and(
          eq(sourceFiles.brandId, brandId),
          eq(sourceFiles.archived, false),
          isNull(sourceUsageDecisions.revision),
        ),
      )
      .orderBy(desc(sourceFiles.createdAt), sourceFiles.id);
  }

  async detail(brandId: string, fileId: string) {
    const rows = await this.db
      .select({ file: sourceFiles, revision: sourceRevisions })
      .from(sourceFiles)
      .innerJoin(
        sourceRevisions,
        and(
          eq(sourceRevisions.brandId, sourceFiles.brandId),
          eq(sourceRevisions.fileId, sourceFiles.id),
          ne(sourceRevisions.processingState, 'abandoned'),
        ),
      )
      .where(and(eq(sourceFiles.brandId, brandId), eq(sourceFiles.id, fileId)))
      .orderBy(desc(sourceRevisions.revision));
    const first = rows[0];
    return first && { file: first.file, revisions: rows.map(({ revision }) => revision) };
  }

  async lockFile(brandId: string, fileId: string, tx: Transaction) {
    const [file] = await tx
      .select()
      .from(sourceFiles)
      .where(and(eq(sourceFiles.brandId, brandId), eq(sourceFiles.id, fileId)))
      .for('update');
    return file;
  }

  async getFile(brandId: string, fileId: string, db: DbExecutor = this.db) {
    const [file] = await db
      .select()
      .from(sourceFiles)
      .where(and(eq(sourceFiles.brandId, brandId), eq(sourceFiles.id, fileId)));
    return file;
  }

  /** Any revision, abandoned included, without a lock. */
  async findRevision(brandId: string, fileId: string, revision: number, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(sourceRevisions)
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          eq(sourceRevisions.fileId, fileId),
          eq(sourceRevisions.revision, revision),
        ),
      );
    return row;
  }

  async latestRevision(brandId: string, fileId: string, tx: Transaction): Promise<number> {
    const [row] = await tx
      .select({ revision: max(sourceRevisions.revision) })
      .from(sourceRevisions)
      .where(and(eq(sourceRevisions.brandId, brandId), eq(sourceRevisions.fileId, fileId)));
    return row?.revision ?? 0;
  }

  async getRevision(brandId: string, fileId: string, revision: number, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(sourceRevisions)
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          eq(sourceRevisions.fileId, fileId),
          eq(sourceRevisions.revision, revision),
          ne(sourceRevisions.processingState, 'abandoned'),
        ),
      );
    return row;
  }

  async lockRevision(brandId: string, fileId: string, revision: number, tx: Transaction) {
    const [row] = await tx
      .select()
      .from(sourceRevisions)
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          eq(sourceRevisions.fileId, fileId),
          eq(sourceRevisions.revision, revision),
        ),
      )
      .for('update');
    return row;
  }

  findEvidenceRevisions(brandId: string, ids: readonly string[], db: DbExecutor) {
    return db
      .select({
        id: sourceRevisions.id,
        originalFilename: sourceRevisions.originalFilename,
        fileName: sourceFiles.name,
        revision: sourceRevisions.revision,
        currentRevision: sourceFiles.currentRevision,
        allowsPostFacts: sql<boolean>`coalesce(${sourceAllowsPostFacts()}, false)`,
      })
      .from(sourceRevisions)
      .innerJoin(sourceFiles, fileForRevision())
      .leftJoin(sourceUsageDecisions, usageForRevision())
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          eq(sourceRevisions.processingState, 'stored'),
          inArray(sourceRevisions.id, ids),
        ),
      );
  }

  async getUsage(brandId: string, fileId: string, revision: number, db: DbExecutor = this.db) {
    const [row] = await db
      .select({
        processingState: sourceRevisions.processingState,
        usage: sourceUsageDecisions,
        aiPeoplePresent: photoDescriptions.peoplePresent,
      })
      .from(sourceRevisions)
      .leftJoin(sourceUsageDecisions, usageForRevision())
      .leftJoin(photoDescriptions, descriptionForRevision())
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          eq(sourceRevisions.fileId, fileId),
          eq(sourceRevisions.revision, revision),
          ne(sourceRevisions.processingState, 'abandoned'),
        ),
      );
    return row;
  }

  claimAbandonedUploads(expiredBefore: Date, retryBefore: Date, limit: number) {
    return this.transaction(async (tx) => {
      // This worker maintenance scan covers all brands. Row locks arbitrate with completion
      // before either path touches the staging object.
      const rows = await tx
        .select({
          id: sourceRevisions.id,
          brandId: sourceRevisions.brandId,
          uploadKey: sourceRevisions.uploadKey,
          s3Key: sourceRevisions.s3Key,
        })
        .from(sourceRevisions)
        .where(
          and(
            isNotNull(sourceRevisions.uploadKey),
            sql`${sourceRevisions.processingState} in ('pending', 'abandoned')`,
            or(
              and(
                eq(sourceRevisions.processingState, 'pending'),
                lte(sourceRevisions.createdAt, expiredBefore),
              ),
              and(
                eq(sourceRevisions.processingState, 'abandoned'),
                lte(sourceRevisions.updatedAt, retryBefore),
              ),
            ),
          ),
        )
        .orderBy(asc(sourceRevisions.updatedAt), asc(sourceRevisions.id))
        .limit(limit)
        .for('update', { skipLocked: true });

      if (rows.length)
        await tx
          .update(sourceRevisions)
          .set({ processingState: 'abandoned', updatedAt: sql`statement_timestamp()` })
          .where(
            or(
              ...rows.map(({ brandId, id }) =>
                and(eq(sourceRevisions.brandId, brandId), eq(sourceRevisions.id, id)),
              ),
            ),
          );
      return rows;
    });
  }

  async clearAbandonedUploadKey(brandId: string, id: string, uploadKey: string) {
    await this.db
      .update(sourceRevisions)
      .set({ uploadKey: null })
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          eq(sourceRevisions.id, id),
          eq(sourceRevisions.processingState, 'abandoned'),
          eq(sourceRevisions.uploadKey, uploadKey),
        ),
      );
  }

  // The caller locks the owning file before checking the expected revision.
  async saveUsage(key: UsageKey, values: UsageWrite, tx: Transaction) {
    const data = { ...key, ...values };
    const [usage] = await tx
      .insert(sourceUsageDecisions)
      .values(data)
      .onConflictDoUpdate({
        target: [
          sourceUsageDecisions.brandId,
          sourceUsageDecisions.fileId,
          sourceUsageDecisions.sourceRevision,
        ],
        set: { ...values, updatedAt: sql`statement_timestamp()` },
      })
      .returning();
    if (!usage) throw new PersistenceNotFoundError();
    await tx.insert(sourceUsageDecisionLog).values({ ...data, createdAt: usage.updatedAt });
    return usage;
  }

  async createFile(
    brandId: string,
    data: Pick<typeof sourceFiles.$inferInsert, 'name' | 'kind' | 'currentRevision'>,
    tx: Transaction,
  ) {
    const [file] = await tx
      .insert(sourceFiles)
      .values({ ...data, brandId })
      .returning();
    if (!file) throw new PersistenceNotFoundError();
    return file;
  }

  async createRevision(
    brandId: string,
    data: Omit<typeof sourceRevisions.$inferInsert, 'brandId'>,
    tx: Transaction,
  ) {
    const [revision] = await tx
      .insert(sourceRevisions)
      .values({ ...data, brandId })
      .returning();
    if (!revision) throw new PersistenceNotFoundError();
    return revision;
  }

  async markStored(
    row: SourceRevision,
    mimeType: NonNullable<SourceRevision['mimeType']>,
    tx: Transaction,
  ) {
    const [revision] = await tx
      .update(sourceRevisions)
      .set({ processingState: 'stored', mimeType, updatedAt: sql`now()` })
      .where(
        and(
          eq(sourceRevisions.brandId, row.brandId),
          eq(sourceRevisions.fileId, row.fileId),
          eq(sourceRevisions.revision, row.revision),
          eq(sourceRevisions.processingState, 'pending'),
        ),
      )
      .returning();
    if (!revision) throw new PersistenceNotFoundError();
    await tx
      .update(sourceFiles)
      .set({
        currentRevision: sql`greatest(${sourceFiles.currentRevision}, ${row.revision})`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(sourceFiles.brandId, row.brandId), eq(sourceFiles.id, row.fileId)));
    return revision;
  }

  async setArchived(brandId: string, fileId: string, archived: boolean, tx: Transaction) {
    const [file] = await tx
      .update(sourceFiles)
      .set({ archived, updatedAt: sql`now()` })
      .where(and(eq(sourceFiles.brandId, brandId), eq(sourceFiles.id, fileId)))
      .returning();
    if (!file) throw new PersistenceNotFoundError();
    return file;
  }
}
