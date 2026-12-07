import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { Transaction } from '../db/db.js';
import { IngestionService } from '../ingestion/ingestion.service.js';
import { SourceStorageProvider } from './source-storage.provider.js';
import { requiresAiPeopleConsent, validateUsageDecision } from './source-usage.rules.js';
import { LINK_EXPIRY_SECONDS, sha256, verifySourceUpload } from './sources.rules.js';
import type { SourceMime } from './sources.rules.js';
import { SourcesRepository } from './sources.repository.js';
import type { SourceFile, SourceRevision, SourceUsageDecision } from './sources.repository.js';
import type {
  createNoteBody,
  createSourceBody,
  putSourceUsageBody,
  replaceSourceBody,
} from './sources.schemas.js';

function publicFile(file: SourceFile) {
  return {
    id: file.id,
    brand_id: file.brandId,
    name: file.name,
    kind: file.kind,
    archived: file.archived,
    current_revision: file.currentRevision,
    created_at: file.createdAt.toISOString(),
    updated_at: file.updatedAt.toISOString(),
  };
}

function publicRevision(row: SourceRevision) {
  return {
    id: row.id,
    file_id: row.fileId,
    revision: row.revision,
    original_filename: row.originalFilename,
    mime_type: row.mimeType,
    size_bytes: row.sizeBytes,
    sha256: row.sha256,
    processing_state: row.processingState,
    replacement_text: row.replacementText,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function publicUsage(row: SourceUsageDecision) {
  return {
    brand_id: row.brandId,
    file_id: row.fileId,
    source_revision: row.sourceRevision,
    revision: row.revision,
    decision: row.decision,
    rights_confirmed: row.rightsConfirmed,
    people_present: row.peoplePresent,
    people_consent: row.peopleConsent,
    reuse: row.reuse,
    avoid: row.avoid,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

const uploadErrors = {
  missing: [409, 'UPLOAD_MISSING', 'Upload the file before completing this revision.'],
  limit: [413, 'FILE_TOO_LARGE', 'The uploaded file exceeds the 20 MB limit.'],
  size: [422, 'UPLOAD_SIZE_MISMATCH', 'The uploaded file size differs from the declared size.'],
  type: [
    422,
    'UNSUPPORTED_FILE_TYPE',
    'The uploaded content is not an accepted type for this file kind.',
  ],
  checksum: [
    422,
    'UPLOAD_CHECKSUM_MISMATCH',
    'The uploaded file checksum differs from the declared SHA-256.',
  ],
} as const;

type UploadError = keyof typeof uploadErrors;

const uploadAbandoned = () =>
  new ApiError(409, 'UPLOAD_ABANDONED', 'The upload expired. Start a new upload.');
const noteHasNoUpload = () =>
  new ApiError(409, 'NOTE_HAS_NO_UPLOAD', 'Pasted notes have no file upload.');
const isUploadAbandoned = (error: unknown) =>
  error instanceof ApiError && error.code === 'UPLOAD_ABANDONED';

function uploadError(error: UploadError) {
  const [status, code, message] = uploadErrors[error];
  return new ApiError(status, code, message);
}

@Injectable()
export class SourcesService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly repository: SourcesRepository,
    private readonly storage: SourceStorageProvider,
    private readonly ingestion: IngestionService,
    private readonly logger: PinoLogger,
  ) {}

  async list(brandId: string, archived: boolean) {
    await this.requireBrand(brandId);
    return { files: (await this.repository.list(brandId, archived)).map(publicFile) };
  }

  async reviewQueue(brandId: string) {
    await this.requireBrand(brandId);
    const rows = await this.repository.listReviewQueue(brandId);
    return {
      files: rows.map(({ file, aiPeoplePresent }) => ({
        ...publicFile(file),
        ai_people_present: aiPeoplePresent,
      })),
    };
  }

  async detail(brandId: string, fileId: string) {
    const result = await this.repository.detail(brandId, fileId);
    if (!result) throw new ApiError(404, 'NOT_FOUND', 'File not found');
    return { file: publicFile(result.file), revisions: result.revisions.map(publicRevision) };
  }

  async create(brandId: string, body: z.infer<typeof createSourceBody>) {
    await this.requireBrand(brandId);
    return this.repository.transaction(async (tx) => {
      const file = await this.repository.createFile(
        brandId,
        { name: body.name, kind: body.kind },
        tx,
      );
      return this.beginUpload(
        file,
        1,
        { ...body, original_filename: body.original_filename ?? body.name },
        tx,
      );
    });
  }

  replace(brandId: string, fileId: string, body: z.infer<typeof replaceSourceBody>) {
    return this.repository.transaction(async (tx) => {
      const file = await this.requireFile(brandId, fileId, tx);
      if (file.archived)
        throw new ApiError(409, 'FILE_ARCHIVED', 'Restore this file before replacing it.');
      if (file.kind === 'note')
        throw new ApiError(409, 'NOTE_HAS_NO_UPLOAD', 'Pasted notes have no file upload.');
      if (file.currentRevision !== body.expected_revision)
        throw new ApiError(409, 'REVISION_CONFLICT', 'The current file revision has changed.');
      const next = (await this.repository.latestRevision(brandId, fileId, tx)) + 1;
      return this.beginUpload(file, next, body, tx);
    });
  }

  async createNote(brandId: string, body: z.infer<typeof createNoteBody>) {
    await this.requireBrand(brandId);
    const bytes = Buffer.from(body.text, 'utf8');
    return this.repository.transaction(async (tx) => {
      const file = await this.repository.createFile(
        brandId,
        { name: body.name, kind: 'note', currentRevision: 1 },
        tx,
      );
      const row = await this.repository.createRevision(
        brandId,
        {
          fileId: file.id,
          revision: 1,
          sizeBytes: bytes.length,
          sha256: sha256(bytes),
          mimeType: 'text/plain',
          processingState: 'stored',
          replacementText: body.text,
        },
        tx,
      );
      await this.ingestion.onStored(file, row, tx);
      return { file: publicFile(file), revisions: [publicRevision(row)] };
    });
  }

  async complete(brandId: string, fileId: string, revision: number) {
    // S3 calls take up to 15 s each, so read, verify and publish the bytes before taking
    // row locks (M-3). The publish key is write-once per revision and the bytes must match
    // the declared SHA-256, so a concurrent or repeated completion publishes the same bytes.
    const published = await this.publishUpload(brandId, fileId, revision);
    let result: { row: SourceRevision; uploadKey: string };
    try {
      result = await this.repository.transaction(async (tx) => {
        const file = await this.requireFile(brandId, fileId, tx);
        const row = await this.repository.lockRevision(brandId, fileId, revision, tx);
        if (!row) throw new ApiError(404, 'NOT_FOUND', 'File revision not found');
        if (row.processingState === 'abandoned') throw uploadAbandoned();
        if (file.kind === 'note' || !row.uploadKey || !row.s3Key) throw noteHasNoUpload();
        if (row.processingState === 'stored') {
          await this.ingestion.onStored(file, row, tx);
          return { row, uploadKey: row.uploadKey };
        }
        // Still pending: a failed read or verification is final for this attempt.
        if (published === 'stored') throw new Error('A stored revision became pending');
        if ('error' in published) throw uploadError(published.error);
        const stored = await this.repository.markStored(row, published.mime, tx);
        await this.ingestion.onStored(file, stored, tx);
        return { row: stored, uploadKey: row.uploadKey };
      });
    } catch (error) {
      // The revision was abandoned after the bytes were published: nothing will serve them.
      if (published !== 'stored' && 'key' in published && isUploadAbandoned(error))
        await this.storage.remove(published.key).catch(() => {
          this.logger.error(
            { brand_id: brandId, file_id: fileId, revision },
            'Published upload deletion failed',
          );
        });
      throw error;
    }
    // Keep the staging object through commit so a failed transaction can be retried.
    // Retrying completion also retries deletion if S3 was temporarily unavailable.
    await this.storage.remove(result.uploadKey);
    return publicRevision(result.row);
  }

  /** Reads, verifies and publishes the staged bytes without holding any row lock. */
  private async publishUpload(
    brandId: string,
    fileId: string,
    revision: number,
  ): Promise<'stored' | { key: string; mime: SourceMime } | { error: UploadError }> {
    const file = await this.repository.getFile(brandId, fileId);
    if (!file) throw new ApiError(404, 'NOT_FOUND', 'File not found');
    const row = await this.repository.findRevision(brandId, fileId, revision);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'File revision not found');
    if (row.processingState === 'abandoned') throw uploadAbandoned();
    if (file.kind === 'note' || !row.uploadKey || !row.s3Key) throw noteHasNoUpload();
    if (row.processingState === 'stored') return 'stored';

    const uploaded = await this.storage.readUpload(row.uploadKey);
    if ('error' in uploaded) {
      // A concurrent completion may have stored the revision and removed the staging object;
      // the locked check decides whether `missing` is an error.
      if (uploaded.error !== 'missing') await this.storage.remove(row.uploadKey);
      return { error: uploaded.error };
    }
    const verified = verifySourceUpload(file.kind, uploaded.bytes, row);
    if ('error' in verified) {
      await this.storage.remove(row.uploadKey);
      return { error: verified.error };
    }
    // The browser can reuse its PUT URL until expiry. Publish only the bytes
    // just checked, under a key that never has a client write URL.
    await this.storage.store(row.s3Key, uploaded.bytes, verified.mime);
    return { key: row.s3Key, mime: verified.mime };
  }

  async download(brandId: string, fileId: string, revision: number) {
    const row = await this.requireRevision(brandId, fileId, revision);
    if (row.processingState !== 'stored')
      throw new ApiError(
        409,
        'UPLOAD_PENDING',
        'Complete the upload before downloading this revision.',
      );
    if (!row.s3Key || !row.mimeType)
      throw new ApiError(409, 'NOTE_HAS_NO_UPLOAD', 'Read the pasted text in the file details.');
    return {
      download_url: await this.storage.downloadUrl(row.s3Key, row.mimeType),
      expires_in: LINK_EXPIRY_SECONDS,
    };
  }

  async getUsage(brandId: string, fileId: string, revision: number) {
    const { usage, aiPeoplePresent } = await this.requireUsageTarget(brandId, fileId, revision);
    return { usage: usage ? publicUsage(usage) : null, ai_people_present: aiPeoplePresent };
  }

  saveUsage(
    brandId: string,
    fileId: string,
    revision: number,
    body: z.infer<typeof putSourceUsageBody>,
  ) {
    return this.repository.transaction(async (tx) => {
      const file = await this.requireFile(brandId, fileId, tx);
      const { processingState, usage, aiPeoplePresent } = await this.requireUsageTarget(
        brandId,
        fileId,
        revision,
        tx,
      );
      if (processingState !== 'stored')
        throw new ApiError(
          409,
          'UPLOAD_PENDING',
          'Complete the upload before deciding how to use it.',
        );
      if ((usage?.revision ?? null) !== body.expected_revision)
        throw new ApiError(409, 'REVISION_CONFLICT', 'The usage decision has changed.');

      const choice = {
        decision: body.decision,
        rightsConfirmed: body.rights_confirmed,
        peoplePresent: body.people_present ?? null,
        peopleConsent: body.people_consent ?? null,
      };
      if (requiresAiPeopleConsent(choice, aiPeoplePresent))
        throw new ApiError(
          409,
          'PEOPLE_CONSENT_REQUIRED',
          'Confirm consent or record that no people are present before using this photo in posts.',
        );
      const error = validateUsageDecision(file.kind, choice, aiPeoplePresent);
      if (error) throw new ApiError(400, 'BAD_REQUEST', error);

      const saved = await this.repository.saveUsage(
        { brandId, fileId, sourceRevision: revision },
        {
          revision: (usage?.revision ?? 0) + 1,
          ...choice,
          reuse: body.reuse ?? null,
          avoid: body.avoid ?? null,
        },
        tx,
      );
      return publicUsage(saved);
    });
  }

  archive(brandId: string, fileId: string, archived: boolean) {
    return this.repository.transaction(async (tx) => {
      const file = await this.requireFile(brandId, fileId, tx);
      if (archived === file.archived) return publicFile(file);
      return publicFile(await this.repository.setArchived(brandId, fileId, archived, tx));
    });
  }

  private async beginUpload(
    file: SourceFile,
    revision: number,
    body: Pick<z.infer<typeof replaceSourceBody>, 'original_filename' | 'size_bytes' | 'sha256'>,
    tx: Transaction,
  ) {
    const prefix = `brands/${file.brandId}/files/${file.id}/${String(revision)}/`;
    const uploadKey = `${prefix}${randomUUID()}`;
    const row = await this.repository.createRevision(
      file.brandId,
      {
        fileId: file.id,
        revision,
        originalFilename: body.original_filename,
        sizeBytes: body.size_bytes,
        sha256: body.sha256,
        uploadKey,
        s3Key: `${prefix}${randomUUID()}`,
        processingState: 'pending',
      },
      tx,
    );
    return {
      file: publicFile(file),
      revision: publicRevision(row),
      upload_url: await this.storage.uploadUrl(uploadKey),
      expires_in: LINK_EXPIRY_SECONDS,
    };
  }

  private async requireBrand(brandId: string) {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  }

  private async requireFile(brandId: string, fileId: string, tx: Transaction) {
    const file = await this.repository.lockFile(brandId, fileId, tx);
    if (!file) throw new ApiError(404, 'NOT_FOUND', 'File not found');
    return file;
  }

  private async requireRevision(
    brandId: string,
    fileId: string,
    revision: number,
    tx?: Transaction,
  ) {
    const row = await this.repository.getRevision(brandId, fileId, revision, tx);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'File revision not found');
    return row;
  }

  private async requireUsageTarget(
    brandId: string,
    fileId: string,
    revision: number,
    tx?: Transaction,
  ) {
    const row = await this.repository.getUsage(brandId, fileId, revision, tx);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'File revision not found');
    return row;
  }
}
