import type {
  IngestionClassifySourceOutput,
  IngestionDescribePhotoOutput,
  IngestionDocumentLocator,
  IngestionExtractEvidenceItem,
  IngestionParseDocumentOutput,
  Provenance,
} from '@elcode-org/contracts';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { evidenceTypes } from '../../ingestion/evidence.rules.js';
import { conditionDecisions, evidenceStatuses } from '../../knowledge/evidence-review.rules.js';
import { parseStep, processingStates, processingSteps } from '../../ingestion/ingestion.rules.js';
import { supportLevels } from '../../knowledge/facts.rules.js';
import { aiOperations } from './ai-integration.js';
import { brands } from './brands.js';
import { primaryId, timestamps } from './columns.js';
import { sourceRevisions } from './sources.js';

export const pendingIngestionBatches = pgTable('pending_ingestion_batches', {
  id: primaryId(),
  brandId: uuid('brand_id')
    .notNull()
    .unique()
    .references(() => brands.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  activityAt: timestamp('activity_at', { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`),
  settlementFailures: integer('settlement_failures').notNull().default(0),
  nextSettlementAt: timestamp('next_settlement_at', { withTimezone: true }),
});

export const ingestionJobs = pgTable(
  'ingestion_jobs',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    fileId: uuid('file_id').notNull(),
    revision: integer('revision').notNull(),
    operationId: uuid('operation_id').notNull(),
    runNumber: integer('run_number').notNull().default(1),
    state: text('state', { enum: processingStates }).notNull().default('stored'),
    step: text('step', { enum: processingSteps }).notNull().default(parseStep),
    errorReason: text('error_reason'),
    warning: text('warning'),
    cancelled: boolean('cancelled').notNull().default(false),
    replacementText: text('replacement_text'),
    parseMetadata: jsonb('parse_metadata').$type<Omit<IngestionParseDocumentOutput, 'passages'>>(),
    provenance: jsonb('provenance').$type<Provenance>(),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'ingestion_jobs_revision_fk',
      columns: [t.brandId, t.fileId, t.revision],
      foreignColumns: [sourceRevisions.brandId, sourceRevisions.fileId, sourceRevisions.revision],
    }),
    foreignKey({
      name: 'ingestion_jobs_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    unique('ingestion_jobs_revision_unique').on(t.brandId, t.fileId, t.revision),
    unique('ingestion_jobs_operation_unique').on(t.brandId, t.operationId),
    check('ingestion_jobs_run_number_check', sql`${t.runNumber} >= 1`),
    check(
      'ingestion_jobs_state_check',
      sql`${t.state} in ('stored', 'analysing', 'ready_for_review', 'needs_english_text', 'needs_replacement_text', 'failed')`,
    ),
    check(
      'ingestion_jobs_step_check',
      sql`${t.step} in ('parse_document', 'screen_passages', 'classify_source', 'extract_evidence', 'describe_photo')`,
    ),
  ],
);

export const sourcePassages = pgTable(
  'source_passages',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    fileId: uuid('file_id').notNull(),
    revision: integer('revision').notNull(),
    ordinal: integer('ordinal').notNull(),
    runNumber: integer('run_number').notNull().default(1),
    retired: boolean('retired').notNull().default(false),
    text: text('text').notNull(),
    locator: jsonb('locator').$type<IngestionDocumentLocator>().notNull(),
    language: text('language').notNull(),
    instructionLike: boolean('instruction_like'),
  },
  (t) => [
    foreignKey({
      name: 'source_passages_job_fk',
      columns: [t.brandId, t.fileId, t.revision],
      foreignColumns: [ingestionJobs.brandId, ingestionJobs.fileId, ingestionJobs.revision],
    }),
    unique('source_passages_run_ordinal_unique').on(
      t.brandId,
      t.fileId,
      t.revision,
      t.runNumber,
      t.ordinal,
    ),
    check('source_passages_ordinal_check', sql`${t.ordinal} >= 1`),
  ],
);

export const sourceClassifications = pgTable(
  'source_classifications',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    fileId: uuid('file_id').notNull(),
    revision: integer('revision').notNull(),
    classification: jsonb('classification').$type<IngestionClassifySourceOutput>().notNull(),
  },
  (t) => [
    foreignKey({
      name: 'source_classifications_job_fk',
      columns: [t.brandId, t.fileId, t.revision],
      foreignColumns: [ingestionJobs.brandId, ingestionJobs.fileId, ingestionJobs.revision],
    }),
    unique('source_classifications_revision_unique').on(t.brandId, t.fileId, t.revision),
  ],
);

export const photoDescriptions = pgTable(
  'photo_descriptions',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    fileId: uuid('file_id').notNull(),
    revision: integer('revision').notNull(),
    operationId: uuid('operation_id').notNull(),
    output: jsonb('output').$type<IngestionDescribePhotoOutput>().notNull(),
    peoplePresent: boolean('people_present')
      .generatedAlwaysAs(
        (): SQL => sql`(${photoDescriptions.output}->'people'->>'count')::numeric > 0`,
      )
      .notNull(),
  },
  (t) => [
    foreignKey({
      name: 'photo_descriptions_job_fk',
      columns: [t.brandId, t.fileId, t.revision],
      foreignColumns: [ingestionJobs.brandId, ingestionJobs.fileId, ingestionJobs.revision],
    }),
    foreignKey({
      name: 'photo_descriptions_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    unique('photo_descriptions_revision_unique').on(t.brandId, t.fileId, t.revision),
  ],
);

export const evidenceItems = pgTable(
  'evidence_items',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    fileId: uuid('file_id').notNull(),
    revision: integer('revision').notNull(),
    operationId: uuid('operation_id').notNull(),
    passageOrdinal: integer('passage_ordinal').notNull(),
    runNumber: integer('run_number').notNull().default(1),
    status: text('status', { enum: evidenceStatuses }).notNull().default('proposed'),
    reviewRevision: integer('review_revision').notNull().default(1),
    reviewedBy: text('reviewed_by'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    statement: text('statement').notNull(),
    quote: text('quote').notNull(),
    type: text('type', { enum: evidenceTypes }).notNull(),
    supportLevel: text('support_level', { enum: supportLevels }).notNull(),
    condition: text('condition'),
    validFrom: date('valid_from'),
    validTo: date('valid_to'),
    entities: jsonb('entities').$type<IngestionExtractEvidenceItem['entities']>().notNull(),
    fieldHints: jsonb('field_hints').$type<IngestionExtractEvidenceItem['field_hints']>().notNull(),
    sensitivity: text('sensitivity').$type<IngestionExtractEvidenceItem['sensitivity']>().notNull(),
    confidence: doublePrecision('confidence').notNull(),
  },
  (t) => [
    foreignKey({
      name: 'evidence_items_passage_fk',
      columns: [t.brandId, t.fileId, t.revision, t.runNumber, t.passageOrdinal],
      foreignColumns: [
        sourcePassages.brandId,
        sourcePassages.fileId,
        sourcePassages.revision,
        sourcePassages.runNumber,
        sourcePassages.ordinal,
      ],
    }).onDelete('cascade'),
    foreignKey({
      name: 'evidence_items_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    index('evidence_items_revision_idx').on(t.brandId, t.fileId, t.revision, t.passageOrdinal),
    unique('evidence_items_brand_id_unique').on(t.brandId, t.id),
    index('evidence_items_brand_status_id_idx').on(t.brandId, t.status, t.id),
    check('evidence_items_status_check', sql`${t.status} in ('proposed', 'confirmed', 'rejected')`),
    check('evidence_items_review_revision_check', sql`${t.reviewRevision} >= 1`),
    check('evidence_items_validity_check', sql`${t.validTo} >= ${t.validFrom}`),
    check('evidence_items_confidence_check', sql`${t.confidence} between 0 and 1`),
  ],
);

export const evidenceReviewLog = pgTable(
  'evidence_review_log',
  {
    brandId: uuid('brand_id').notNull(),
    evidenceId: uuid('evidence_id').notNull(),
    revision: integer('revision').notNull(),
    status: text('status', { enum: evidenceStatuses }).notNull(),
    reviewedBy: text('reviewed_by').notNull(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }).notNull(),
    conditionDecision: text('condition_decision', { enum: conditionDecisions }),
    confirmation: jsonb('confirmation').$type<{ condition: string | null }>(),
  },
  (t) => [
    primaryKey({ columns: [t.brandId, t.evidenceId, t.revision] }),
    check(
      'evidence_review_log_condition_decision_check',
      sql`${t.conditionDecision} in ('keep', 'dismiss')`,
    ),
    foreignKey({
      name: 'evidence_review_log_item_fk',
      columns: [t.brandId, t.evidenceId],
      foreignColumns: [evidenceItems.brandId, evidenceItems.id],
    }),
  ],
);

// Batch history stays available for diagnosis even when a source revision is superseded.
export const ingestionStepResults = pgTable(
  'ingestion_step_results',
  {
    operationId: uuid('operation_id').primaryKey(),
    brandId: uuid('brand_id').notNull(),
    provenance: jsonb('provenance').$type<Provenance>().notNull(),
  },
  (t) => [
    foreignKey({
      name: 'ingestion_step_results_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
  ],
);
