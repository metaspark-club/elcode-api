import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { isOperationOutput } from '@elcode-org/contracts';
import { PinoLogger } from 'nestjs-pino';
import type {
  ContentGenerateCaptionsOutput,
  ContentRewriteCaptionFieldOutput,
  OperationOutputs,
} from '@elcode-org/contracts';
import type { z } from 'zod';
import { AiOperationsRepository } from '../ai-integration/ai-operations.repository.js';
import type { AiOperation } from '../ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import { InputSnapshotsRepository } from '../ai-integration/input-snapshots.repository.js';
import { toJson } from '../ai-integration/input-hash.js';
import { OperationDiagnosticsRepository } from '../ai-integration/operation-diagnostics.repository.js';
import { ProposalsRepository } from '../ai-integration/proposals.repository.js';
import { ApiError } from '../common/errors/api.error.js';
import { RevisionConflictError } from '../common/errors/persistence.errors.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { ContextBuilder } from '../context/context-builder.service.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import {
  audienceOutsidePillar,
  candidateFacts,
  generateCaptions,
  optionFacts,
  replaceTarget,
  rewriteCaptionField,
  rewriteTarget,
} from './caption.rules.js';
import type {
  applyRewriteBody,
  generateCaptionsBody,
  rewriteCaptionBody,
  saveCaptionBody,
} from './captions.schemas.js';
import { CaptionsRepository } from './captions.repository.js';
import { PostsRepository } from './posts.repository.js';
import { PostsService } from './posts.service.js';
import { deadlineFromNow } from '../ai-integration/operation-deadline.js';

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const records = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const texts = (value: unknown) => (Array.isArray(value) ? value.map(text) : []);

const conflict = () =>
  new ApiError(409, 'REVISION_CONFLICT', 'The caption has changed since it was loaded.');
const briefChanged = () =>
  new ApiError(409, 'REVISION_CONFLICT', 'The brief has changed since it was loaded.');
const running = (state: string) => state === 'queued' || state === 'running';
const needsInputFailure = 'The AI needs more information before it can write this.';
const staleFailure =
  'The brief or facts changed while captions were being written. Write them again.';
const staleRewriteFailure =
  'The caption, brief or facts changed while the options were being written. Ask again.';

/** Fact IDs mapped to their statements, from an operation input's snapshot. */
function ledger(input: unknown) {
  return new Map(
    records(record(record(input).snapshot).fact_ledger).map((f) => [f.fact_id, text(f.statement)]),
  );
}

/** The service's output as the screens show it, with cited facts spelled out. */
export function presentResult(input: unknown, output: ContentGenerateCaptionsOutput) {
  const facts = ledger(input);
  const proposals = 'candidates' in output ? output : null;
  const audits = new Map(proposals?.audits.map((a) => [a.candidate, a.claims]));
  const scores = new Map(proposals?.scores.map((s) => [s.candidate, s.overall]));
  const rank: string[] = proposals?.rank ?? [];
  const candidates = (proposals?.candidates ?? [])
    .map((candidate) => {
      const id = candidate.angle_id;
      return {
        id,
        title: candidate.title,
        caption: candidate.caption,
        hashtags: candidate.hashtags,
        recommended: proposals?.recommended === id,
        voice_score: scores.get(id) ?? null,
        claims: (audits.get(id) ?? []).map((claim) => ({
          text: claim.span,
          support:
            'fact_id' in claim && typeof claim.fact_id === 'string'
              ? (facts.get(claim.fact_id) ?? null)
              : claim.verdict === 'supported'
                ? 'The price in your brief'
                : null,
        })),
      };
    })
    .sort((a, b) => rank.indexOf(a.id) - rank.indexOf(b.id));
  return {
    candidates,
    question: 'intent' in output ? output.intent.clarifying_question : null,
    needs_input: output.needs_input,
    warnings: output.warnings,
  };
}

/** Rewrite options as the screens show them, with the facts each one states. */
export function presentRewrite(input: unknown, output: ContentRewriteCaptionFieldOutput) {
  const facts = ledger(input);
  return {
    options: output.options.map((option, index) => ({
      text: option.text,
      why: option.why,
      facts: optionFacts(output, index).map((id) => facts.get(id) ?? id),
    })),
    needs_input: output.needs_input,
    warnings: output.warnings,
  };
}

