import { randomUUID } from 'node:crypto';
import type {
  IngestionClassifySourceInput,
  IngestionExtractEvidenceInput,
  IngestionScreenPassagesInput,
  Provenance,
} from '@elcode-org/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import type { Dependency } from '../ai-integration/input-hash.js';
import { OperationDiagnosticsRepository } from '../ai-integration/operation-diagnostics.repository.js';
import { diagnosticOutput } from '../ai-integration/worker/operation-contract.js';
import type { IngestionResult } from './ingestion-operation.handler.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import type { Transaction } from '../db/db.js';
import { classifySample } from './classify-sample.js';
import { classifiedState, evidenceIssue, normalizeQuote, passageLabel } from './evidence.rules.js';
import { IngestionRepository } from './ingestion.repository.js';
import type { IngestionJob, NewEvidence, SourcePassage } from './ingestion.repository.js';
import {
  classifySource,
  classifyStep,
  describePhoto,
  extractEvidence,
  extractStep,
  parseDocument,
  parsedState,
  screenPassages,
  screenStep,
} from './ingestion.rules.js';
import { deadlineFromNow } from '../ai-integration/operation-deadline.js';

function labelledPassage({ ordinal, text }: Pick<SourcePassage, 'ordinal' | 'text'>) {
  return { label: passageLabel(ordinal), text };
}

function extractionPassage(passage: SourcePassage) {
  const { page, page_end: end, paragraph, table } = passage.locator;
  const location = [
    page == null
      ? null
      : end != null && end !== page
        ? `Pages ${String(page)}–${String(end)}`
        : `Page ${String(page)}`,
    paragraph == null ? null : `Paragraph ${String(paragraph)}`,
    table == null ? null : `Table ${String(table)}`,
  ].filter(Boolean);
  return { ...labelledPassage(passage), locator: location.join(', ') };
}

// The repository queries enforce the batch sizes; the wire schema checks them again before submission.
type PassageInput<T, P = ReturnType<typeof labelledPassage>> = Omit<T, 'passages'> & {
  passages: P[];
};
type NextOperation =
  | {
      type: typeof screenPassages;
      step: typeof screenStep;
      input: PassageInput<IngestionScreenPassagesInput>;
    }
  | {
      type: typeof classifySource;
      step: typeof classifyStep;
      input: PassageInput<IngestionClassifySourceInput>;
    }
  | {
      type: typeof extractEvidence;
      step: typeof extractStep;
      input: PassageInput<IngestionExtractEvidenceInput, ReturnType<typeof extractionPassage>>;
    };

