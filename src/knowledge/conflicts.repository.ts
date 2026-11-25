import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, getViewSelectedFields, inArray, or, sql } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { aiOperations } from '../db/schema/ai-integration.js';
import { conflictDetectionCursors, factConflicts } from '../db/schema/fact-conflicts.js';
import { currentFacts, facts } from '../db/schema/facts.js';
import { evidenceItems, ingestionJobs, sourcePassages } from '../db/schema/ingestion.js';
import { sourceUsageDecisions } from '../db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../db/schema/sources.js';
import { evidencePassage } from '../ingestion/ingestion.repository.js';
import { detectConflicts } from './conflict-detection.rules.js';
import type { ConflictCandidate } from './conflict-detection.rules.js';
import { factTypes } from './facts.rules.js';

type ConflictInsert = typeof factConflicts.$inferInsert;
export type FactConflict = typeof factConflicts.$inferSelect;
type Decision = Pick<ConflictInsert, 'resolution'> & { status: 'resolved' | 'dismissed' };

const sourceLabel = sql<string>`coalesce(${sourceRevisions.originalFilename}, ${sourceFiles.name})`;
const factSourceId = sql<
  string | null
>`lower(${currentFacts.sourceLocator}->>'source_revision_id')`;
const sourceUsage = and(
  eq(sourceUsageDecisions.brandId, sourceRevisions.brandId),
  eq(sourceUsageDecisions.fileId, sourceRevisions.fileId),
  eq(sourceUsageDecisions.sourceRevision, sourceRevisions.revision),
);
const usableSource = sql`${sourceUsageDecisions.decision} is distinct from 'do_not_use'`;
const currentSource = and(
  eq(sourceFiles.brandId, sourceRevisions.brandId),
  eq(sourceFiles.id, sourceRevisions.fileId),
  eq(sourceFiles.currentRevision, sourceRevisions.revision),
  eq(sourceFiles.archived, false),
);

