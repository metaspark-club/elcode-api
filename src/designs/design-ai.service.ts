import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AiOperationsRepository } from '../ai-integration/ai-operations.repository.js';
import type { AiOperation } from '../ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import { type Dependency, type Json, toJson } from '../ai-integration/input-hash.js';
import { InputSnapshotsRepository } from '../ai-integration/input-snapshots.repository.js';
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
import { designAiTypes, rewriteLayer } from './design-ai.rules.js';
import { SourceFileDesignAssetResolver } from './design-asset-resolver.js';
import { DesignRunsRepository } from './design-runs.repository.js';
import { DesignsRepository } from './designs.repository.js';
import type {
  designBackgroundBody,
  designCommentBody,
  designRemoveBackgroundBody,
  designRewriteBody,
} from './designs.schemas.js';
import { deadlineFromNow } from '../ai-integration/operation-deadline.js';

type Edit =
  | ({ kind: 'comment' } & z.infer<typeof designCommentBody>)
  | ({ kind: 'background' } & z.infer<typeof designBackgroundBody>)
  | ({ kind: 'remove_background' } & z.infer<typeof designRemoveBackgroundBody>)
  | ({ kind: 'rewrite' } & z.infer<typeof designRewriteBody>);
type Run = NonNullable<Awaited<ReturnType<DesignRunsRepository['byOperation']>>>;

const running = (state: AiOperation['state']) => state === 'queued' || state === 'running';
const postNotFound = () => new ApiError(404, 'NOT_FOUND', 'Post not found');

