import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { aiOperations } from '../db/schema/ai-integration.js';
import { itemEmbeddings } from '../db/schema/embeddings.js';
import { currentFacts } from '../db/schema/facts.js';
import { ingestionJobs, photoDescriptions, sourcePassages } from '../db/schema/ingestion.js';
import { postBriefRevisions, posts } from '../db/schema/posts.js';
import { sourceUsageDecisions } from '../db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../db/schema/sources.js';
import { strategyPackageVersions } from '../db/schema/strategy.js';
import {
  fileForRevision,
  sourceAllowsPostFacts,
  usageForRevision,
} from '../sources/sources.repository.js';
import { readPackageContent } from '../strategy/strategy-package.rules.js';
import { briefQuery } from './brief-query.js';
import { EMBEDDING_BATCH_SIZE, embeddingInput, embedTexts } from './embedding.rules.js';
import type { EmbeddingItemType, EmbeddingKey } from './embedding.rules.js';

export interface NewEmbedding extends EmbeddingKey {
  inputHash: string;
  embedding: number[] | null;
  model: string | null;
  pipelineVersion: string | null;
}
export interface PendingItem extends EmbeddingKey {
  /** What to send, or undefined when the item has no text to embed. */
  input: ReturnType<typeof embeddingInput>;
}

/** Enough recent operations to count the failures that decide the longest wait. */
const RECENT_OPERATIONS = 10;

/**
 * The items worth a vector, at their current revisions, as `brand_id, item_type, item_id,
 * item_revision`. A coarse choice of what is sent to the embedding service: whether an item may be
 * used is decided at every search (`KnowledgeEligibility`).
 */
function embeddableItems(db: DbExecutor): SQL {
  const currentPostFile = () =>
    db
      .select({ id: sourceRevisions.id })
      .from(sourceRevisions)
      .innerJoin(sourceFiles, fileForRevision())
      .innerJoin(sourceUsageDecisions, usageForRevision());
  return sql`
    select fact.brand_id, 'fact' as item_type, fact.id as item_id, fact.revision as item_revision
    from ${currentFacts} as fact
    where fact.status = 'confirmed' and fact.public_use <> 'internal' and not fact.needs_recheck
      and (fact.source_locator is null or exists ${currentPostFile().where(
        and(
          sql`${sourceRevisions.brandId} = fact.brand_id`,
          sql`${sourceRevisions.id}::text = lower(fact.source_locator->>'source_revision_id')`,
          sourceAllowsPostFacts(),
        ),
      )})
    union all
    select passage.brand_id, 'passage', passage.id, 1
    from ${sourcePassages} as passage
    join ${ingestionJobs} as job on job.brand_id = passage.brand_id
      and job.file_id = passage.file_id and job.revision = passage.revision
    where passage.instruction_like = false and not passage.retired
      and job.state = 'ready_for_review' and not job.cancelled
      and exists ${currentPostFile().where(
        and(
          sql`${sourceRevisions.brandId} = passage.brand_id`,
          sql`${sourceRevisions.fileId} = passage.file_id`,
          sql`${sourceRevisions.revision} = passage.revision`,
          sourceAllowsPostFacts(),
        ),
      )}
    union all
    select ${sourceRevisions.brandId}, 'photo_description', ${sourceRevisions.id},
      ${sourceRevisions.revision}
    from ${sourceRevisions}
    join ${sourceFiles} on ${fileForRevision()}
    join ${sourceUsageDecisions} on ${usageForRevision()}
    join ${photoDescriptions} on ${photoDescriptions.brandId} = ${sourceRevisions.brandId}
      and ${photoDescriptions.fileId} = ${sourceRevisions.fileId}
      and ${photoDescriptions.revision} = ${sourceRevisions.revision}
    where ${sourceAllowsPostFacts()}
    union all
    select post.brand_id, 'query', post.id, post.current_brief_revision
    from ${posts} as post
    join ${postBriefRevisions} as brief on brief.brand_id = post.brand_id
      and brief.post_id = post.id and brief.revision = post.current_brief_revision
    where coalesce(brief.objective_id, brief.segment_id, brief.pillar_id, brief.campaign_id,
      brief.cta_id) is not null`;
}

