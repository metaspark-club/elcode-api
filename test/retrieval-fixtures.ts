import { randomUUID } from 'node:crypto';
import { fixtures } from '@elcode-org/contracts';
import type { IngestionDescribePhotoOutput } from '@elcode-org/contracts';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../src/db/db.js';
import { aiOperations, inputSnapshots } from '../src/db/schema/ai-integration.js';
import { itemEmbeddings } from '../src/db/schema/embeddings.js';
import {
  evidenceItems,
  ingestionJobs,
  photoDescriptions,
  sourcePassages,
} from '../src/db/schema/ingestion.js';
import { sourceUsageDecisions } from '../src/db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../src/db/schema/sources.js';
import { strategyPackageVersions } from '../src/db/schema/strategy.js';
import { EMBEDDING_DIMENSIONS } from '../src/retrieval/embedding.rules.js';
import type { EmbeddingItemType } from '../src/retrieval/embedding.rules.js';
import type { PackageContent } from '../src/strategy/strategy-package.rules.js';

const photoOutput = fixtures['ingestion-describe-photo-output']?.valid[
  'happy-path'
] as IngestionDescribePhotoOutput;

/** A vector at `similarity` (cosine) to `axis`. */
export function vectorNear(similarity: number, axis = 0) {
  const vector = Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[axis] = similarity;
  vector[EMBEDDING_DIMENSIONS - 1] = Math.sqrt(1 - similarity ** 2);
  return vector;
}

export interface FileOptions {
  decision?: 'use_in_posts' | 'reference_only' | 'do_not_use' | null;
  archived?: boolean;
  peoplePresent?: boolean | null;
  consent?: 'yes' | 'no' | null;
  jobState?: 'ready_for_review' | 'analysing' | 'failed';
  cancelled?: boolean;
}

