import { WorkspaceSettingsRepository } from '../db/workspace-settings.repository.js';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { aiOperations } from '../db/schema/ai-integration.js';
import { currentFacts, facts } from '../db/schema/facts.js';
import {
  evidenceItems,
  evidenceReviewLog,
  ingestionJobs,
  sourcePassages,
} from '../db/schema/ingestion.js';
import { sourceUsageDecisions as usage } from '../db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../db/schema/sources.js';
import type { EvidenceReviewStatus, SuggestionSource } from '../db/schema/strategy-ai.js';
import { evidencePassage } from '../ingestion/ingestion.repository.js';
import { usableText } from '../ingestion/ingestion.rules.js';
import { containsPrice } from '../knowledge/price-text.js';
import {
  currentSourceRevision,
  fileForRevision,
  sourceAllowsPostFacts,
  usageForRevision,
} from '../sources/sources.repository.js';
import { SUGGESTION_EVIDENCE_LIMIT } from './strategy-ai.rules.js';

interface Candidate {
  id: string;
  text: string;
  quote: string;
  condition: string | null;
  relevant: boolean;
  reviewStatus: EvidenceReviewStatus;
  updatedAt: Date;
  factRevision: number | null;
  revisionId: string;
  fileId: string;
  revision: number;
  fileName: string;
}

function isUsableCandidate({ text, quote, condition, fileName }: Candidate) {
  return [text, quote, fileName].every(usableText) && !containsPrice(text, quote, condition);
}