@Injectable()
export class EmbeddingsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  private pending(db: DbExecutor) {
    return sql`(${embeddableItems(db)}) as item
      where not exists (
        select 1 from ${itemEmbeddings} as saved
        where saved.brand_id = item.brand_id and saved.item_type = item.item_type
          and saved.item_id = item.item_id and saved.item_revision = item.item_revision
      )`;
  }

  /** Brands with items whose current revision has no saved embedding. */
  async brandsWithPending() {
    const { rows } = await this.db.execute<{ brand_id: string }>(
      sql`select distinct item.brand_id from ${this.pending(this.db)}`,
    );
    return rows.map((row) => row.brand_id);
  }

  /** One sweep at a time per brand; false when another one holds it. */
  async tryLockBrand(brandId: string, tx: Transaction) {
    const { rows } = await tx.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${`item_embeddings:${brandId}`}, 0)) as locked`,
    );
    return rows[0]?.locked === true;
  }

  /** The brand's latest embedding operations, newest first. */
  recentOperations(brandId: string, tx: Transaction) {
    return tx
      .select({ state: aiOperations.state, finishedAt: aiOperations.finishedAt })
      .from(aiOperations)
      .where(and(eq(aiOperations.brandId, brandId), eq(aiOperations.type, embedTexts)))
      .orderBy(desc(aiOperations.createdAt), desc(aiOperations.id))
      .limit(RECENT_OPERATIONS);
  }

  /** The brand's next items to embed, briefs first, with what to send for each. */
  async nextPending(brandId: string, tx: Transaction): Promise<PendingItem[]> {
    const { rows } = await tx.execute<{
      item_type: EmbeddingItemType;
      item_id: string;
      item_revision: number;
    }>(sql`select item.item_type, item.item_id, item.item_revision from ${this.pending(tx)}
      and item.brand_id = ${brandId}
      order by item.item_type = 'query' desc, item.item_type, item.item_id
      limit ${EMBEDDING_BATCH_SIZE}`);
    const ids = (type: EmbeddingItemType) =>
      rows.filter((row) => row.item_type === type).map((row) => row.item_id);
    const inputs = {
      fact: await this.factInputs(brandId, ids('fact'), tx),
      passage: await this.passageInputs(brandId, ids('passage'), tx),
      photo_description: await this.photoInputs(brandId, ids('photo_description'), tx),
      query: await this.queryInputs(brandId, ids('query'), tx),
    };
    return rows.map((row) => ({
      itemType: row.item_type,
      itemId: row.item_id,
      itemRevision: row.item_revision,
      input: inputs[row.item_type].get(row.item_id),
    }));
  }

  private async factInputs(brandId: string, ids: string[], tx: Transaction) {
    if (ids.length === 0) return new Map<string, PendingItem['input']>();
    const rows = await tx
      .select({
        id: currentFacts.id,
        statement: currentFacts.statement,
        condition: currentFacts.condition,
      })
      .from(currentFacts)
      .where(and(eq(currentFacts.brandId, brandId), inArray(currentFacts.id, ids)));
    return new Map(rows.map(({ id, ...content }) => [id, embeddingInput('fact', content)]));
  }

  private async passageInputs(brandId: string, ids: string[], tx: Transaction) {
    if (ids.length === 0) return new Map<string, PendingItem['input']>();
    const rows = await tx
      .select({
        id: sourcePassages.id,
        text: sourcePassages.text,
        locator: sourcePassages.locator,
      })
      .from(sourcePassages)
      .where(and(eq(sourcePassages.brandId, brandId), inArray(sourcePassages.id, ids)));
    return new Map(
      rows.map(({ id, text, locator }) => [
        id,
        embeddingInput('passage', { text, headings: locator.heading_path ?? [] }),
      ]),
    );
  }

  private async photoInputs(brandId: string, ids: string[], tx: Transaction) {
    if (ids.length === 0) return new Map<string, PendingItem['input']>();
    const rows = await tx
      .select({ id: sourceRevisions.id, output: photoDescriptions.output })
      .from(sourceRevisions)
      .innerJoin(
        photoDescriptions,
        and(
          eq(photoDescriptions.brandId, sourceRevisions.brandId),
          eq(photoDescriptions.fileId, sourceRevisions.fileId),
          eq(photoDescriptions.revision, sourceRevisions.revision),
        ),
      )
      .where(and(eq(sourceRevisions.brandId, brandId), inArray(sourceRevisions.id, ids)));
    return new Map(rows.map(({ id, output }) => [id, embeddingInput('photo_description', output)]));
  }

  private async queryInputs(brandId: string, ids: string[], tx: Transaction) {
    if (ids.length === 0) return new Map<string, PendingItem['input']>();
    const rows = await tx
      .select({ brief: postBriefRevisions, content: strategyPackageVersions.content })
      .from(posts)
      .innerJoin(
        postBriefRevisions,
        and(
          eq(postBriefRevisions.brandId, posts.brandId),
          eq(postBriefRevisions.postId, posts.id),
          eq(postBriefRevisions.revision, posts.currentBriefRevision),
        ),
      )
      .innerJoin(
        strategyPackageVersions,
        and(
          eq(strategyPackageVersions.brandId, postBriefRevisions.brandId),
          eq(strategyPackageVersions.id, postBriefRevisions.packageVersionId),
        ),
      )
      .where(and(eq(posts.brandId, brandId), inArray(posts.id, ids)));
    return new Map(
      rows.map(({ brief, content }) => [
        brief.postId,
        embeddingInput('query', {
          text: briefQuery(readPackageContent(content), {
            objective_id: brief.objectiveId,
            segment_id: brief.segmentId,
            pillar_id: brief.pillarId,
            campaign_id: brief.campaignId,
            cta_id: brief.ctaId,
          }),
        }),
      ]),
    );
  }

  /** Saved vectors of the brand by the hash of the text they were made from, newest first. */
  async byHash(brandId: string, hashes: string[], tx: Transaction) {
    if (hashes.length === 0) return new Map<string, Omit<NewEmbedding, keyof EmbeddingKey>>();
    const rows = await tx
      .selectDistinctOn([itemEmbeddings.inputHash], {
        inputHash: itemEmbeddings.inputHash,
        embedding: itemEmbeddings.embedding,
        model: itemEmbeddings.model,
        pipelineVersion: itemEmbeddings.pipelineVersion,
      })
      .from(itemEmbeddings)
      .where(
        and(
          eq(itemEmbeddings.brandId, brandId),
          inArray(itemEmbeddings.inputHash, hashes),
          isNotNull(itemEmbeddings.embedding),
        ),
      )
      .orderBy(itemEmbeddings.inputHash, desc(itemEmbeddings.updatedAt));
    return new Map(rows.map((row) => [row.inputHash, row]));
  }

  /** Those items that are still worth a vector at the given revision. */
  async stillCurrent<T extends EmbeddingKey>(
    brandId: string,
    items: readonly T[],
    tx: Transaction,
  ) {
    const ids = items.map((item) => item.itemId);
    const { rows } = await tx.execute<{ key: string }>(sql`
      select item.item_type || ':' || item.item_id || ':' || item.item_revision as key
      from (${embeddableItems(tx)}) as item
      where item.brand_id = ${brandId} and item.item_id = any(${sql.param(ids)}::uuid[])`);
    const current = new Set(rows.map((row) => row.key));
    return items.filter((item) =>
      current.has(`${item.itemType}:${item.itemId}:${String(item.itemRevision)}`),
    );
  }

  /** Saves each item's embedding, never over one of a later revision. */
  async save(brandId: string, rows: readonly NewEmbedding[], tx: Transaction) {
    if (rows.length === 0) return;
    await tx
      .insert(itemEmbeddings)
      .values(rows.map((row) => ({ brandId, ...row })))
      .onConflictDoUpdate({
        target: [itemEmbeddings.brandId, itemEmbeddings.itemType, itemEmbeddings.itemId],
        set: {
          itemRevision: sql`excluded.item_revision`,
          inputHash: sql`excluded.input_hash`,
          embedding: sql`excluded.embedding`,
          model: sql`excluded.model`,
          pipelineVersion: sql`excluded.pipeline_version`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`${itemEmbeddings.itemRevision} <= excluded.item_revision`,
      });
  }

  /** Drops the vectors of passages that reprocessing or replacing a file has deleted. */
  async removeDeletedPassages(brandId: string, tx: Transaction) {
    await tx.delete(itemEmbeddings).where(
      and(
        eq(itemEmbeddings.brandId, brandId),
        eq(itemEmbeddings.itemType, 'passage'),
        sql`not exists (select 1 from ${sourcePassages} as passage
          where passage.brand_id = ${brandId} and passage.id = ${itemEmbeddings.itemId})`,
      ),
    );
  }
}
