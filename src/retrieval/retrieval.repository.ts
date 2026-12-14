import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db } from '../db/db.js';
import { itemEmbeddings } from '../db/schema/embeddings.js';
import { currentFacts } from '../db/schema/facts.js';
import { evidenceItems, ingestionJobs, sourcePassages } from '../db/schema/ingestion.js';
import { sourceRevisions } from '../db/schema/sources.js';
import { evidencePassage } from '../ingestion/ingestion.repository.js';
import type { EmbeddingItemType } from './embedding.rules.js';

/** What items are matched against: a post's brief revision and its wording. */
export interface BriefToMatch {
  postId: string;
  briefRevision: number;
  text: string;
}

/** An eligible item, with the words it is matched by. */
export interface RankableItem {
  id: string;
  revision: number;
  words: string;
}

/** An eligible passage with its place in its file. */
export interface RankedPassage {
  id: string;
  ordinal: number;
  text: string;
  page: number | null;
  fileId: string;
  revisionId: string;
  revision: number;
}

/** Reciprocal rank fusion's usual constant: how quickly lower ranks stop mattering. */
const FUSION = 60;

/**
 * Ranks items the caller has already found eligible. Vectors and words only order them; nothing
 * here can make an item appear that `eligible` doesn't hold.
 */
@Injectable()
export class RetrievalRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * CTEs ending in `ranked (id, score)`: each eligible item's rank by vector similarity and by
   * word match, fused. An item neither close by vector nor sharing a word isn't in it. Only a
   * vector of the item's current revision, from the same model as the brief's, counts.
   */
  private ranking(
    brandId: string,
    type: Exclude<EmbeddingItemType, 'query'>,
    brief: BriefToMatch,
    eligible: SQL,
  ) {
    return sql`
      eligible (id, revision, words) as materialized (${eligible}),
      brief as (
        select saved.embedding, saved.model,
          replace(plainto_tsquery('english', ${brief.text})::text, ' & ', ' | ')::tsquery as words
        from (select 1) as one
        left join ${itemEmbeddings} as saved on saved.brand_id = ${brandId}
          and saved.item_type = 'query' and saved.item_id = ${brief.postId}
          and saved.item_revision = ${brief.briefRevision}
      ),
      measured as (
        select eligible.id, saved.embedding <=> brief.embedding as distance,
          nullif(ts_rank_cd(to_tsvector('english', eligible.words), brief.words), 0) as matched
        from eligible cross join brief
        left join ${itemEmbeddings} as saved on saved.brand_id = ${brandId}
          and saved.item_type = ${type} and saved.item_id = eligible.id
          and saved.item_revision = eligible.revision and saved.model = brief.model
      ),
      ranked as (
        select id,
          case when distance is null then 0
            else 1.0 / (${FUSION}::int + rank() over (order by distance nulls last)) end
          + case when matched is null then 0
            else 1.0 / (${FUSION}::int + rank() over (order by matched desc nulls last)) end as score
        from measured
        where distance is not null or matched is not null
      )`;
  }

  /** The IDs of those items that match the brief, best first. */
  async rank(
    brandId: string,
    type: 'fact' | 'photo_description',
    brief: BriefToMatch,
    items: readonly RankableItem[],
  ): Promise<string[]> {
    if (items.length === 0) return [];
    const eligible = sql`select (item->>'id')::uuid, (item->>'revision')::int, item->>'words'
      from jsonb_array_elements(${JSON.stringify(items)}::jsonb) as item`;
    const { rows } = await this.db.execute<{ id: string }>(
      sql`with ${this.ranking(brandId, type, brief, eligible)}
        select id from ranked order by score desc, id`,
    );
    return rows.map((row) => row.id);
  }

  /**
   * Passages that match the brief, best first. A passage may be used only when (D-48):
   * its file revision is in `revisionIds`, its processing finished, it passed screening, it is in
   * English, every claim extracted from it was reviewed and none rejected, and every fact taken
   * from it is in `factIds`. A fact's evidence item names its passage exactly; a label alone, which
   * restarts when a file is processed again, counts only for a fact without one. A passage is also
   * withheld when a fact taken from it was reworded, since the passage keeps the old wording. The caller drops passages with a price, which needs the text rule.
   */
  async passages(
    brandId: string,
    brief: BriefToMatch,
    allowed: { revisionIds: readonly string[]; factIds: readonly string[] },
    page: { limit: number; offset: number },
  ): Promise<RankedPassage[]> {
    if (allowed.revisionIds.length === 0) return [];
    const passageEvidence = this.db
      .select({ id: evidenceItems.id })
      .from(evidenceItems)
      .where(and(eq(evidenceItems.brandId, sourcePassages.brandId), evidencePassage()));
    const eligible = this.db
      .select({ id: sourcePassages.id, revision: sql`1`, words: sourcePassages.text })
      .from(sourcePassages)
      .innerJoin(
        sourceRevisions,
        and(
          eq(sourceRevisions.brandId, sourcePassages.brandId),
          eq(sourceRevisions.fileId, sourcePassages.fileId),
          eq(sourceRevisions.revision, sourcePassages.revision),
        ),
      )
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
          eq(sourcePassages.brandId, brandId),
          sql`${sourceRevisions.id} = any(${sql.param(allowed.revisionIds)}::uuid[])`,
          eq(ingestionJobs.state, 'ready_for_review'),
          eq(ingestionJobs.cancelled, false),
          eq(sourcePassages.retired, false),
          eq(sourcePassages.instructionLike, false),
          sql`${sourcePassages.language} ~* '^en(-|$)'`,
          sql`not exists (
            select 1 from ${evidenceItems}
            where ${evidencePassage()}
              and (${evidenceItems.status} <> 'confirmed' or ${evidenceItems.type} = 'instruction_like')
          )`,
          // A claim the reviewer corrected: the passage still holds the old wording.
          sql`not exists (
            select 1 from ${currentFacts} as fact
            join ${evidenceItems} on ${evidenceItems.brandId} = fact.brand_id
              and ${evidenceItems.id} = fact.evidence_id
            where fact.brand_id = ${brandId} and ${evidencePassage()}
              and fact.statement <> ${evidenceItems.statement}
          )`,
          sql`not exists (
            select 1 from ${currentFacts} as fact
            where fact.brand_id = ${brandId}
              and fact.id <> all(${sql.param(allowed.factIds)}::uuid[])
              and (fact.evidence_id in ${passageEvidence}
                or (fact.evidence_id is null
                  and lower(fact.source_locator->>'source_revision_id') = ${sourceRevisions.id}::text
                  and fact.source_locator->>'passage_label' = 'P' || ${sourcePassages.ordinal}))
          )`,
        ),
      );
    const { rows } = await this.db.execute<{
      id: string;
      ordinal: number;
      text: string;
      page: number | null;
      file_id: string;
      revision_id: string;
      revision: number;
    }>(sql`with ${this.ranking(brandId, 'passage', brief, sql`${eligible}`)}
      select passage.id, passage.ordinal, passage.text, (passage.locator->>'page')::int as page,
        passage.file_id, source.id as revision_id, source.revision
      from ranked
      join ${sourcePassages} as passage on passage.brand_id = ${brandId} and passage.id = ranked.id
      join ${sourceRevisions} as source on source.brand_id = passage.brand_id
        and source.file_id = passage.file_id and source.revision = passage.revision
      order by ranked.score desc, passage.id
      limit ${page.limit} offset ${page.offset}`);
    return rows.map(({ file_id: fileId, revision_id: revisionId, ...row }) => ({
      ...row,
      fileId,
      revisionId,
    }));
  }
}
