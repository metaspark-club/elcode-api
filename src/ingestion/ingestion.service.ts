import { randomUUID } from 'node:crypto';
import type {
  IngestionDescribePhotoInput,
  IngestionParseDocumentInput,
} from '@elcode-org/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { AiOperationsRepository } from '../ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import { ApiError } from '../common/errors/api.error.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { Transaction } from '../db/db.js';
import { serializeEvidence } from '../knowledge/evidence-review.response.js';
import { FactsRepository } from '../knowledge/facts.repository.js';
import { SourceStorageProvider } from '../sources/source-storage.provider.js';
import { SourcesRepository } from '../sources/sources.repository.js';
import type { SourceFile, SourceRevision } from '../sources/sources.repository.js';
import { StrategyPackageRepository } from '../strategy/strategy-package.repository.js';
import { IngestionRepository } from './ingestion.repository.js';
import type { IngestionJob } from './ingestion.repository.js';
import { describePhoto, describePhotoStep, parseDocument, parseStep } from './ingestion.rules.js';
import type { ProcessingState } from './ingestion.rules.js';
import { photoVocabulary } from './photo-description.rules.js';
import { brandNotFound } from '../common/parse.js';

const MAX_SIGNED_SECONDS = 7 * 24 * 60 * 60;
const SIGNING_MARGIN_SECONDS = 5;

function processingItem(
  fileId: string,
  fileName: string,
  revision: number,
  job?: Pick<IngestionJob, 'warning' | 'parseMetadata' | 'errorReason'> & {
    state: ProcessingState | null;
    step: IngestionJob['step'] | null;
  },
) {
  return {
    file_id: fileId,
    file_name: fileName,
    revision,
    state: job?.state ?? 'stored',
    step: job?.step ?? null,
    error_reason: job?.errorReason ?? null,
    page_count: job?.parseMetadata?.page_count ?? null,
    text_coverage: job?.parseMetadata?.text_coverage ?? null,
    warning: job?.warning ?? null,
  };
}