@Injectable()
export class DesignAiService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly posts: PostsRepository,
    private readonly captions: CaptionsRepository,
    private readonly designs: DesignsRepository,
    private readonly assets: SourceFileDesignAssetResolver,
    private readonly context: ContextBuilder,
    private readonly runs: DesignRunsRepository,
    private readonly creator: AiOperationsService,
    private readonly operations: AiOperationsRepository,
    private readonly proposals: ProposalsRepository,
    private readonly snapshots: InputSnapshotsRepository,
    private readonly diagnostics: OperationDiagnosticsRepository,
  ) {}

  async start(brandId: string, postId: string, edit: Edit) {
    const context = await this.context.build(brandId, postId);
    return this.db.transaction(async (tx) => {
      if (!(await this.captions.lockPost(brandId, postId, tx))) throw postNotFound();
      const draft = await this.designs.get(brandId, postId, tx);
      const post = await this.posts.get(brandId, postId, tx);
      if (!post) throw postNotFound();
      if (
        !draft ||
        draft.draftRevision !== edit.draft_revision ||
        post.brief.revision !== context.briefRevision
      )
        throw new ApiError(
          409,
          'REVISION_CONFLICT',
          'The draft or its brief has changed since it was loaded.',
        );
      const caption = await this.captions.currentCaption(brandId, postId, tx);
      if (!caption?.approved)
        throw new ApiError(
          409,
          'CAPTION_NOT_APPROVED',
          'Approve the current caption before requesting a design edit.',
        );
      const previous = (await this.runs.latest(brandId, postId, tx, 'all'))?.operation;
      if (previous && running(previous.state))
        throw new ApiError(
          409,
          'DESIGN_IN_PROGRESS',
          'An AI design request is already in progress.',
        );

      const { document } = draft;
      const common = { language: document.language, snapshot: context.snapshot };
      const sourcePins: Dependency[] = [];
      let input;
      switch (edit.kind) {
        case 'comment':
          // Keep the complete pinned design locally. The worker sends only the layer summary.
          input = {
            ...common,
            gate: 'canvas',
            remember_ticked: false,
            recent_diff: [],
            caption: caption.text,
            comment: edit.comment,
            design_document: document,
          };
          break;
        case 'background':
          // The AI service requires the document version to equal the design_revision pin.
          input = {
            ...common,
            design_document: { ...document, version: draft.draftRevision },
            constraint_text: edit.instruction,
          };
          break;
        case 'rewrite':
          input = {
            ...common,
            ...rewriteLayer(document, edit.layer_id),
            target_kind: 'layer',
            caption: caption.text,
            comment: edit.comment,
          };
          break;
        case 'remove_background': {
          const layer = document.layers.find(({ id }) => id === edit.layer_id);
          const assetId = layer?.type === 'image' ? layer.props.asset_id : undefined;
          const photo = assetId && (await this.assets.eligiblePhoto(brandId, assetId, tx));
          if (!assetId || !photo)
            throw new ApiError(
              400,
              'REMOVE_BACKGROUND_TARGET_INVALID',
              'Select an image layer with a stored photo eligible for posts.',
            );
          if (
            !context.dependsOn.some(
              (pin) => pin.record_type === 'source_revision' && pin.record_id === photo.revisionId,
            )
          )
            sourcePins.push({
              record_type: 'source_revision',
              record_id: photo.revisionId,
              revision: photo.revision,
            });
          input = {
            layer_id: edit.layer_id,
            asset_id: assetId,
            source_revision_id: photo.revisionId,
            language: document.language,
          };
          break;
        }
      }
      const operation = await this.creator.createInTransaction(
        brandId,
        {
          type: designAiTypes[edit.kind],
          requestId: randomUUID(),
          input: toJson(input),
          dependsOn: [
            ...context.dependsOn,
            ...sourcePins,
            { record_type: 'caption_revision', record_id: postId, revision: caption.revision },
            { record_type: 'design_revision', record_id: postId, revision: draft.draftRevision },
          ],
          deadlineAt: deadlineFromNow(this.config),
        },
        tx,
      );
      await this.runs.insert(
        { brandId, postId, operationId: operation.id, captionRevisionId: caption.id },
        tx,
      );
      return { run: this.summary(operation, edit.kind, draft.draftRevision, false, null) };
    });
  }

  get(brandId: string, postId: string) {
    return this.db.transaction(
      async (tx) => {
        if (!(await this.posts.get(brandId, postId, tx))) throw postNotFound();
        const latest = await this.runs.latest(brandId, postId, tx, 'edit');
        return { run: latest ? await this.present(latest.run, latest.operation, tx) : null };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  cancel(brandId: string, postId: string) {
    return this.db.transaction(async (tx) => {
      if (!(await this.captions.lockPost(brandId, postId, tx))) throw postNotFound();
      const latest = await this.runs.latest(brandId, postId, tx, 'edit');
      if (!latest) throw new ApiError(404, 'NOT_FOUND', 'Nothing to cancel');
      let operation = await this.operations.getForUpdate(brandId, latest.run.operationId, tx);
      if (!operation) throw new Error('A design run points at a missing operation');
      if (operation.state !== 'cancelled') {
        if (!running(operation.state))
          throw new ApiError(409, 'OPERATION_FINISHED', 'This request has already finished.');
        operation = await this.operations.transition(
          brandId,
          operation.id,
          operation.state,
          'cancelled',
          {},
          tx,
        );
      }
      return { run: await this.present(latest.run, operation, tx) };
    });
  }

  private async present(
    { brandId, postId, captionRevisionId }: Run,
    operation: AiOperation,
    tx: Transaction,
  ) {
    const kind = (Object.keys(designAiTypes) as Edit['kind'][]).find(
      (key) => designAiTypes[key] === operation.type,
    );
    if (!kind) throw new Error('A design edit run has an unexpected operation type');
    const snapshot = await this.snapshots.getById(brandId, operation.snapshotId, tx);
    const revision = snapshot?.dependsOn.find(
      ({ record_type, record_id }) => record_type === 'design_revision' && record_id === postId,
    )?.revision;
    if (revision === undefined) throw new Error('A design edit operation has no draft revision');
    const draft = await this.designs.get(brandId, postId, tx);
    const caption = await this.captions.currentCaption(brandId, postId, tx);
    let stale =
      draft?.draftRevision !== revision || caption?.id !== captionRevisionId || !caption.approved;
    if (kind === 'remove_background' && !stale) {
      const input = snapshot?.input;
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('A remove background operation has no photo reference');
      const photo =
        typeof input.asset_id === 'string' &&
        (await this.assets.eligiblePhoto(brandId, input.asset_id, tx, false));
      stale = !photo || photo.revisionId !== input.source_revision_id;
    }
    let result: Json = null;
    if (operation.state === 'succeeded') {
      const [proposal] = await this.proposals.listForOperation(brandId, operation.id, tx);
      stale ||= proposal?.state === 'stale';
      if (kind !== 'remove_background' || !stale) result = proposal?.output ?? null;
    } else if (kind === 'background' && operation.failureCode === 'ai_failed') {
      const rows = await this.diagnostics.listForOperation(brandId, operation.id, tx);
      const details = rows.at(-1)?.details;
      if (
        details &&
        typeof details === 'object' &&
        'code' in details &&
        details.code === 'needs_input'
      ) {
        const items = needsInputItems(details);
        result = {
          asset_ids: [],
          warnings: [],
          needs_input: items.length ? items : ['More information'],
        };
      }
    }
    return this.summary(operation, kind, revision, stale, result);
  }

  private summary(
    operation: AiOperation,
    kind: Edit['kind'],
    revision: number,
    stale: boolean,
    result: Json,
  ) {
    return {
      operation_id: operation.id,
      kind,
      state: operation.state,
      stage: operation.step,
      failure: operation.failureReason,
      draft_revision: revision,
      stale,
      result,
    };
  }
}