export function retrievalFixtures(db: Db) {
  async function operation(brandId: string) {
    const [snapshot] = await db
      .insert(inputSnapshots)
      .values({ brandId, input: {}, dependsOn: [], inputHash: 'a'.repeat(64) })
      .returning();
    if (!snapshot) throw new Error('Missing snapshot');
    const [row] = await db
      .insert(aiOperations)
      .values({
        brandId,
        type: 'ingestion.parse_document',
        state: 'succeeded',
        requestId: randomUUID(),
        snapshotId: snapshot.id,
        inputHash: 'a'.repeat(64),
        deadlineAt: new Date(Date.now() + 60_000),
      })
      .returning();
    if (!row) throw new Error('Missing operation');
    return row.id;
  }

  async function addRevision(
    brandId: string,
    fileId: string,
    kind: 'photo' | 'document',
    revision: number,
    options: FileOptions = {},
  ) {
    const [row] = await db
      .insert(sourceRevisions)
      .values({
        brandId,
        fileId,
        revision,
        originalFilename: 'file',
        mimeType: kind === 'photo' ? 'image/png' : 'application/pdf',
        sizeBytes: 10,
        sha256: 'a'.repeat(64),
        uploadKey: randomUUID(),
        s3Key: randomUUID(),
        processingState: 'stored',
      })
      .returning();
    if (!row) throw new Error('Missing revision');
    await db
      .update(sourceFiles)
      .set({ currentRevision: revision })
      .where(eq(sourceFiles.id, fileId));
    const decision = options.decision === undefined ? 'use_in_posts' : options.decision;
    if (decision)
      await db.insert(sourceUsageDecisions).values({
        brandId,
        fileId,
        sourceRevision: revision,
        revision: 1,
        decision,
        rightsConfirmed: true,
        peoplePresent: options.peoplePresent === undefined ? false : options.peoplePresent,
        peopleConsent: options.consent ?? null,
      });
    const operationId = await operation(brandId);
    await db.insert(ingestionJobs).values({
      brandId,
      fileId,
      revision,
      operationId,
      state: options.jobState ?? 'ready_for_review',
      cancelled: options.cancelled ?? false,
      step: kind === 'photo' ? 'describe_photo' : 'extract_evidence',
    });
    return { brandId, fileId, revision, revisionId: row.id, operationId };
  }

  async function addFile(brandId: string, kind: 'photo' | 'document', options: FileOptions = {}) {
    const [file] = await db
      .insert(sourceFiles)
      .values({ brandId, name: 'file', kind, archived: options.archived ?? false })
      .returning();
    if (!file) throw new Error('Missing file');
    return addRevision(brandId, file.id, kind, 1, options);
  }
  type File = Awaited<ReturnType<typeof addFile>>;

  return {
    addRevision,
    addFile,

    async describe(file: File, description: string) {
      await db.insert(photoDescriptions).values({
        brandId: file.brandId,
        fileId: file.fileId,
        revision: file.revision,
        operationId: file.operationId,
        output: {
          ...photoOutput,
          description,
          subjects: [],
          mood: [],
          tags: [],
          people: { ...photoOutput.people, count: 0 },
        },
      });
      return file.revisionId;
    },

    async addPassage(
      file: File,
      text: string,
      change: Partial<typeof sourcePassages.$inferInsert> = {},
    ) {
      const [row] = await db
        .insert(sourcePassages)
        .values({
          brandId: file.brandId,
          fileId: file.fileId,
          revision: file.revision,
          ordinal: 1,
          text,
          locator: { page: 2, heading_path: ['A heading'] },
          language: 'en',
          instructionLike: false,
          ...change,
        })
        .returning();
      if (!row) throw new Error('Missing passage');
      return row;
    },

    async addEvidence(
      file: File,
      change: Partial<typeof evidenceItems.$inferInsert> = {},
      ordinal = 1,
    ) {
      const [row] = await db
        .insert(evidenceItems)
        .values({
          brandId: file.brandId,
          fileId: file.fileId,
          revision: file.revision,
          operationId: file.operationId,
          passageOrdinal: ordinal,
          status: 'confirmed',
          statement: 'A claim',
          quote: 'A claim',
          type: 'policy',
          supportLevel: 'documented',
          entities: [],
          fieldHints: [],
          sensitivity: 'public',
          confidence: 0.9,
          ...change,
        })
        .returning();
      if (!row) throw new Error('Missing evidence');
      return row;
    },

    async embed(
      brandId: string,
      itemType: EmbeddingItemType,
      itemId: string,
      embedding: number[],
      itemRevision = 1,
      model = 'bge-m3',
    ) {
      const row = {
        itemRevision,
        embedding,
        model,
        inputHash: randomUUID(),
        pipelineVersion: 'test',
      };
      await db
        .insert(itemEmbeddings)
        .values({ brandId, itemType, itemId, ...row })
        .onConflictDoUpdate({
          target: [itemEmbeddings.brandId, itemEmbeddings.itemType, itemEmbeddings.itemId],
          set: row,
        });
    },

    async embeddingOf(brandId: string, itemType: EmbeddingItemType, itemId: string) {
      const [row] = await db
        .select()
        .from(itemEmbeddings)
        .where(
          and(
            eq(itemEmbeddings.brandId, brandId),
            eq(itemEmbeddings.itemType, itemType),
            eq(itemEmbeddings.itemId, itemId),
          ),
        );
      return row;
    },

    /** A published version with two pillars, an audience and an objective. */
    async publish(brandId: string) {
      const question = (questionId: string, key: string, rows: object[]) => ({
        question_id: questionId,
        revision: 1,
        state: 'answered' as const,
        value: { [key]: rows },
      });
      const content = {
        schema_version: 3,
        gaps: [],
        facts: [],
        assets: [],
        sections: [
          {
            section_id: 's3',
            review: null,
            questions: [
              question('3.1', 's3.segments', [{ id: 'a1', name: 'Parents', type: 'primary' }]),
              question('4.1', 's4.objectives', [{ id: 'o1', statement: 'Grow bookings' }]),
              question('7.1', 's7.pillars', [
                { id: 'p1', name: 'Kettlebell coaching', purpose: 'Kettlebell technique' },
                { id: 'p2', name: 'Swimming lessons', purpose: 'Swimming confidence' },
              ]),
            ],
          },
        ],
      } as unknown as PackageContent;
      await db.insert(strategyPackageVersions).values({ brandId, number: 1, content });
    },
  };
}