@Injectable()
export class IngestionService {
  constructor(
    private readonly sources: SourcesRepository,
    private readonly brands: BrandsRepository,
    private readonly jobs: IngestionRepository,
    private readonly operations: AiOperationsRepository,
    private readonly creator: AiOperationsService,
    private readonly storage: SourceStorageProvider,
    private readonly facts: FactsRepository,
    private readonly strategy: StrategyPackageRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onStored(file: SourceFile, revision: SourceRevision, tx: Transaction) {
    if (file.kind === 'font') return;
    const previous = file.currentRevision;
    if (previous !== null && previous > revision.revision) return;
    if (previous !== null && previous < revision.revision) {
      await this.facts.flagThroughSourceRevision(file.brandId, file.id, revision.revision - 1, tx);
      const oldJob = await this.jobs.getJob(file.brandId, file.id, previous, tx);
      if (oldJob) await this.discard(oldJob, tx);
    }
    const job = await this.jobs.getJob(file.brandId, file.id, revision.revision, tx);
    if (!job) await this.start(file, revision, null, tx);
  }

  async processing(brandId: string) {
    if (!(await this.brands.getById(brandId, brandId))) throw brandNotFound();
    const rows = await this.jobs.listProcessing(brandId);
    return {
      files: rows.flatMap((row) =>
        row.revision === null ? [] : [processingItem(row.fileId, row.fileName, row.revision, row)],
      ),
    };
  }

  async passages(brandId: string, fileId: string, revision: number) {
    if (!(await this.sources.getRevision(brandId, fileId, revision)))
      throw new ApiError(404, 'NOT_FOUND', 'File revision not found');
    const rows = await this.jobs.listPassages(brandId, fileId, revision);
    return {
      passages: rows.map(({ id, ordinal, text, locator, language, metadata }) => {
        if (!metadata) throw new Error('Passage is missing parse metadata');
        return {
          id,
          label: ordinal,
          text,
          location: locator,
          language,
          parser: metadata.parser,
          text_coverage: metadata.text_coverage,
        };
      }),
    };
  }

  async evidence(brandId: string, fileId: string, revision: number) {
    if (!(await this.sources.getRevision(brandId, fileId, revision)))
      throw new ApiError(404, 'NOT_FOUND', 'File revision not found');
    const rows = await this.jobs.listEvidence(brandId, fileId, revision);
    return { items: rows.map(serializeEvidence) };
  }

  async photoDescription(brandId: string, fileId: string, revision: number) {
    if (!(await this.sources.getRevision(brandId, fileId, revision)))
      throw new ApiError(404, 'NOT_FOUND', 'File revision not found');
    return { photo_description: await this.jobs.getPhotoDescription(brandId, fileId, revision) };
  }

  replaceText(brandId: string, fileId: string, revision: number, text: string) {
    return this.sources.transaction(async (tx) => {
      const { file, source, job } = await this.currentJob(brandId, fileId, revision, tx);
      if (file.kind === 'photo')
        throw new ApiError(
          409,
          'NOT_APPLICABLE_FOR_PHOTOS',
          'Upload a new photo to replace this revision.',
        );
      if (file.kind === 'font')
        throw new ApiError(409, 'NOT_APPLICABLE_FOR_FONTS', 'Font files are not analysed.');
      if (job?.replacementText === text) return processingItem(fileId, file.name, revision, job);
      if (job?.state === 'ready_for_review')
        await this.facts.flagThroughSourceRevision(brandId, fileId, revision, tx);
      const started = await this.start(file, source, text, tx, job);
      return processingItem(fileId, file.name, revision, started);
    });
  }

  retry(brandId: string, fileId: string, revision: number) {
    return this.sources.transaction(async (tx) => {
      const { file, source, job } = await this.currentJob(brandId, fileId, revision, tx);
      if (file.kind === 'photo' && job?.state !== 'failed')
        throw new ApiError(
          409,
          'NOT_APPLICABLE_FOR_PHOTOS',
          'Only failed photo descriptions can be retried.',
        );
      if (job?.state !== 'failed')
        throw new ApiError(409, 'INGESTION_NOT_FAILED', 'Only failed processing can be retried.');
      const started = await this.start(file, source, job.replacementText, tx, job);
      return processingItem(fileId, file.name, revision, started);
    });
  }

  private async currentJob(brandId: string, fileId: string, revision: number, tx: Transaction) {
    const file = await this.sources.lockFile(brandId, fileId, tx);
    const source = file && (await this.sources.getRevision(brandId, fileId, revision, tx));
    if (!file || !source) throw new ApiError(404, 'NOT_FOUND', 'File revision not found');
    if (file.archived)
      throw new ApiError(409, 'FILE_ARCHIVED', 'Restore this file before editing its processing.');
    if (source.processingState !== 'stored')
      throw new ApiError(
        409,
        'UPLOAD_PENDING',
        'Complete the upload before processing this revision.',
      );
    if (file.currentRevision !== revision)
      throw new ApiError(409, 'REVISION_CONFLICT', 'The current file revision has changed.');
    return { file, source, job: await this.jobs.getJob(brandId, fileId, revision, tx) };
  }

  private async discard(job: IngestionJob, tx: Transaction) {
    const operation = await this.operations.getForUpdate(job.brandId, job.operationId, tx);
    if (operation?.state === 'queued' || operation?.state === 'running') {
      await this.operations.transition(
        job.brandId,
        operation.id,
        operation.state,
        'cancelled',
        {},
        tx,
      );
    }
    await this.jobs.discard(job, tx);
  }

  private async start(
    file: SourceFile,
    source: SourceRevision,
    replacementText: string | null,
    tx: Transaction,
    job?: IngestionJob,
  ) {
    if (job) await this.discard(job, tx);
    const isPhoto = file.kind === 'photo';
    const text = isPhoto ? null : (replacementText ?? source.replacementText);
    const deadlineMs =
      text === null
        ? Math.min(
            this.config.OPERATION_DEADLINE_MS,
            (MAX_SIGNED_SECONDS - SIGNING_MARGIN_SECONDS) * 1000,
          )
        : this.config.OPERATION_DEADLINE_MS;
    const deadlineAt = new Date(Date.now() + deadlineMs);
    let input: IngestionParseDocumentInput | IngestionDescribePhotoInput;
    if (text !== null) {
      input = { source_revision_id: source.id, text };
    } else {
      if (!source.s3Key || !source.mimeType) throw new Error('Stored source is missing its file');
      // Keep the self-contained request identical on retries. The link covers the operation deadline.
      const expiry = Math.ceil(deadlineMs / 1000) + SIGNING_MARGIN_SECONDS;
      const stored = {
        source_revision_id: source.id,
        file_url: await this.storage.downloadUrl(source.s3Key, source.mimeType, expiry),
        file_name: source.originalFilename,
      };
      if (isPhoto) {
        if (source.mimeType !== 'image/jpeg' && source.mimeType !== 'image/png')
          throw new Error('Stored photo is missing a supported media type');
        const latest = await this.strategy.latestVersion(source.brandId, tx);
        input = { ...stored, media_type: source.mimeType, ...photoVocabulary(latest?.content) };
      } else {
        input = { ...stored, mime_type: source.mimeType };
      }
    }
    const operation = await this.creator.createInTransaction(
      source.brandId,
      {
        type: isPhoto ? describePhoto : parseDocument,
        requestId: randomUUID(),
        input: { ...input },
        dependsOn: [
          { record_type: 'source_revision', record_id: source.id, revision: source.revision },
        ],
        deadlineAt,
      },
      tx,
    );
    const step = isPhoto ? describePhotoStep : parseStep;
    await this.jobs.start(
      {
        brandId: source.brandId,
        fileId: source.fileId,
        revision: source.revision,
        operationId: operation.id,
        step,
        runNumber: (job?.runNumber ?? 0) + 1,
        replacementText,
      },
      tx,
    );
    return {
      state: 'stored',
      step,
      errorReason: null,
      parseMetadata: null,
      warning: null,
    } as const;
  }
}
