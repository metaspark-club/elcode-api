import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  jsonb,
  integer,
  timestamp,
  bigint,
  unique,
  foreignKey,
  index,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core';
import { brands } from './brands.js';
import { primaryId, timestamps } from './columns.js';
import {
  diagnosticKinds,
  operationStates,
  operationSteps,
  outboxStates,
  proposalStates,
} from '../../ai-integration/state-machines.js';
import type { Json, Dependency } from '../../ai-integration/input-hash.js';
import type { OperationType } from '../../ai-integration/operation-types.js';
import type { Provenance as AiProvenance } from '@elcode-org/contracts';
const brandId = () =>
  uuid('brand_id')
    .notNull()
    .references(() => brands.id);
const time = (name: string) => timestamp(name, { withTimezone: true });
const valuesSql = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  );
export const inputSnapshots = pgTable(
  'ai_input_snapshots',
  {
    id: primaryId(),
    brandId: brandId(),
    input: jsonb('input').$type<Json>().notNull(),
    dependsOn: jsonb('depends_on').$type<Dependency[]>().notNull(),
    inputHash: text('input_hash').notNull(),
    ...timestamps(),
  },
  (t) => [unique().on(t.id, t.brandId), index().on(t.brandId)],
);
export const aiOperations = pgTable(
  'ai_operations',
  {
    id: primaryId(),
    brandId: brandId(),
    type: text('type').$type<OperationType>().notNull(),
    state: text('state', { enum: operationStates }).notNull().default('queued'),
    step: text('step', { enum: operationSteps }),
    requestId: text('request_id').notNull().unique(),
    snapshotId: uuid('snapshot_id').notNull(),
    inputHash: text('input_hash').notNull(),
    aiOperationId: text('ai_operation_id'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: time('next_attempt_at'),
    // A running attempt's lease (MI-007): the worker renews it, the reaper reclaims it once expired.
    leaseExpiresAt: time('lease_expires_at'),
    deadlineAt: time('deadline_at').notNull(),
    failureCode: text('failure_code'),
    failureReason: text('failure_reason'),
    startedAt: time('started_at'),
    finishedAt: time('finished_at'),
    ...timestamps(),
  },
  (t) => [
    unique().on(t.id, t.brandId),
    foreignKey({
      columns: [t.snapshotId, t.brandId],
      foreignColumns: [inputSnapshots.id, inputSnapshots.brandId],
    }),
    check('ai_operations_state_check', sql`${t.state} in (${valuesSql(operationStates)})`),
    check('ai_operations_step_check', sql`${t.step} in (${valuesSql(operationSteps)})`),
    index().on(t.brandId),
    index().on(t.state),
  ],
);
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: primaryId(),
    brandId: brandId(),
    operationId: uuid('operation_id').notNull(),
    state: text('state', { enum: outboxStates }).notNull().default('pending'),
    dispatchSequence: bigint('dispatch_sequence', { mode: 'number' })
      .generatedAlwaysAsIdentity()
      .unique(),
    dispatchedAt: time('dispatched_at'),
    // Failed enqueue attempts and when the dispatcher may try again (D-41).
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: time('next_attempt_at'),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    check('outbox_events_state_check', sql`${t.state} in (${valuesSql(outboxStates)})`),
    index().on(t.brandId),
    index().on(t.operationId),
    index('outbox_pending_sequence_idx')
      .on(t.dispatchSequence)
      .where(sql`${t.state} = 'pending'`),
  ],
);
export interface Provenance {
  promptVersion: AiProvenance['prompt_version'];
  modelVersion: AiProvenance['model'];
  pipelineVersion: AiProvenance['pipeline_version'];
}
export const aiProposals = pgTable(
  'ai_proposals',
  {
    id: primaryId(),
    brandId: brandId(),
    operationId: uuid('operation_id').notNull(),
    state: text('state', { enum: proposalStates }).notNull().default('available'),
    output: jsonb('output').$type<Json>().notNull(),
    provenance: jsonb('provenance').$type<Provenance>().notNull(),
    decidedAt: time('decided_at'),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    check('ai_proposals_state_check', sql`${t.state} in (${valuesSql(proposalStates)})`),
    index().on(t.brandId),
    // One proposal per operation (D-20): a duplicate delivery can never store a second one.
    uniqueIndex('ai_proposals_operation_id_unique').on(t.operationId),
    index().on(t.state),
  ],
);
export const aiOperationDiagnostics = pgTable(
  'ai_operation_diagnostics',
  {
    id: primaryId(),
    brandId: brandId(),
    operationId: uuid('operation_id').notNull(),
    kind: text('kind', { enum: diagnosticKinds }).notNull(),
    details: jsonb('details').$type<Json>().notNull(),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    check('ai_operation_diagnostics_kind_check', sql`${t.kind} in (${valuesSql(diagnosticKinds)})`),
    index().on(t.brandId),
    index().on(t.operationId),
  ],
);
