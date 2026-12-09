import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type {
  IngestionDetectConflictsInput,
  IngestionDetectConflictsOutput,
} from '@elcode-org/contracts';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import { hashInput } from '../ai-integration/input-hash.js';
import type { Dependency } from '../ai-integration/input-hash.js';
import { ApiError } from '../common/errors/api.error.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { clusterStatements, detectConflicts } from './conflict-detection.rules.js';
import { ConflictsRepository } from './conflicts.repository.js';
import type { FactConflict } from './conflicts.repository.js';
import type { resolveConflictBody } from './conflicts.schemas.js';
import { brandNotFound } from '../common/parse.js';
import { deadlineFromNow } from '../ai-integration/operation-deadline.js';

function serializeConflict(row: FactConflict) {
  return {
    id: row.id,
    operation_id: row.operationId,
    brand_id: row.brandId,
    statements: row.statements,
    topic: row.topic,
    explanation: row.explanation,
    severity: row.severity,
    suggested_question: row.suggestedQuestion,
    status: row.status,
    revision: row.revision,
    resolution: row.resolution,
    decided_by: row.decidedBy,
    decided_at: row.decidedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class ConflictsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly brands: BrandsRepository,
    private readonly conflicts: ConflictsRepository,
    private readonly creator: AiOperationsService,
  ) {}

  async list(brandId: string) {
    if (!(await this.brands.getById(brandId, brandId))) throw brandNotFound();
    return { conflicts: (await this.conflicts.list(brandId)).map(serializeConflict) };
  }

  detect(brandId: string) {
    return this.db.transaction(async (tx) => {
      if (!(await this.brands.getById(brandId, brandId, tx))) throw brandNotFound();
      return this.queueDetection(brandId, randomUUID(), tx);
    });
  }

  async queueDetection(brandId: string, requestId: string, tx: Transaction) {
    const offset = await this.conflicts.lockDetectionCursor(brandId, tx);
    const { input, dependsOn, nextOffset } = clusterStatements(
      await this.conflicts.candidates(brandId, tx),
      offset,
    );
    if (nextOffset !== offset) await this.conflicts.advanceDetectionCursor(brandId, nextOffset, tx);
    if (input.clusters.length === 0) return { operation_id: null };
    const operation = await this.creator.createInTransaction(
      brandId,
      {
        type: detectConflicts,
        requestId,
        input,
        dependsOn,
        deadlineAt: deadlineFromNow(this.config),
      },
      tx,
    );
    return { operation_id: operation.id };
  }

  async applyDetection(
    brandId: string,
    operationId: string,
    input: IngestionDetectConflictsInput,
    output: IngestionDetectConflictsOutput,
    dependencies: Dependency[],
    tx: Transaction,
  ) {
    const statements = new Map(
      input.clusters.flatMap(({ statements }) => statements.map((row) => [row.id, row])),
    );
    const statementPins = new Map(dependencies.map((pin) => [pin.record_id, pin]));
    const rows = output.results.flatMap(({ conflicts }) =>
      conflicts.map((conflict) => {
        const ids = conflict.ids.toSorted();
        const pins = ids.map((id) => {
          const pin = statementPins.get(id);
          if (!pin) throw new Error('Conflict statement is missing its revision pin');
          return pin;
        });
        return {
          statementKey: hashInput(ids, pins),
          statements: pins.map((pin) => {
            const statement = statements.get(pin.record_id);
            if (!statement) throw new Error('Conflict statement is missing from the snapshot');
            const kind = pin.record_type === 'fact' ? ('fact' as const) : ('evidence' as const);
            return { ...statement, kind, date: statement.date ?? null };
          }),
          topic: conflict.topic,
          explanation: conflict.explanation,
          severity: conflict.severity,
          suggestedQuestion: conflict.suggested_question,
        };
      }),
    );
    // The same conflict can be reported from overlapping clusters or concurrent operations.
    rows.sort((a, b) => a.statementKey.localeCompare(b.statementKey));
    await this.conflicts.insert(brandId, operationId, rows, tx);
  }

  resolve(brandId: string, id: string, body: z.infer<typeof resolveConflictBody>) {
    return this.decide(brandId, id, body.expected_revision, body);
  }

  dismiss(brandId: string, id: string, expectedRevision: number) {
    return this.decide(brandId, id, expectedRevision);
  }

  private decide(
    brandId: string,
    id: string,
    expectedRevision: number,
    body?: z.infer<typeof resolveConflictBody>,
  ) {
    return this.db.transaction(async (tx) => {
      const conflict = await this.conflicts.lock(brandId, id, tx);
      if (!conflict) throw new ApiError(404, 'NOT_FOUND', 'Conflict not found');
      if (conflict.revision !== expectedRevision || conflict.status !== 'open')
        throw new ApiError(
          409,
          'REVISION_CONFLICT',
          'The conflict is no longer open at this revision.',
        );
      const resolution = body ? this.resolution(conflict, body) : null;
      const row = await this.conflicts.decide(
        brandId,
        id,
        {
          status: resolution ? 'resolved' : 'dismissed',
          resolution,
        },
        tx,
      );
      return serializeConflict(row);
    });
  }

  private resolution(
    conflict: FactConflict,
    { kept_statement_ids, note }: z.infer<typeof resolveConflictBody>,
  ) {
    const ids = new Set(kept_statement_ids);
    const members = new Set(conflict.statements.map(({ id }) => id));
    if (ids.size !== kept_statement_ids.length || kept_statement_ids.some((id) => !members.has(id)))
      throw new ApiError(400, 'BAD_REQUEST', 'Choose distinct statements from this conflict.');
    if (ids.size > 1 && !note)
      throw new ApiError(400, 'BAD_REQUEST', 'Add a note when keeping multiple statements.');
    return { kept_statement_ids, note: note ?? null };
  }
}