type CaptionRow = NonNullable<Awaited<ReturnType<CaptionsRepository['latestCaption']>>>;

@Injectable()
export class CaptionsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly posts: PostsService,
    private readonly postsRepository: PostsRepository,
    private readonly context: ContextBuilder,
    private readonly creator: AiOperationsService,
    private readonly operations: AiOperationsRepository,
    private readonly snapshots: InputSnapshotsRepository,
    private readonly proposals: ProposalsRepository,
    private readonly diagnostics: OperationDiagnosticsRepository,
    private readonly repository: CaptionsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: PinoLogger,
  ) {}

  async get(brandId: string, postId: string) {
    const post = await this.posts.get(brandId, postId);
    const caption = await this.repository.currentCaption(brandId, postId);
    const run = await this.repository.latestRun(brandId, postId);
    const rewrite = await this.repository.latestRewrite(brandId, postId);
    return {
      post_state: post.state,
      brief_revision: post.brief.revision,
      generation: run ? await this.generation(brandId, run) : null,
      caption: caption
        ? {
            revision: caption.revision,
            brief_revision: caption.briefRevision,
            text: caption.text,
            approved: caption.approved,
            fact_ids: caption.factIds,
          }
        : null,
      rewrite: rewrite ? await this.rewrite(brandId, rewrite) : null,
    };
  }

  /** An operation's state with its accepted output, or why there is none. */
  private async outcome<T extends typeof generateCaptions | typeof rewriteCaptionField>(
    brandId: string,
    operationId: string,
    type: T,
  ) {
    const operation = await this.operations.getById(brandId, operationId);
    if (!operation) throw new Error('A caption request points at a missing operation');
    let output: { input: unknown; value: OperationOutputs[T] } | null = null;
    let stale = false;
    let needsInput: string[] = [];
    if (operation.state === 'succeeded') {
      const [proposal] = await this.proposals.listForOperation(brandId, operation.id);
      const snapshot = await this.snapshots.getById(brandId, operation.snapshotId);
      // Only a result the user may still act on is offered (D-39).
      // The output passed its operation schema before it was stored (D-47).
      if (proposal && (proposal.state === 'available' || proposal.state === 'applied')) {
        if (isOperationOutput(type, proposal.output))
          output = { input: snapshot?.input, value: proposal.output };
        else
          this.logger.error(
            { brand_id: brandId, operation_id: operationId },
            'Stored caption proposal does not match its operation output schema',
          );
      }
      stale = proposal?.state === 'stale';
    } else if (operation.state === 'failed' && operation.failureCode === 'ai_failed') {
      const rows = await this.diagnostics.listForOperation(brandId, operation.id, this.db);
      const details = record(rows.at(-1)?.details);
      if (details.code === 'needs_input') needsInput = texts(details.needs_input);
      if (details.code === 'needs_input' && needsInput.length === 0)
        needsInput = ['More information'];
    }
    return { operation, output, stale, needsInput };
  }

  private async generation(brandId: string, run: { operationId: string; briefRevision: number }) {
    const { operation, output, stale, needsInput } = await this.outcome(
      brandId,
      run.operationId,
      generateCaptions,
    );
    const result = output ? presentResult(output.input, output.value) : null;
    return {
      operation_id: operation.id,
      state: operation.state,
      brief_revision: run.briefRevision,
      failure: stale
        ? staleFailure
        : needsInput.length > 0
          ? needsInputFailure
          : operation.failureReason,
      result:
        result ?? (needsInput.length > 0 ? { ...emptyResult, needs_input: needsInput } : null),
    };
  }

  private async rewrite(
    brandId: string,
    row: NonNullable<Awaited<ReturnType<CaptionsRepository['latestRewrite']>>>,
  ) {
    const { operation, output, stale, needsInput } = await this.outcome(
      brandId,
      row.operationId,
      rewriteCaptionField,
    );
    const result = output ? presentRewrite(output.input, output.value) : null;
    return {
      id: row.id,
      operation_id: operation.id,
      state: operation.state,
      caption_revision: row.captionRevision,
      field_role: row.fieldRole,
      current_text: row.currentText,
      failure: stale
        ? staleRewriteFailure
        : needsInput.length > 0
          ? needsInputFailure
          : operation.failureReason,
      result:
        result ??
        (needsInput.length > 0 ? { options: [], warnings: [], needs_input: needsInput } : null),
    };
  }

  /** Sends the post's saved brief and context to the content service. */
  async generate(brandId: string, postId: string, body: z.infer<typeof generateCaptionsBody>) {
    const post = await this.posts.get(brandId, postId);
    if (post.brief.revision !== body.expected_brief_revision) throw briefChanged();
    if (!post.brief.complete)
      throw new ApiError(400, 'BRIEF_INCOMPLETE', 'Complete the brief before writing captions.');
    const context = await this.context.build(brandId, postId);
    if (context.briefRevision !== post.brief.revision) throw briefChanged();
    const { brief } = post;
    if (
      brief.pillar_id &&
      brief.segment_id &&
      audienceOutsidePillar(context.snapshot.fields, brief.pillar_id, brief.segment_id)
    )
      throw new ApiError(
        400,
        'AUDIENCE_NOT_IN_PILLAR',
        "This pillar is for other audience groups. Choose one of the pillar's audience groups or another pillar.",
      );
    const input = {
      language: brief.language,
      brief: {
        platform: brief.platform,
        format: brief.format,
        segment_id: brief.segment_id,
        pillar_id: brief.pillar_id,
        campaign_id: brief.campaign_id,
        objective_id: brief.objective_id,
        cta_id: brief.cta_id,
        ...(brief.prices.length > 0 ? { prices: brief.prices } : {}),
      },
      ...(body.instructions ? { revision_instructions: body.instructions } : {}),
      snapshot: context.snapshot,
    };
    await this.db.transaction(async (tx) => {
      await this.repository.lockPost(brandId, postId, tx);
      const locked = await this.postsRepository.get(brandId, postId, tx);
      if (locked?.brief.revision !== post.brief.revision) throw briefChanged();
      const last = await this.repository.latestRun(brandId, postId, tx);
      const previous = last && (await this.operations.getById(brandId, last.operationId, tx));
      if (previous && running(previous.state))
        throw new ApiError(409, 'CAPTIONS_IN_PROGRESS', 'Captions are already being written.');
      const operation = await this.creator.createInTransaction(
        brandId,
        {
          type: generateCaptions,
          requestId: randomUUID(),
          input: toJson(input),
          dependsOn: context.dependsOn,
          deadlineAt: deadlineFromNow(this.config),
        },
        tx,
      );
      await this.repository.insertRun(
        brandId,
        { postId, operationId: operation.id, briefRevision: brief.revision },
        tx,
      );
      // Asking for new captions cancels the approval (product §6).
      const caption = await this.repository.latestCaption(brandId, postId, tx);
      if (caption?.approved)
        await this.repository.append(
          brandId,
          postId,
          caption.revision,
          { ...captionData(caption), approved: false },
          tx,
        );
    });
    return this.get(brandId, postId);
  }

  /** Saves caption text; from a candidate it keeps that candidate's facts, else the last ones. */
  async save(brandId: string, postId: string, body: z.infer<typeof saveCaptionBody>) {
    const post = await this.posts.get(brandId, postId);
    const fromCandidate =
      body.candidate && (await this.candidateFacts(brandId, postId, body.candidate));
    await this.write(brandId, postId, body.expected_revision, async (current, tx) => {
      // The user chose this captions result (D-39).
      if (body.candidate) await this.markApplied(brandId, body.candidate.operation_id, tx);
      return {
        text: body.text,
        briefRevision: post.brief.revision,
        approved: false,
        factIds: fromCandidate ?? current?.factIds ?? [],
      };
    });
    return this.get(brandId, postId);
  }

  private async candidateFacts(
    brandId: string,
    postId: string,
    { operation_id, candidate_id }: { operation_id: string; candidate_id: string },
  ) {
    const notFound = () =>
      new ApiError(400, 'CANDIDATE_NOT_FOUND', 'That caption option is no longer available.');
    const run = await this.repository.latestRun(brandId, postId);
    if (run?.operationId !== operation_id) throw notFound();
    const { output } = await this.outcome(brandId, operation_id, generateCaptions);
    const facts = output && candidateFacts(output.value, candidate_id);
    if (!facts) throw notFound();
    return facts;
  }

  /**
   * Approves the exact saved text, when it was saved for the current brief and every fact it
   * states may still be used publicly. All three checks run under the post lock that a brief
   * save also takes, in the transaction that approves.
   */
  async approve(brandId: string, postId: string, expectedRevision: number) {
    await this.posts.get(brandId, postId);
    await this.write(brandId, postId, expectedRevision, async (caption, tx) => {
      if (!caption) throw conflict();
      const post = await this.postsRepository.get(brandId, postId, tx);
      if (caption.briefRevision !== post?.brief.revision)
        throw new ApiError(
          409,
          'BRIEF_CHANGED',
          'The brief changed after this caption was saved. Save the caption again, then approve it.',
        );
      const ineligible = await this.context.ineligibleStatements(brandId, caption.factIds, tx);
      if (ineligible.length > 0)
        throw new ApiError(
          409,
          'CLAIM_NOT_ELIGIBLE',
          `This caption states facts that can no longer be used in posts: ${ineligible
            .map((statement) => `“${statement}”`)
            .join(', ')}. Edit the caption, then approve it.`,
        );
      return caption.approved ? undefined : { ...captionData(caption), approved: true };
    });
    return this.get(brandId, postId);
  }

  /** Asks for three rewrites of one field of the saved caption (D-37). */
  async requestRewrite(brandId: string, postId: string, body: z.infer<typeof rewriteCaptionBody>) {
    const post = await this.posts.get(brandId, postId);
    const caption = await this.repository.latestCaption(brandId, postId);
    if (!caption)
      throw new ApiError(400, 'NO_CAPTION', 'Save a caption before asking for a rewrite.');
    if (caption.revision !== body.expected_revision) throw conflict();
    const target = rewriteTarget(caption.text, body.current_text);
    if ('error' in target)
      throw new ApiError(
        400,
        'REWRITE_TARGET_INVALID',
        target.error === 'missing'
          ? 'That text is not in the saved caption.'
          : 'That text appears more than once in the caption. Select a longer part.',
      );
    const context = await this.context.build(brandId, postId);
    const input = {
      target_kind: 'caption',
      field_role: body.field_role,
      current_text: body.current_text,
      max_chars: target.maxChars,
      comment: body.comment,
      caption: caption.text,
      language: post.brief.language,
      snapshot: context.snapshot,
    };
    await this.db.transaction(async (tx) => {
      await this.repository.lockPost(brandId, postId, tx);
      const current = await this.repository.latestCaption(brandId, postId, tx);
      if (current?.revision !== caption.revision) throw conflict();
      const last = await this.repository.latestRewrite(brandId, postId, tx);
      const previous = last && (await this.operations.getById(brandId, last.operationId, tx));
      if (previous && running(previous.state))
        throw new ApiError(409, 'REWRITE_IN_PROGRESS', 'Options are already being written.');
      const operation = await this.creator.createInTransaction(
        brandId,
        {
          type: rewriteCaptionField,
          requestId: randomUUID(),
          input: toJson(input),
          dependsOn: [
            ...context.dependsOn,
            { record_type: 'caption_revision', record_id: postId, revision: caption.revision },
          ],
          deadlineAt: deadlineFromNow(this.config),
        },
        tx,
      );
      await this.repository.insertRewrite(
        brandId,
        {
          postId,
          operationId: operation.id,
          captionRevision: caption.revision,
          fieldRole: body.field_role,
          currentText: body.current_text,
        },
        tx,
      );
    });
    return this.get(brandId, postId);
  }

  /** Puts one option in place of the rewritten text, as a new caption revision. */
  async applyRewrite(
    brandId: string,
    postId: string,
    rewriteId: string,
    body: z.infer<typeof applyRewriteBody>,
  ) {
    const post = await this.posts.get(brandId, postId);
    const rewrite = await this.repository.getRewrite(brandId, postId, rewriteId);
    if (!rewrite) throw new ApiError(404, 'NOT_FOUND', 'Rewrite not found');
    const { output, stale } = await this.outcome(brandId, rewrite.operationId, rewriteCaptionField);
    if (!output)
      throw new ApiError(
        409,
        'REWRITE_NOT_AVAILABLE',
        stale ? staleRewriteFailure : 'These options are not ready.',
      );
    const option = output.value.options[body.option];
    if (!option) throw new ApiError(400, 'BAD_REQUEST', 'Invalid option');
    if (rewrite.captionRevision !== body.expected_revision) throw conflict();
    await this.write(brandId, postId, body.expected_revision, async (current, tx) => {
      if (!current) throw conflict();
      // The user chose this rewrite's options (D-39).
      await this.markApplied(brandId, rewrite.operationId, tx);
      return {
        text: replaceTarget(current.text, rewrite.currentText, option.text.trim()),
        briefRevision: post.brief.revision,
        approved: false,
        factIds: [...new Set([...current.factIds, ...optionFacts(output.value, body.option)])],
      };
    });
    return this.get(brandId, postId);
  }

  cancelCaptions(brandId: string, postId: string) {
    return this.cancel(brandId, postId, (tx) => this.repository.latestRun(brandId, postId, tx));
  }

  cancelRewrite(brandId: string, postId: string, rewriteId: string) {
    return this.cancel(brandId, postId, (tx) =>
      this.repository.getRewrite(brandId, postId, rewriteId, tx),
    );
  }

  /** Cancels a queued or running request (D-18); the worker drops its late result. */
  private async cancel(
    brandId: string,
    postId: string,
    find: (tx: Transaction) => Promise<{ operationId: string } | undefined>,
  ) {
    await this.posts.get(brandId, postId);
    await this.db.transaction(async (tx) => {
      const row = await find(tx);
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'Nothing to cancel');
      const operation: AiOperation | undefined = await this.operations.getForUpdate(
        brandId,
        row.operationId,
        tx,
      );
      if (!operation) throw new Error('A caption request points at a missing operation');
      if (operation.state === 'cancelled') return;
      if (!running(operation.state))
        throw new ApiError(409, 'OPERATION_FINISHED', 'This request has already finished.');
      await this.operations.transition(brandId, operation.id, operation.state, 'cancelled', {}, tx);
    });
    return this.get(brandId, postId);
  }

  /**
   * Records that the user acted on an operation's proposal (D-39): `available` becomes
   * `applied`, and one already applied stays so (another candidate of the same result).
   */
  private async markApplied(brandId: string, operationId: string, tx: Transaction) {
    const [proposal] = await this.proposals.listForOperation(brandId, operationId, tx);
    if (proposal?.state === 'applied') return;
    // Callers have already refused a missing or stale proposal, and nothing else moves one.
    if (proposal?.state !== 'available') throw new Error('A caption proposal is not available');
    await this.proposals.transition(brandId, proposal.id, 'available', 'applied', tx);
  }

  /**
   * Appends a revision built from the latest one, when it is still `expectedRevision`. `next`
   * runs under the post lock, in the same transaction; it returns nothing to append nothing.
   */
  private async write(
    brandId: string,
    postId: string,
    expectedRevision: number,
    next: (
      current: CaptionRow | undefined,
      tx: Transaction,
    ) => Promise<ReturnType<typeof captionData> | undefined>,
  ) {
    try {
      await this.db.transaction(async (tx) => {
        await this.repository.lockPost(brandId, postId, tx);
        const current = await this.repository.latestCaption(brandId, postId, tx);
        if ((current?.revision ?? 0) !== expectedRevision) throw new RevisionConflictError();
        const data = await next(current, tx);
        if (data) await this.repository.append(brandId, postId, expectedRevision, data, tx);
      });
    } catch (error) {
      if (error instanceof RevisionConflictError) throw conflict();
      throw error;
    }
  }
}

const emptyResult = { candidates: [], question: null, needs_input: [], warnings: [] };

function captionData(caption: CaptionRow) {
  return {
    text: caption.text,
    briefRevision: caption.briefRevision,
    approved: caption.approved,
    factIds: caption.factIds,
  };
}