function byRank(a: Candidate, b: Candidate) {
  return (
    Number(b.reviewStatus === 'confirmed') - Number(a.reviewStatus === 'confirmed') ||
    Number(b.relevant) - Number(a.relevant) ||
    b.updatedAt.getTime() - a.updatedAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function selectEvidence(candidates: readonly Candidate[]) {
  return candidates.filter(isUsableCandidate).sort(byRank).slice(0, SUGGESTION_EVIDENCE_LIMIT);
}

function evidenceFieldKeys(key: string) {
  return key.startsWith('s3.segments[].') ? [key, 's3.segments', 's3.segments[]'] : [key];
}

const activeSource = and(
  currentSourceRevision(),
  or(isNull(usage.decision), ne(usage.decision, 'do_not_use')),
);
const sourceColumns = {
  revisionId: sourceRevisions.id,
  fileId: sourceFiles.id,
  revision: sourceRevisions.revision,
  fileName: sql<string>`coalesce(${sourceRevisions.originalFilename}, ${sourceFiles.name})`,
};
function activeDates(from: SQL, to: SQL, today: string) {
  return sql`(${from} is null or ${from} <= ${today}) and (${to} is null or ${to} >= ${today})`;
}

function eligibleFact(today: string) {
  return and(
    eq(currentFacts.status, 'confirmed'),
    eq(currentFacts.needsRecheck, false),
    ne(currentFacts.publicUse, 'internal'),
    activeDates(sql`${currentFacts.validFrom}`, sql`${currentFacts.validTo}`, today),
  );
}

export function sourceReference(row: Candidate): SuggestionSource {
  return {
    evidence_id: row.id,
    kind: row.factRevision === null ? 'evidence' : 'fact',
    review_status: row.reviewStatus,
    fact_revision: row.factRevision,
    source_revision_id: row.revisionId,
    file_id: row.fileId,
    revision: row.revision,
    file_name: row.fileName,
    quote: row.quote,
  };
}

export function evidenceIdentity(source: SuggestionSource) {
  return [source.kind, source.evidence_id, source.fact_revision, source.source_revision_id].join(
    ':',
  );
}

export function evidenceInput({ id, text, quote, fileName, condition }: Candidate) {
  return {
    id,
    text: condition ? `${text}\nCondition: ${condition}` : text,
    quote,
    source: fileName,
  };
}

@Injectable()
export class StrategyEvidenceRepository {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly settings: WorkspaceSettingsRepository,
  ) {}

  async selectForFields(brandId: string, fields: string[], tx: Transaction) {
    const keys = [...new Set(fields.flatMap(evidenceFieldKeys))];
    const hints = await tx
      .select({ key: sql<string>`hint.key` })
      .from(sql`unnest(${sql.param(keys)}::text[]) as hint(key)`).where(sql`exists (
        select 1 from ${currentFacts}
        where ${currentFacts.brandId} = ${brandId} and ${currentFacts.linkedFields} @> array[hint.key]
      ) or exists (
        select 1 from ${evidenceItems}
        where ${evidenceItems.brandId} = ${brandId}
          and ${evidenceItems.fieldHints} @> jsonb_build_array(jsonb_build_object('key', hint.key))
      )`);
    const hinted = new Set(hints.map(({ key }) => key));
    // One workspace date for every field, read once (D-32).
    const today = await this.settings.today(new Date(), tx);
    const ranked = new Map<string, Candidate[]>();
    const byField = new Map<string, Candidate[]>();
    for (const field of fields) {
      const matching = evidenceFieldKeys(field).filter((key) => hinted.has(key));
      const key = matching.join(',');
      let selected = ranked.get(key);
      if (!selected) {
        selected = await this.select(brandId, tx, matching, today);
        ranked.set(key, selected);
      }
      byField.set(field, selected);
    }
    return byField;
  }

  async select(brandId: string, tx: Transaction, keys: string[] = [], date?: string) {
    const today = date ?? (await this.settings.today(new Date(), tx));
    let selected: Candidate[] = [];
    // The database returns ranked pages. Filter raw text before truncating so a price
    // never takes the place of a usable item deeper in the result.
    for (const query of [
      () => this.confirmedFacts(brandId, keys, today, tx),
      () => this.extractedEvidence(brandId, keys, today, tx),
    ]) {
      for (let offset = 0; ; offset += SUGGESTION_EVIDENCE_LIMIT) {
        const page = await query().limit(SUGGESTION_EVIDENCE_LIMIT).offset(offset);
        selected = selectEvidence([...selected, ...page]);
        const last = page.at(-1);
        const weakest = selected.at(-1);
        if (
          page.length < SUGGESTION_EVIDENCE_LIMIT ||
          (last &&
            weakest &&
            selected.length === SUGGESTION_EVIDENCE_LIMIT &&
            byRank(weakest, last) <= 0)
        )
          break;
      }
    }
    return selected;
  }

  async lockSources(brandId: string, sources: readonly SuggestionSource[], tx: Transaction) {
    if (sources.length === 0) return;
    await tx
      .select({ id: sourceFiles.id })
      .from(sourceFiles)
      .where(
        and(
          eq(sourceFiles.brandId, brandId),
          inArray(sourceFiles.id, [...new Set(sources.map((s) => s.file_id))]),
        ),
      )
      .orderBy(sourceFiles.id)
      .for('share');
  }

  async current(
    brandId: string,
    sources: readonly SuggestionSource[],
    db: DbExecutor = this.db,
    lockRows = false,
  ) {
    const extracted = [
      ...new Set(sources.filter((row) => row.kind === 'evidence').map((row) => row.evidence_id)),
    ];
    const factIds = [
      ...new Set(sources.filter((row) => row.kind === 'fact').map((row) => row.evidence_id)),
    ];
    const today = await this.settings.today(new Date(), db);
    const evidenceQuery = extracted.length
      ? this.extractedEvidence(brandId, [], today, db, inArray(evidenceItems.id, extracted))
      : undefined;
    const factQuery = factIds.length
      ? this.confirmedFacts(brandId, [], today, db, inArray(currentFacts.id, factIds))
      : undefined;
    if (lockRows && extracted.length) {
      await db
        .select({ id: facts.id })
        .from(facts)
        .where(and(eq(facts.brandId, brandId), inArray(facts.evidenceId, extracted)))
        .orderBy(facts.id)
        .for('share');
    }
    const evidence = evidenceQuery
      ? await (lockRows ? evidenceQuery.for('share', { of: evidenceItems }) : evidenceQuery)
      : [];
    const records = factQuery
      ? await (lockRows ? factQuery.for('share', { of: facts }) : factQuery)
      : [];
    return new Map(
      [...evidence, ...records]
        .filter(isUsableCandidate)
        .map((row) => [evidenceIdentity(sourceReference(row)), row.reviewStatus]),
    );
  }

  private extractedEvidence(
    brandId: string,
    keys: string[],
    today: string,
    db: DbExecutor,
    ids?: SQL,
  ) {
    const relevant = keys.length
      ? sql<boolean>`exists (select 1 from jsonb_array_elements(${evidenceItems.fieldHints}) as hint where hint->>'key' = any(${sql.param(keys)}::text[]))`
      : sql<boolean>`(0 = 1)`;
    const proposed = and(
      eq(evidenceItems.status, 'proposed'),
      activeDates(sql`${evidenceItems.validFrom}`, sql`${evidenceItems.validTo}`, today),
    );
    // New suggestions cite the reviewed fact. For older citations, use the condition
    // recorded at confirmation, falling back to the extracted condition for legacy reviews.
    const reviewable = ids
      ? or(
          proposed,
          and(
            eq(evidenceItems.status, 'confirmed'),
            sourceAllowsPostFacts(),
            sql`exists (
              select 1 from ${currentFacts}
              left join ${evidenceReviewLog}
                on ${evidenceReviewLog.brandId} = ${evidenceItems.brandId}
                and ${evidenceReviewLog.evidenceId} = ${evidenceItems.id}
                and ${evidenceReviewLog.revision} = ${evidenceItems.reviewRevision}
              where ${currentFacts.brandId} = ${evidenceItems.brandId}
                and ${currentFacts.evidenceId} = ${evidenceItems.id}
                and ${eligibleFact(today)}
                and ${currentFacts.statement} = ${evidenceItems.statement}
                and ${currentFacts.condition} is not distinct from case
                  when ${evidenceReviewLog.confirmation} is null then ${evidenceItems.condition}
                  else ${evidenceReviewLog.confirmation}->>'condition'
                end
                and lower(${currentFacts.sourceLocator}->>'source_revision_id') = ${sourceRevisions.id}::text
            )`,
          ),
        )
      : proposed;
    return db
      .select({
        ...sourceColumns,
        id: evidenceItems.id,
        text: evidenceItems.statement,
        quote: evidenceItems.quote,
        condition: evidenceItems.condition,
        updatedAt: aiOperations.createdAt,
        factRevision: sql<null>`null`,
        reviewStatus: sql<EvidenceReviewStatus>`${evidenceItems.status}`,
        relevant,
      })
      .from(evidenceItems)
      .innerJoin(
        sourceRevisions,
        and(
          eq(sourceRevisions.brandId, evidenceItems.brandId),
          eq(sourceRevisions.fileId, evidenceItems.fileId),
          eq(sourceRevisions.revision, evidenceItems.revision),
        ),
      )
      .innerJoin(sourceFiles, fileForRevision())
      .leftJoin(usage, usageForRevision())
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
        aiOperations,
        and(
          eq(aiOperations.brandId, evidenceItems.brandId),
          eq(aiOperations.id, evidenceItems.operationId),
        ),
      )
      .where(
        and(
          eq(evidenceItems.brandId, brandId),
          activeSource,
          ids,
          eq(ingestionJobs.state, 'ready_for_review'),
          eq(ingestionJobs.cancelled, false),
          eq(sourcePassages.instructionLike, false),
          eq(sourcePassages.retired, false),
          reviewable,
          ne(evidenceItems.type, 'instruction_like'),
        ),
      )
      .orderBy(
        desc(sql`${evidenceItems.status} = 'confirmed'`),
        desc(relevant),
        desc(sql`date_trunc('milliseconds', ${aiOperations.createdAt})`),
        evidenceItems.id,
      );
  }

  private confirmedFacts(
    brandId: string,
    keys: string[],
    today: string,
    db: DbExecutor,
    ids?: SQL,
  ) {
    const relevant = keys.length
      ? sql<boolean>`${currentFacts.linkedFields} && ${sql.param(keys)}::text[]`
      : sql<boolean>`(0 = 1)`;
    const locatorQuote = sql`case when jsonb_typeof(${currentFacts.sourceLocator}->'quote') = 'string'
      then nullif(btrim(${currentFacts.sourceLocator}->>'quote'), '') end`;
    // A locator without an explicit quotation can use the statement itself when
    // the exact text appears in a screened passage of that revision.
    const passageQuote = sql`case when exists (
      select 1 from ${sourcePassages}
      where ${sourcePassages.brandId} = ${sourceRevisions.brandId}
        and ${sourcePassages.fileId} = ${sourceRevisions.fileId}
        and ${sourcePassages.revision} = ${sourceRevisions.revision}
        and ${sourcePassages.instructionLike} = false
        and ${sourcePassages.retired} = false
        and strpos(${sourcePassages.text}, ${currentFacts.statement}) > 0
    ) then ${currentFacts.statement} end`;
    const quote = sql<string>`coalesce(${locatorQuote}, ${passageQuote})`;
    return (
      db
        .select({
          ...sourceColumns,
          id: currentFacts.id,
          text: currentFacts.statement,
          quote,
          condition: currentFacts.condition,
          updatedAt: currentFacts.updatedAt,
          factRevision: currentFacts.revision,
          reviewStatus: sql<'confirmed'>`'confirmed'`,
          relevant,
        })
        .from(currentFacts)
        // Joined so callers can lock the fact row that every fact write updates.
        .innerJoin(
          facts,
          and(eq(facts.id, currentFacts.id), eq(facts.brandId, currentFacts.brandId)),
        )
        .innerJoin(
          sourceRevisions,
          and(
            eq(sourceRevisions.brandId, currentFacts.brandId),
            sql`lower(${currentFacts.sourceLocator}->>'source_revision_id') = ${sourceRevisions.id}::text`,
          ),
        )
        .innerJoin(sourceFiles, fileForRevision())
        .innerJoin(usage, usageForRevision())
        .where(
          and(
            eq(currentFacts.brandId, brandId),
            sourceAllowsPostFacts(),
            ids,
            eligibleFact(today),
            sql`${quote} is not null`,
          ),
        )
        .orderBy(
          desc(relevant),
          desc(sql`date_trunc('milliseconds', ${currentFacts.updatedAt})`),
          currentFacts.id,
        )
    );
  }
}
