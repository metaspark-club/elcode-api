import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ContentGenerateVisualDraftOutput } from '@elcode-org/contracts';
import { AiOperationsRepository } from '../ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import type { Dependency, Json } from '../ai-integration/input-hash.js';
import { OperationDiagnosticsRepository } from '../ai-integration/operation-diagnostics.repository.js';
import { ProposalsRepository } from '../ai-integration/proposals.repository.js';
import { needsInputItems } from '../ai-integration/worker/needs-input.js';
import { ApiError } from '../common/errors/api.error.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { CaptionsRepository } from '../content/captions.repository.js';
import { PostsRepository } from '../content/posts.repository.js';
import { ContextBuilder } from '../context/context-builder.service.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { SourceFileDesignAssetResolver } from './design-asset-resolver.js';
import { DesignRunsRepository } from './design-runs.repository.js';
import type { GenerateVisualBody } from './designs.schemas.js';
import { visualDraftInput } from './visual-draft-input.js';
import { generateVisualDraft } from './visual-draft.rules.js';

const running = (state: string) => state === 'queued' || state === 'running';
const approvalRequired = () =>
  new ApiError(
    409,
    'CAPTION_NOT_APPROVED',
    'Approve the current caption before generating a design.',
  );
const postNotFound = () => new ApiError(404, 'NOT_FOUND', 'Post not found');

@Injectable()
export class DesignGenerationService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly posts: PostsRepository,
    private readonly captions: CaptionsRepository,
    private readonly context: ContextBuilder,
    private readonly assets: SourceFileDesignAssetResolver,
    private readonly runs: DesignRunsRepository,
    private readonly creator: AiOperationsService,
    private readonly operations: AiOperationsRepository,
    private readonly proposals: ProposalsRepository,
    private readonly diagnostics: OperationDiagnosticsRepository,
  ) {}

  async generate(brandId: string, postId: string, body: GenerateVisualBody) {
    if (!(await this.posts.get(brandId, postId))) throw postNotFound();
    if (!(await this.captions.currentCaption(brandId, postId))?.approved) throw approvalRequired();
    const context = await this.context.build(brandId, postId);
    return this.db.transaction(async (tx) => {
      if (!(await this.captions.lockPost(brandId, postId, tx))) throw postNotFound();
      const post = await this.posts.get(brandId, postId, tx);
      const caption = await this.captions.currentCaption(brandId, postId, tx);
      if (!post || !caption?.approved) throw approvalRequired();
      if (context.briefRevision !== post.brief.revision)
        throw new ApiError(409, 'REVISION_CONFLICT', 'The brief has changed since it was loaded.');
      const run = await this.runs.latest(brandId, postId, tx);
      const previous = run && (await this.operations.getById(brandId, run.operationId, tx));
      if (previous && running(previous.state))
        throw new ApiError(409, 'DESIGN_IN_PROGRESS', 'A design is already being generated.');
      if (!(await this.assets.allowsFilesForPosts(brandId, body.selected_asset_ids, tx)))
        throw new ApiError(
          400,
          'INVALID_DESIGN_ASSET',
          'A selected asset is unavailable for posts.',
        );

      const input = visualDraftInput(postId, post.brief, caption, context, body);
      const captionPin: Dependency = {
        record_type: 'caption_revision',
        record_id: postId,
        revision: caption.revision,
      };
      const operation = await this.creator.createInTransaction(
        brandId,
        {
          type: generateVisualDraft,
          requestId: randomUUID(),
          input: JSON.parse(JSON.stringify(input)) as Json,
          dependsOn: [...context.dependsOn, captionPin],
          deadlineAt: new Date(Date.now() + this.config.OPERATION_DEADLINE_MS),
        },
        tx,
      );
      await this.runs.insert(
        { brandId, postId, operationId: operation.id, captionRevisionId: caption.id },
        tx,
      );
      return { generation: await this.present(brandId, operation.id, tx) };
    });
  }

  get(brandId: string, postId: string) {
    return this.db.transaction(
      async (tx) => {
        if (!(await this.posts.get(brandId, postId, tx))) throw postNotFound();
        const run = await this.runs.latest(brandId, postId, tx);
        return { generation: run ? await this.present(brandId, run.operationId, tx) : null };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  cancel(brandId: string, postId: string) {
    return this.db.transaction(async (tx) => {
      if (!(await this.captions.lockPost(brandId, postId, tx))) throw postNotFound();
      const run = await this.runs.latest(brandId, postId, tx);
      if (!run) throw new ApiError(404, 'NOT_FOUND', 'Nothing to cancel');
      const operation = await this.operations.getForUpdate(brandId, run.operationId, tx);
      if (!operation) throw new Error('A design generation points at a missing operation');
      if (operation.state !== 'cancelled') {
        if (!running(operation.state))
          throw new ApiError(409, 'OPERATION_FINISHED', 'This request has already finished.');
        await this.operations.transition(
          brandId,
          operation.id,
          operation.state,
          'cancelled',
          {},
          tx,
        );
      }
      return { generation: await this.present(brandId, operation.id, tx) };
    });
  }

  private async present(brandId: string, operationId: string, tx: Transaction) {
    const operation = await this.operations.getById(brandId, operationId, tx);
    if (!operation) throw new Error('A design generation points at a missing operation');

    let result = null;
    let failure = operation.failureReason;
    let proposalState = null;
    if (operation.state === 'succeeded') {
      const [proposal] = await this.proposals.listForOperation(brandId, operationId, tx);
      proposalState = proposal?.state ?? null;
      if (proposal?.state === 'available' || proposal?.state === 'applied') {
        const output = proposal.output as unknown as ContentGenerateVisualDraftOutput;
        result = {
          warnings: output.warnings,
          needs_input: output.needs_input,
          background_candidates: output.background_candidates,
          poster_copy: output.poster_copy,
        };
      } else if (proposal?.state === 'stale') {
        failure = 'The caption, brief or context changed while the design was being generated.';
      }
    } else if (operation.state === 'failed' && operation.failureCode === 'ai_failed') {
      const rows = await this.diagnostics.listForOperation(brandId, operationId, tx);
      const details = rows.at(-1)?.details;
      if (
        details &&
        typeof details === 'object' &&
        'code' in details &&
        details.code === 'needs_input'
      ) {
        const items = needsInputItems(details);
        result = {
          warnings: [],
          needs_input: items.length > 0 ? items : ['More information'],
          background_candidates: [],
          poster_copy: null,
        };
        failure = 'The AI needs more information before it can generate this design.';
      }
    }
    return {
      operation_id: operation.id,
      state: operation.state,
      stage: operation.step,
      failure,
      proposal_state: proposalState,
      result,
    };
  }
}