@Injectable()
export class ConflictsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async lockDetectionCursor(brandId: string, tx: Transaction) {
    await tx.insert(conflictDetectionCursors).values({ brandId }).onConflictDoNothing();
    const [cursor] = await tx
      .select()
      .from(conflictDetectionCursors)
      .where(eq(conflictDetectionCursors.brandId, brandId))
      .for('update');
    if (!cursor) throw new Error('Conflict detection cursor missing');
    return cursor.nextOffset;
  }

  async advanceDetectionCursor(brandId: string, nextOffset: number, tx: Transaction) {
    await tx
      .update(conflictDetectionCursors)
      .set({ nextOffset })
      .where(eq(conflictDetectionCursors.brandId, brandId));
  }

  list(brandId: string) {
    return this.db
      .select()
      .from(factConflicts)
      .where(eq(factConflicts.brandId, brandId))
      .orderBy(
        desc(sql`${factConflicts.status} = 'open'`),
        desc(factConflicts.createdAt),
        asc(factConflicts.id),
      );
  }

  async followUpContext(brandId: string, tx: Transaction) {
    const rows = await tx
      .select({
        statements: factConflicts.statements,
        topic: factConflicts.topic,
        explanation: factConflicts.explanation,
        suggestedQuestion: factConflicts.suggestedQuestion,
      })
      .from(factConflicts)
      .where(and(eq(factConflicts.brandId, brandId), eq(factConflicts.status, 'open')))
      .orderBy(desc(factConflicts.createdAt), asc(factConflicts.id))
      .limit(10);
    return rows.map(({ statements, topic, explanation, suggestedQuestion }) => ({
      ids: statements.map(({ id }) => id),
      topic,
      explanation,
      suggested_question: suggestedQuestion,
    }));
  }

  async hasActiveDetection(brandId: string, tx: Transaction) {
    const [row] = await tx
      .select({ id: aiOperations.id })
      .from(aiOperations)
      .where(
        and(
          eq(aiOperations.brandId, brandId),
          eq(aiOperations.type, detectConflicts),
          inArray(aiOperations.state, ['queued', 'running']),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  async lock(brandId: string, id: string, tx: Transaction) {
    const [row] = await tx
      .select()
      .from(factConflicts)
      .where(and(eq(factConflicts.brandId, brandId), eq(factConflicts.id, id)))
      .for('update');
    return row;
  }

  async decide(brandId: string, id: string, decision: Decision, tx: Transaction) {
    const [row] = await tx
      .update(factConflicts)
      .set({
        ...decision,
        revision: sql`${factConflicts.revision} + 1`,
        decidedBy: 'local_user',
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(factConflicts.brandId, brandId), eq(factConflicts.id, id)))
      .returning();
    if (!row) throw new Error('Locked conflict is missing');
    return row;
  }

  async insert(
    brandId: string,
    operationId: string,
    rows: Omit<ConflictInsert, 'brandId' | 'operationId'>[],
    tx: Transaction,
  ) {
    if (!rows.length) return;
    await tx
      .insert(factConflicts)
      .values(rows.map((row) => ({ ...row, brandId, operationId })))
      .onConflictDoNothing({ target: [factConflicts.brandId, factConflicts.statementKey] });
  }

  async candidates(brandId: string, tx: Transaction): Promise<ConflictCandidate[]> {
    const confirmed = await this.confirmedFacts(brandId, tx);
    const proposed = await this.proposedEvidence(brandId, tx);
    return [
      ...confirmed.map((row): ConflictCandidate => ({
        id: row.fact.id,
        type: row.fact.type,
        text: row.fact.statement,
        source: row.source ?? 'User statement',
        date: row.fact.validFrom,
        fields: row.fact.linkedFields,
        priceContext: [row.fact.condition],
        pin: { record_type: 'fact', record_id: row.fact.id, revision: row.fact.revision },
        sourcePin:
          row.sourceId && row.revision
            ? {
                record_type: 'source_revision',
                record_id: row.sourceId,
                revision: row.revision,
              }
            : undefined,
      })),
      ...proposed.flatMap((row): ConflictCandidate[] => {
        const type = factTypes.find((type) => type === row.item.type);
        if (!type) return [];
        return [
          {
            id: row.item.id,
            type,
            text: row.item.statement,
            source: row.source,
            date: row.item.validFrom,
            fields: row.item.fieldHints.map(({ key }) => key),
            priceContext: [row.item.quote, row.item.condition],
            pin: {
              record_type: 'evidence',
              record_id: row.item.id,
              revision: row.item.reviewRevision,
            },
            sourcePin: {
              record_type: 'source_revision',
              record_id: row.sourceId,
              revision: row.item.revision,
            },
          },
        ];
      }),
    ];
  }

  async factRevision(brandId: string, id: string, tx: Transaction) {
    const [row] = await this.confirmedFacts(brandId, tx, id).for('share', { of: facts });
    return row?.fact.revision;
  }

  async evidenceRevision(brandId: string, id: string, tx: Transaction) {
    const [row] = await this.proposedEvidence(brandId, tx, id).for('share', { of: evidenceItems });
    return row?.item.reviewRevision;
  }

  private confirmedFacts(brandId: string, tx: Transaction, id?: string) {
    return (
      tx
        .select({
          fact: getViewSelectedFields(currentFacts),
          source: sourceFiles.name,
          sourceId: sourceRevisions.id,
          revision: sourceFiles.currentRevision,
        })
        .from(currentFacts)
        // Joined so the caller can lock the fact row that every fact write updates.
        .innerJoin(
          facts,
          and(eq(facts.id, currentFacts.id), eq(facts.brandId, currentFacts.brandId)),
        )
        .leftJoin(
          sourceRevisions,
          and(
            eq(sourceRevisions.brandId, currentFacts.brandId),
            sql`${sourceRevisions.id}::text = ${factSourceId}`,
          ),
        )
        .leftJoin(sourceFiles, currentSource)
        .leftJoin(sourceUsageDecisions, sourceUsage)
        .where(
          and(
            eq(currentFacts.brandId, brandId),
            eq(currentFacts.status, 'confirmed'),
            or(sql`${factSourceId} is null`, and(sql`${sourceFiles.id} is not null`, usableSource)),
            id === undefined ? undefined : eq(currentFacts.id, id),
          ),
        )
    );
  }

  private proposedEvidence(brandId: string, tx: Transaction, id?: string) {
    return tx
      .select({ item: evidenceItems, source: sourceLabel, sourceId: sourceRevisions.id })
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
      .innerJoin(sourceFiles, currentSource)
      .leftJoin(sourceUsageDecisions, sourceUsage)
      .where(
        and(
          eq(evidenceItems.brandId, brandId),
          eq(evidenceItems.status, 'proposed'),
          eq(sourcePassages.retired, false),
          eq(sourcePassages.instructionLike, false),
          usableSource,
          inArray(evidenceItems.type, factTypes),
          eq(ingestionJobs.state, 'ready_for_review'),
          eq(ingestionJobs.cancelled, false),
          id === undefined ? undefined : eq(evidenceItems.id, id),
        ),
      );
  }
}
