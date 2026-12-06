import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AiOperationsRepository } from '../ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import { InputSnapshotsRepository } from '../ai-integration/input-snapshots.repository.js';
import type { Json } from '../ai-integration/input-hash.js';
import { ProposalsRepository } from '../ai-integration/proposals.repository.js';
import { ApiError } from '../common/errors/api.error.js';
import { RevisionConflictError } from '../common/errors/persistence.errors.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { ContextBuilder } from '../context/context-builder.service.js';
import { DATABASE } from '../db/db.js';
import type { Db } from '../db/db.js';
import { generateCaptions } from './caption.rules.js';
import type { generateCaptionsBody, saveCaptionBody } from './captions.schemas.js';
import { CaptionsRepository } from './captions.repository.js';
import { PostsRepository } from './posts.repository.js';
import { PostsService } from './posts.service.js';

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

/** The service's output as the screens show it, with cited facts spelled out. */
export function presentResult(input: unknown, output: unknown) {
  const body = record(output);
  const facts = new Map(
    records(record(record(input).snapshot).fact_ledger).map((f) => [f.fact_id, text(f.statement)]),
  );
  const audits = new Map(records(body.audits).map((a) => [a.candidate, records(a.claims)]));
  const scores = new Map(records(body.scores).map((s) => [s.candidate, s.overall]));
  const rank = texts(body.rank);
  const candidates = records(body.candidates)
    .map((candidate) => {
      const id = text(candidate.angle_id);
      const score = scores.get(id);
      return {
        id,
        title: text(candidate.title),
        caption: text(candidate.caption),
        hashtags: texts(candidate.hashtags),
        recommended: body.recommended === id,
        voice_score: typeof score === 'number' ? score : null,
        claims: (audits.get(id) ?? []).map((claim) => ({
          text: text(claim.span),
          support:
            typeof claim.fact_id === 'string'
              ? (facts.get(claim.fact_id) ?? null)
              : claim.verdict === 'supported'
                ? 'The price in your brief'
                : null,
        })),
      };
    })
    .sort((a, b) => rank.indexOf(a.id) - rank.indexOf(b.id));
  const question = record(body.intent).clarifying_question;
  return {
    candidates,
    question: typeof question === 'string' ? question : null,
    needs_input: texts(body.needs_input),
    warnings: texts(body.warnings),
  };
}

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
    private readonly repository: CaptionsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async get(brandId: string, postId: string) {
    const post = await this.posts.get(brandId, postId);
    const caption = await this.repository.latestCaption(brandId, postId);
    const run = await this.repository.latestRun(brandId, postId);
    return {
      post_state: post.state,
      brief_revision: post.brief.revision,
      generation: run ? await this.generation(brandId, run) : null,
      caption: caption
        ? {
            revision: caption.revision,
            brief_revision: caption.briefRevision,
            text: caption.text,
            approved: caption.approved && caption.briefRevision === post.brief.revision,
          }
        : null,
    };
  }

  private async generation(brandId: string, run: { operationId: string; briefRevision: number }) {
    const operation = await this.operations.getById(brandId, run.operationId);
    if (!operation) throw new Error('A caption run points at a missing operation');
    let result = null;
    let stale = false;
    if (operation.state === 'succeeded') {
      const [proposal] = await this.proposals.listForOperation(brandId, operation.id);
      const snapshot = await this.snapshots.getById(brandId, operation.snapshotId);
      if (proposal && proposal.state !== 'stale')
        result = presentResult(snapshot?.input, proposal.output);
      stale = proposal?.state === 'stale';
    }
    return {
      operation_id: operation.id,
      state: operation.state,
      brief_revision: run.briefRevision,
      failure: stale
        ? 'The brief or facts changed while captions were being written. Write them again.'
        : operation.failureReason,
      result,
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
          input: JSON.parse(JSON.stringify(input)) as Json,
          dependsOn: context.dependsOn,
          deadlineAt: new Date(Date.now() + this.config.OPERATION_DEADLINE_MS),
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
          { text: caption.text, briefRevision: caption.briefRevision, approved: false },
          tx,
        );
    });
    return this.get(brandId, postId);
  }

  async save(brandId: string, postId: string, body: z.infer<typeof saveCaptionBody>) {
    const post = await this.posts.get(brandId, postId);
    await this.write(brandId, postId, body.expected_revision, {
      text: body.text,
      briefRevision: post.brief.revision,
      approved: false,
    });
    return this.get(brandId, postId);
  }

  /** Approves the exact saved text. */
  async approve(brandId: string, postId: string, expectedRevision: number) {
    const post = await this.posts.get(brandId, postId);
    const caption = await this.repository.latestCaption(brandId, postId);
    if (!caption || caption.revision !== expectedRevision) throw conflict();
    if (caption.briefRevision !== post.brief.revision)
      throw new ApiError(
        409,
        'BRIEF_CHANGED',
        'The brief changed after this caption was saved. Save the caption again, then approve it.',
      );
    if (!caption.approved)
      await this.write(brandId, postId, expectedRevision, {
        text: caption.text,
        briefRevision: caption.briefRevision,
        approved: true,
      });
    return this.get(brandId, postId);
  }

  private async write(
    brandId: string,
    postId: string,
    expectedRevision: number,
    data: { text: string; briefRevision: number; approved: boolean },
  ) {
    try {
      await this.db.transaction((tx) =>
        this.repository.append(brandId, postId, expectedRevision, data, tx),
      );
    } catch (error) {
      if (error instanceof RevisionConflictError) throw conflict();
      throw error;
    }
  }
}
