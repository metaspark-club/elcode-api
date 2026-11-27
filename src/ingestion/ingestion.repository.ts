import type {
  IngestionClassifySourceOutput,
  IngestionDescribePhotoOutput,
  IngestionParseDocumentOutput,
  Provenance,
} from '@elcode-org/contracts';
import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Dependency } from '../ai-integration/input-hash.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import {
  evidenceItems,
  evidenceReviewLog,
  ingestionJobs,
  ingestionStepResults,
  photoDescriptions,
  pendingIngestionBatches,
  sourceClassifications,
  sourcePassages,
} from '../db/schema/ingestion.js';
import { sourceFiles, sourceRevisions } from '../db/schema/sources.js';
import { sourceUsageDecisions } from '../db/schema/source-usage.js';
import type { ConditionDecision, EvidenceStatus } from '../knowledge/evidence-review.rules.js';
import { EXTRACT_BATCH_SIZE, SCREEN_BATCH_SIZE } from './ingestion.rules.js';
import type { ProcessingOutcome, ProcessingStep } from './ingestion.rules.js';

export type IngestionJob = typeof ingestionJobs.$inferSelect;
export type SourcePassage = typeof sourcePassages.$inferSelect;
export type NewEvidence = Omit<
  typeof evidenceItems.$inferInsert,
  | 'brandId'
  | 'fileId'
  | 'revision'
  | 'operationId'
  | 'status'
  | 'id'
  | 'runNumber'
  | 'reviewRevision'
  | 'reviewedBy'
  | 'reviewedAt'
>;

interface EvidenceFilters {
  status?: EvidenceStatus;
  file?: string;
  after?: string;
  limit: number;
}

function revisionOf({ brandId, fileId, revision }: IngestionJob) {
  return { brandId, fileId, revision };
}

function passageRevision({ brandId, fileId, revision }: IngestionJob) {
  return and(
    eq(sourcePassages.brandId, brandId),
    eq(sourcePassages.fileId, fileId),
    eq(sourcePassages.revision, revision),
    eq(sourcePassages.retired, false),
  );
}

export function evidencePassage() {
  return and(
    eq(sourcePassages.brandId, evidenceItems.brandId),
    eq(sourcePassages.fileId, evidenceItems.fileId),
    eq(sourcePassages.revision, evidenceItems.revision),
    eq(sourcePassages.runNumber, evidenceItems.runNumber),
    eq(sourcePassages.ordinal, evidenceItems.passageOrdinal),
  );
}

const activeEvidence = and(
  eq(sourcePassages.retired, false),
  eq(ingestionJobs.cancelled, false),
  eq(ingestionJobs.state, 'ready_for_review'),
);

function jobRevision(brandId: string, fileId: string, revision: number) {
  return and(
    eq(ingestionJobs.brandId, brandId),
    eq(ingestionJobs.fileId, fileId),
    eq(ingestionJobs.revision, revision),
  );
}

function activeOperation(brandId: string, operationId: string) {
  return and(
    eq(ingestionJobs.brandId, brandId),
    eq(ingestionJobs.operationId, operationId),
    eq(ingestionJobs.cancelled, false),
  );
}

