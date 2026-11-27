import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  MAX_FILE_BYTES,
  sourceKinds,
  sourceMimes,
  sourceStates,
} from '../../sources/sources.rules.js';
import { brands } from './brands.js';
import { primaryId, timestamps } from './columns.js';

export const sourceFiles = pgTable(
  'source_files',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    name: text('name').notNull(),
    kind: text('kind', { enum: sourceKinds }).notNull(),
    archived: boolean('archived').notNull().default(false),
    currentRevision: integer('current_revision'),
    ...timestamps(),
  },
  (t) => [
    unique('source_files_brand_id_unique').on(t.brandId, t.id),
    index('source_files_brand_archive_idx').on(t.brandId, t.archived, t.createdAt, t.id),
    check('source_files_kind_check', sql`${t.kind} in ('document', 'photo', 'font', 'note')`),
    check('source_files_current_revision_check', sql`${t.currentRevision} >= 1`),
  ],
);

export const sourceRevisions = pgTable(
  'source_revisions',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    fileId: uuid('file_id').notNull(),
    revision: integer('revision').notNull(),
    originalFilename: text('original_filename'),
    mimeType: text('mime_type', { enum: sourceMimes }),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    uploadKey: text('upload_key').unique(),
    s3Key: text('s3_key').unique(),
    processingState: text('processing_state', { enum: sourceStates }).notNull(),
    replacementText: text('replacement_text'),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'source_revisions_brand_file_fk',
      columns: [t.brandId, t.fileId],
      foreignColumns: [sourceFiles.brandId, sourceFiles.id],
    }),
    unique('source_revisions_brand_file_revision_unique').on(t.brandId, t.fileId, t.revision),
    index('source_revisions_upload_cleanup_idx')
      .on(t.updatedAt, t.id)
      .where(sql`${t.processingState} in ('pending', 'abandoned') and ${t.uploadKey} is not null`),
    check('source_revisions_revision_check', sql`${t.revision} >= 1`),
    check(
      'source_revisions_size_check',
      sql`${t.sizeBytes} between 1 and ${sql.raw(String(MAX_FILE_BYTES))}`,
    ),
    check('source_revisions_sha256_check', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check(
      'source_revisions_storage_check',
      sql`(
        ${t.s3Key} is not null and ${t.uploadKey} is distinct from ${t.s3Key}
        and ${t.originalFilename} is not null and ${t.replacementText} is null
        and (
          (${t.processingState} = 'abandoned' and ${t.mimeType} is null)
          or (${t.uploadKey} is not null and (
            (${t.processingState} = 'pending' and ${t.mimeType} is null)
            or (${t.processingState} = 'stored' and ${t.mimeType} is not null)
          ))
        )
      ) or (
        ${t.uploadKey} is null and ${t.s3Key} is null and ${t.originalFilename} is null
        and ${t.replacementText} is not null and ${t.processingState} = 'stored'
        and ${t.mimeType} is not null and ${t.mimeType} = 'text/plain'
      )`,
    ),
  ],
);