@Injectable()
export class IngestionProgressService {
  constructor(
    private readonly jobs: IngestionRepository,
    private readonly creator: AiOperationsService,
    private readonly diagnostics: OperationDiagnosticsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async apply(
    job: IngestionJob & { fileName: string },
    pin: Dependency,
    result: IngestionResult,
    provenance: Provenance,
    tx: Transaction,
  ) {
    if (result.type === parseDocument) {
      const outcome = parsedState(result.output, {
        maxPages: this.config.INGESTION_MAX_PAGES,
        minTextCoverage: this.config.INGESTION_MIN_TEXT_COVERAGE,
      });
      const output =
        outcome.state === 'needs_replacement_text'
          ? { ...result.output, passages: [] }
          : result.output;
      await this.jobs.saveParse(job, output, provenance, outcome, tx);
      if (outcome.state === 'analysing') await this.queueScreen(job, pin, tx);
      return;
    }
    await this.jobs.saveStepResult(job, provenance, tx);
    switch (result.type) {
      case describePhoto:
        await this.jobs.savePhotoDescription(job, result.output, tx);
        await this.jobs.finish(
          job.brandId,
          job.operationId,
          { state: 'ready_for_review', errorReason: null },
          tx,
        );
        return;
      case screenPassages: {
        for (const instructionLike of [true, false]) {
          const ordinals = result.output.results
            .filter((item) => item.instruction_like === instructionLike)
            .map(({ passage }) => Number(passage.slice(1)));
          await this.jobs.setScreening(job, ordinals, instructionLike, tx);
        }
        if (await this.queueScreen(job, pin, tx)) return;
        const maxCharacters = this.config.INGESTION_CLASSIFY_MAX_CHARACTERS;
        const clean = await this.jobs.classifyPassages(
          job,
          this.config.INGESTION_CLASSIFY_MAX_PASSAGES,
          maxCharacters,
          tx,
        );
        if (clean.length === 0) {
          await this.jobs.finish(
            job.brandId,
            job.operationId,
            {
              state: 'needs_replacement_text',
              errorReason: 'No passages passed screening. Paste replacement text to continue.',
            },
            tx,
          );
          return;
        }
        const headings = await this.jobs.classifyHeadings(job, maxCharacters, tx);
        await this.queue(
          job,
          pin,
          {
            type: classifySource,
            step: classifyStep,
            input: {
              upload_slot: null,
              file_name: job.fileName,
              page_count: job.parseMetadata?.page_count || null,
              ...classifySample(clean.map(labelledPassage), headings, maxCharacters),
            },
          },
          tx,
        );
        return;
      }
      case classifySource: {
        await this.jobs.saveClassification(job, result.output, tx);
        const outcome = classifiedState(result.output);
        if (outcome.state !== 'analysing') {
          await this.jobs.finish(job.brandId, job.operationId, outcome, tx);
          return;
        }
        await this.queueExtraction(
          job,
          pin,
          0,
          result.output.section_hints.map(({ field_prefix }) => field_prefix),
          tx,
        );
        return;
      }
      case extractEvidence:
        await this.saveExtraction(job, pin, result, tx);
    }
  }

  private async saveExtraction(
    job: IngestionJob,
    pin: Dependency,
    result: Extract<IngestionResult, { type: typeof extractEvidence }>,
    tx: Transaction,
  ) {
    const ordinals = result.input.passages.map(({ label }) => Number(label.slice(1)));
    const rows = await this.jobs.extractionPassages(job, ordinals, tx);
    const byLabel = new Map(rows.map((row) => [passageLabel(row.ordinal), row]));
    const items: NewEvidence[] = [];
    const dropped = [...result.dropped];
    for (const item of result.items) {
      const passage = byLabel.get(item.passage);
      const reason = evidenceIssue(item, passage);
      if (reason || !passage) {
        dropped.push({ reason: reason ?? 'missing_passage', item: diagnosticOutput(item) });
        continue;
      }
      items.push({
        passageOrdinal: passage.ordinal,
        statement: item.text,
        quote: normalizeQuote(item.quote),
        type: item.type,
        supportLevel: item.support_level,
        condition: item.condition,
        validFrom: item.valid_from,
        validTo: item.valid_to,
        entities: item.entities,
        fieldHints: item.field_hints,
        sensitivity: item.sensitivity,
        confidence: item.confidence,
      });
    }
    await this.jobs.saveEvidence(job, items, tx);
    if (result.serviceDropped > 0 || dropped.length > 0)
      await this.diagnostics.insert(
        job.brandId,
        {
          operationId: job.operationId,
          kind: 'dropped_evidence',
          details: {
            service_dropped_items: result.serviceDropped,
            api_dropped_items: dropped.length,
            items: dropped.map(({ reason, item }) => ({ reason, item })),
          },
        },
        tx,
      );
    await this.queueExtraction(
      job,
      pin,
      Math.max(...ordinals),
      result.input.section_hints ?? [],
      tx,
    );
  }

  private async queueScreen(job: IngestionJob, pin: Dependency, tx: Transaction) {
    const passages = await this.jobs.unscreenedPassages(job, tx);
    if (passages.length === 0) return false;
    await this.queue(
      job,
      pin,
      {
        type: screenPassages,
        step: screenStep,
        input: { passages: passages.map(labelledPassage) },
      },
      tx,
    );
    return true;
  }

  private async queueExtraction(
    job: IngestionJob,
    pin: Dependency,
    after: number,
    hints: string[],
    tx: Transaction,
  ) {
    const passages = await this.jobs.nextExtractionBatch(job, after, tx);
    if (passages.length === 0) {
      await this.jobs.finish(
        job.brandId,
        job.operationId,
        { state: 'ready_for_review', errorReason: null },
        tx,
      );
      return;
    }
    await this.queue(
      job,
      pin,
      {
        type: extractEvidence,
        step: extractStep,
        input: { passages: passages.map(extractionPassage), section_hints: hints },
      },
      tx,
    );
  }

  private async queue(job: IngestionJob, pin: Dependency, next: NextOperation, tx: Transaction) {
    const operation = await this.creator.createInTransaction(
      job.brandId,
      {
        type: next.type,
        input: { ...next.input },
        requestId: randomUUID(),
        dependsOn: [pin],
        deadlineAt: deadlineFromNow(this.config),
      },
      tx,
    );
    await this.jobs.advance(job, operation.id, next.step, tx);
  }
}