@Injectable()
export class IngestionRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async getJob(brandId: string, fileId: string, revision: number, tx: Transaction) {
    const [row] = await tx
      .select()
      .from(ingestionJobs)
      .where(jobRevision(brandId, fileId, revision));
    return row;
  }

  async start(
    job: Pick<
      IngestionJob,
      'brandId' | 'fileId' | 'revision' | 'operationId' | 'runNumber' | 'replacementText' | 'step'
    >,
    tx: Transaction,
  ) {
    await tx
      .insert(ingestionJobs)
      .values(job)
      .onConflictDoUpdate({
        target: [ingestionJobs.brandId, ingestionJobs.fileId, ingestionJobs.revision],
        set: {
          operationId: job.operationId,
          runNumber: job.runNumber,
          replacementText: job.replacementText,
          state: 'stored',
          step: job.step,
          cancelled: false,
          errorReason: null,
          warning: null,
          parseMetadata: null,
          provenance: null,
          updatedAt: sql`now()`,
        },
      });
    await this.notePendingBatch(job.brandId, tx);
  }

  async discard(job: IngestionJob, tx: Transaction) {
    await tx
      .update(ingestionJobs)
      .set({ cancelled: true, updatedAt: sql`now()` })
      .where(jobRevision(job.brandId, job.fileId, job.revision));
    // Keep the passages that anchor a review history when the extraction is superseded.
    await tx
      .update(sourcePassages)
      .set({ retired: true })
      .where(
        and(
          passageRevision(job),
          exists(
            tx
              .select({ id: evidenceItems.id })
              .from(evidenceItems)
              .where(and(evidencePassage(), gt(evidenceItems.reviewRevision, 1))),
          ),
        ),
      );
    await tx.delete(sourcePassages).where(passageRevision(job));
    await tx
      .delete(sourceClassifications)
      .where(
        and(
          eq(sourceClassifications.brandId, job.brandId),
          eq(sourceClassifications.fileId, job.fileId),
          eq(sourceClassifications.revision, job.revision),
        ),
      );
  }

  async markAnalysing(brandId: string, operationId: string) {
    await this.db
      .update(ingestionJobs)
      .set({ state: 'analysing', updatedAt: sql`now()` })
      .where(and(activeOperation(brandId, operationId), eq(ingestionJobs.state, 'stored')));
  }

  async finish(brandId: string, operationId: string, outcome: ProcessingOutcome, tx: Transaction) {
    const [updated] = await tx
      .update(ingestionJobs)
      .set({ ...outcome, updatedAt: sql`now()` })
      .where(activeOperation(brandId, operationId))
      .returning({ id: ingestionJobs.id });
    if (updated) await this.notePendingBatch(brandId, tx);
  }

  private notePendingBatch(brandId: string, tx: Transaction) {
    return tx
      .insert(pendingIngestionBatches)
      .values({ brandId })
      .onConflictDoUpdate({
        target: pendingIngestionBatches.brandId,
        set: { activityAt: sql`clock_timestamp()`, settlementFailures: 0, nextSettlementAt: null },
      });
  }

  async currentRevisionForShare(brandId: string, recordId: string, tx: Transaction) {
    const [row] = await tx
      .select({ revision: sourceFiles.currentRevision })
      .from(sourceRevisions)
      .innerJoin(
        sourceFiles,
        and(
          eq(sourceFiles.brandId, sourceRevisions.brandId),
          eq(sourceFiles.id, sourceRevisions.fileId),
        ),
      )
      .where(and(eq(sourceRevisions.brandId, brandId), eq(sourceRevisions.id, recordId)))
      .for('share', { of: sourceFiles });
    return row?.revision ?? undefined;
  }

  async jobForResult(brandId: string, operationId: string, pin: Dependency, tx: Transaction) {
    const [row] = await tx
      .select({
        job: ingestionJobs,
        fileName: sql<string>`coalesce(${sourceRevisions.originalFilename}, ${sourceFiles.name})`,
      })
      .from(ingestionJobs)
      .innerJoin(
        sourceRevisions,
        and(
          eq(sourceRevisions.brandId, ingestionJobs.brandId),
          eq(sourceRevisions.fileId, ingestionJobs.fileId),
          eq(sourceRevisions.revision, ingestionJobs.revision),
        ),
      )
      .innerJoin(
        sourceFiles,
        and(
          eq(sourceFiles.brandId, ingestionJobs.brandId),
          eq(sourceFiles.id, ingestionJobs.fileId),
        ),
      )
      .where(
        and(
          activeOperation(brandId, operationId),
          eq(sourceRevisions.id, pin.record_id),
          eq(sourceRevisions.revision, pin.revision),
        ),
      );
    return row && { ...row.job, fileName: row.fileName };
  }

  async saveParse(
    job: IngestionJob,
    { passages, ...parseMetadata }: IngestionParseDocumentOutput,
    provenance: Provenance,
    outcome: ProcessingOutcome & Pick<IngestionJob, 'warning'>,
    tx: Transaction,
  ) {
    const { brandId, fileId, revision } = job;
    // Batch inserts to stay below Postgres' limit on query parameters.
    for (let offset = 0; offset < passages.length; offset += 1000) {
      await tx.insert(sourcePassages).values(
        passages.slice(offset, offset + 1000).map(({ ordinal, text, locator, language }) => ({
          brandId,
          fileId,
          revision,
          runNumber: job.runNumber,
          ordinal,
          text,
          locator,
          language,
        })),
      );
    }
    await tx
      .update(ingestionJobs)
      .set({ ...outcome, parseMetadata, provenance, updatedAt: sql`now()` })
      .where(activeOperation(brandId, job.operationId));
    if (outcome.state !== 'analysing') await this.notePendingBatch(brandId, tx);
  }

  unscreenedPassages(job: IngestionJob, tx: Transaction) {
    return tx
      .select()
      .from(sourcePassages)
      .where(and(passageRevision(job), isNull(sourcePassages.instructionLike)))
      .orderBy(asc(sourcePassages.ordinal))
      .limit(SCREEN_BATCH_SIZE);
  }

  async setScreening(
    job: IngestionJob,
    ordinals: number[],
    instructionLike: boolean,
    tx: Transaction,
  ) {
    if (ordinals.length === 0) return;
    await tx
      .update(sourcePassages)
      .set({ instructionLike })
      .where(and(passageRevision(job), inArray(sourcePassages.ordinal, ordinals)));
  }

  classifyPassages(job: IngestionJob, limit: number, maxCharacters: number, tx: Transaction) {
    return tx
      .select({
        ordinal: sourcePassages.ordinal,
        text: sql<string>`left(${sourcePassages.text}, ${maxCharacters})`,
      })
      .from(sourcePassages)
      .where(and(passageRevision(job), eq(sourcePassages.instructionLike, false)))
      .orderBy(asc(sourcePassages.ordinal))
      .limit(limit);
  }

  async classifyHeadings(job: IngestionJob, maxCharacters: number, tx: Transaction) {
    // Heading metadata can repeat text from a flagged passage. Only include headings
    // that also appear in the text of a passage that passed screening.
    const heading = sql<string>`${sourcePassages.locator}->'heading_path'->>-1`;
    const rows = await tx
      .select({ text: sql<string>`left(${heading}, ${maxCharacters})` })
      .from(sourcePassages)
      .where(
        and(
          passageRevision(job),
          eq(sourcePassages.instructionLike, false),
          sql`length(btrim(${heading})) > 0 and strpos(${sourcePassages.text}, ${heading}) > 0`,
        ),
      )
      .groupBy(heading)
      .orderBy(sql`min(${sourcePassages.ordinal})`, heading)
      .limit(100);
    return rows.map(({ text }) => text);
  }

  nextExtractionBatch(job: IngestionJob, after: number, tx: Transaction) {
    return tx
      .select()
      .from(sourcePassages)
      .where(
        and(
          passageRevision(job),
          eq(sourcePassages.instructionLike, false),
          gt(sourcePassages.ordinal, after),
        ),
      )
      .orderBy(asc(sourcePassages.ordinal))
      .limit(EXTRACT_BATCH_SIZE);
  }

  extractionPassages(job: IngestionJob, ordinals: number[], tx: Transaction) {
    return tx
      .select()
      .from(sourcePassages)
      .where(and(passageRevision(job), inArray(sourcePassages.ordinal, ordinals)));
  }

  saveClassification(
    job: IngestionJob,
    classification: IngestionClassifySourceOutput,
    tx: Transaction,
  ) {
    return tx.insert(sourceClassifications).values({ ...revisionOf(job), classification });
  }

  savePhotoDescription(job: IngestionJob, output: IngestionDescribePhotoOutput, tx: Transaction) {
    return tx
      .insert(photoDescriptions)
      .values({ ...revisionOf(job), operationId: job.operationId, output });
  }

  async getPhotoDescription(brandId: string, fileId: string, revision: number) {
    const [row] = await this.db
      .select({ output: photoDescriptions.output })
      .from(photoDescriptions)
      .where(
        and(
          eq(photoDescriptions.brandId, brandId),
          eq(photoDescriptions.fileId, fileId),
          eq(photoDescriptions.revision, revision),
        ),
      );
    return row?.output ?? null;
  }

  async saveEvidence(job: IngestionJob, items: NewEvidence[], tx: Transaction) {
    for (let offset = 0; offset < items.length; offset += 1000) {
      await tx.insert(evidenceItems).values(
        items.slice(offset, offset + 1000).map((item) => ({
          ...item,
          ...revisionOf(job),
          runNumber: job.runNumber,
          operationId: job.operationId,
        })),
      );
    }
  }

  saveStepResult(job: IngestionJob, provenance: Provenance, tx: Transaction) {
    return tx.insert(ingestionStepResults).values({
      operationId: job.operationId,
      brandId: job.brandId,
      provenance,
    });
  }

  advance(job: IngestionJob, operationId: string, step: ProcessingStep, tx: Transaction) {
    return tx
      .update(ingestionJobs)
      .set({ operationId, step, state: 'analysing', updatedAt: sql`now()` })
      .where(activeOperation(job.brandId, job.operationId));
  }

  listProcessing(brandId: string) {
    return this.db
      .select({
        fileId: sourceFiles.id,
        fileName: sourceFiles.name,
        revision: sourceFiles.currentRevision,
        state: ingestionJobs.state,
        step: ingestionJobs.step,
        errorReason: ingestionJobs.errorReason,
        warning: ingestionJobs.warning,
        parseMetadata: ingestionJobs.parseMetadata,
      })
      .from(sourceFiles)
      .leftJoin(
        ingestionJobs,
        and(
          eq(ingestionJobs.brandId, sourceFiles.brandId),
          eq(ingestionJobs.fileId, sourceFiles.id),
          eq(ingestionJobs.revision, sourceFiles.currentRevision),
          eq(ingestionJobs.cancelled, false),
        ),
      )
      .where(
        and(
          eq(sourceFiles.brandId, brandId),
          eq(sourceFiles.archived, false),
          isNotNull(sourceFiles.currentRevision),
          ne(sourceFiles.kind, 'font'),
        ),
      )
      .orderBy(desc(sourceFiles.createdAt), asc(sourceFiles.id));
  }

  async batchIsQuiet(brandId: string, cutoff: Date, tx: Transaction) {
    const [active] = await tx
      .select({ id: ingestionJobs.id })
      .from(ingestionJobs)
      .innerJoin(
        sourceFiles,
        and(
          eq(sourceFiles.brandId, ingestionJobs.brandId),
          eq(sourceFiles.id, ingestionJobs.fileId),
          eq(sourceFiles.currentRevision, ingestionJobs.revision),
        ),
      )
      .where(
        and(
          eq(ingestionJobs.brandId, brandId),
          eq(sourceFiles.archived, false),
          eq(ingestionJobs.cancelled, false),
          or(
            inArray(ingestionJobs.state, ['stored', 'analysing']),
            gt(ingestionJobs.updatedAt, cutoff),
          ),
        ),
      )
      .limit(1);
    return !active;
  }

  async nextEvidenceReview(brandId: string, tx: Transaction) {
    const proposed = tx
      .select({ id: evidenceItems.id })
      .from(evidenceItems)
      .innerJoin(sourcePassages, evidencePassage())
      .where(
        and(
          eq(evidenceItems.brandId, ingestionJobs.brandId),
          eq(evidenceItems.fileId, ingestionJobs.fileId),
          eq(evidenceItems.revision, ingestionJobs.revision),
          eq(evidenceItems.status, 'proposed'),
          eq(sourcePassages.retired, false),
          eq(sourcePassages.instructionLike, false),
        ),
      );
    const excluded = tx
      .select({ fileId: sourceUsageDecisions.fileId })
      .from(sourceUsageDecisions)
      .where(
        and(
          eq(sourceUsageDecisions.brandId, ingestionJobs.brandId),
          eq(sourceUsageDecisions.fileId, ingestionJobs.fileId),
          eq(sourceUsageDecisions.sourceRevision, ingestionJobs.revision),
          eq(sourceUsageDecisions.decision, 'do_not_use'),
        ),
      );
    const [row] = await tx
      .select({ fileId: sourceFiles.id, revision: ingestionJobs.revision })
      .from(sourceFiles)
      .innerJoin(
        ingestionJobs,
        and(
          eq(ingestionJobs.brandId, sourceFiles.brandId),
          eq(ingestionJobs.fileId, sourceFiles.id),
          eq(ingestionJobs.revision, sourceFiles.currentRevision),
        ),
      )
      .where(
        and(
          eq(sourceFiles.brandId, brandId),
          eq(sourceFiles.archived, false),
          eq(ingestionJobs.cancelled, false),
          eq(ingestionJobs.state, 'ready_for_review'),
          exists(proposed),
          notExists(excluded),
        ),
      )
      .orderBy(desc(sourceFiles.createdAt), asc(sourceFiles.id))
      .limit(1);
    return row;
  }

  listPassages(brandId: string, fileId: string, revision: number) {
    return this.db
      .select({
        id: sourcePassages.id,
        ordinal: sourcePassages.ordinal,
        text: sourcePassages.text,
        locator: sourcePassages.locator,
        language: sourcePassages.language,
        metadata: ingestionJobs.parseMetadata,
      })
      .from(sourcePassages)
      .innerJoin(
        ingestionJobs,
        and(
          eq(ingestionJobs.brandId, sourcePassages.brandId),
          eq(ingestionJobs.fileId, sourcePassages.fileId),
          eq(ingestionJobs.revision, sourcePassages.revision),
        ),
      )
      .where(
        and(
          jobRevision(brandId, fileId, revision),
          eq(ingestionJobs.cancelled, false),
          eq(sourcePassages.retired, false),
        ),
      )
      .orderBy(asc(sourcePassages.ordinal));
  }

  private evidenceRows(brandId: string, db: DbExecutor, ...filters: (SQL | undefined)[]) {
    return db
      .select({
        item: evidenceItems,
        passageId: sourcePassages.id,
        location: sourcePassages.locator,
        sourceRevisionId: sourceRevisions.id,
        active: sql<boolean>`${activeEvidence}`,
        archived: sourceFiles.archived,
      })
      .from(evidenceItems)
      .innerJoin(sourcePassages, evidencePassage())
      .innerJoin(
        ingestionJobs,
        and(
          eq(ingestionJobs.brandId, evidenceItems.brandId),
          eq(ingestionJobs.fileId, evidenceItems.fileId),
          eq(ingestionJobs.revision, evidenceItems.revision),
        ),
      )
      .innerJoin(
        sourceRevisions,
        and(
          eq(sourceRevisions.brandId, evidenceItems.brandId),
          eq(sourceRevisions.fileId, evidenceItems.fileId),
          eq(sourceRevisions.revision, evidenceItems.revision),
        ),
      )
      .innerJoin(
        sourceFiles,
        and(
          eq(sourceFiles.brandId, evidenceItems.brandId),
          eq(sourceFiles.id, evidenceItems.fileId),
        ),
      )
      .where(
        and(
          eq(evidenceItems.brandId, brandId),
          eq(sourcePassages.instructionLike, false),
          ne(evidenceItems.type, 'instruction_like'),
          ...filters,
        ),
      )
      .$dynamic();
  }

  listEvidence(brandId: string, fileId: string, revision: number) {
    return this.evidenceRows(
      brandId,
      this.db,
      eq(evidenceItems.fileId, fileId),
      eq(evidenceItems.revision, revision),
      or(
        activeEvidence,
        and(eq(sourcePassages.retired, true), ne(evidenceItems.status, 'proposed')),
      ),
    ).orderBy(asc(evidenceItems.passageOrdinal), asc(evidenceItems.id));
  }

  listBrandEvidence(brandId: string, filters: EvidenceFilters) {
    return this.evidenceRows(
      brandId,
      this.db,
      activeEvidence,
      or(ne(evidenceItems.status, 'proposed'), eq(sourceFiles.archived, false)),
      filters.file ? eq(evidenceItems.fileId, filters.file) : undefined,
      filters.after ? gt(evidenceItems.id, filters.after) : undefined,
      filters.status
        ? eq(evidenceItems.status, filters.status)
        : ne(evidenceItems.status, 'rejected'),
    )
      .orderBy(asc(evidenceItems.id))
      .limit(filters.limit + 1);
  }

  async evidenceExists(brandId: string, id: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select({ id: evidenceItems.id })
      .from(evidenceItems)
      .where(and(eq(evidenceItems.brandId, brandId), eq(evidenceItems.id, id)));
    return row !== undefined;
  }

  async reviewEvidence(brandId: string, id: string, tx: Transaction) {
    const [row] = await this.evidenceRows(brandId, tx, eq(evidenceItems.id, id));
    return row;
  }

  async saveReview(
    brandId: string,
    id: string,
    revision: number,
    status: EvidenceStatus,
    reviewedBy: string,
    confirmation: { conditionDecision?: ConditionDecision; condition: string | null } | null,
    tx: Transaction,
  ) {
    const [row] = await tx
      .update(evidenceItems)
      .set({
        status,
        reviewRevision: revision + 1,
        reviewedBy,
        reviewedAt: sql`statement_timestamp()`,
      })
      .where(
        and(
          eq(evidenceItems.brandId, brandId),
          eq(evidenceItems.id, id),
          eq(evidenceItems.reviewRevision, revision),
        ),
      )
      .returning();
    if (row?.reviewedAt) {
      await tx.insert(evidenceReviewLog).values({
        brandId,
        evidenceId: id,
        revision: row.reviewRevision,
        status,
        reviewedBy,
        reviewedAt: row.reviewedAt,
        conditionDecision: confirmation?.conditionDecision,
        confirmation: confirmation && { condition: confirmation.condition },
      });
    }
    return row;
  }
}
