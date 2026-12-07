import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { CaptionsRepository } from '../content/captions.repository.js';
import { ContextBuilder } from '../context/context-builder.service.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { SourceStorageProvider } from '../sources/source-storage.provider.js';
import { fileAssetId, SourceFileDesignAssetResolver } from './design-asset-resolver.js';
import { designAssetIds } from './design-document.rules.js';
import { DesignsRepository } from './designs.repository.js';
import { DesignsService } from './designs.service.js';
import { FinalApprovalRepository } from './final-approval.repository.js';
import { changedDesignText } from './final-approval.rules.js';
import type { FinalApprovalBody } from './final-approval.schemas.js';

const blockerMessages = {
  NO_VERSION: 'Save a design version before approving this post.',
  UNSAVED_DESIGN_CHANGES: 'Save the latest design changes as a new version.',
  CAPTION_NOT_APPROVED: 'Approve the current caption first.',
  CAPTION_CHANGED: 'Check the design against the approved caption and save a new version.',
  RENDER_NOT_READY: 'The saved design must have a successful PNG export.',
  INELIGIBLE_SOURCE: 'A fact or file used by this post is no longer eligible for use in posts.',
};
type BlockerCode = keyof typeof blockerMessages;
const blocker = (code: BlockerCode) => ({ code, message: blockerMessages[code] });

type Review = Awaited<ReturnType<FinalApprovalService['readReview']>>;
const readOnly = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

@Injectable()
export class FinalApprovalService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly approvals: FinalApprovalRepository,
    private readonly captions: CaptionsRepository,
    private readonly designs: DesignsRepository,
    private readonly designService: DesignsService,
    private readonly context: ContextBuilder,
    private readonly assets: SourceFileDesignAssetResolver,
    private readonly storage: SourceStorageProvider,
  ) {}

  get(brandId: string, postId: string) {
    return this.db.transaction(async (tx) => {
      const review = await this.readReview(brandId, postId, tx, false);
      return this.present(review, await this.blockers(review, tx, false), tx);
    }, readOnly);
  }

  approve(brandId: string, postId: string, input: FinalApprovalBody) {
    return this.db.transaction(async (tx) => {
      const review = await this.readReview(brandId, postId, tx, true);
      const { version } = review;
      const blockers = await this.blockers(review, tx, true);
      const first = blockers[0];
      if (first) throw new ApiError(409, first.code, first.message);
      if (
        version?.number !== input.version_number ||
        version.captionRevisionId !== input.caption_revision_id.toLowerCase()
      )
        throw new ApiError(
          409,
          'REVISION_CONFLICT',
          'The design or caption changed after it was loaded.',
        );

      const result = await this.present(review, blockers, tx);
      const acknowledgements = new Set(input.acknowledged_layer_ids);
      if (result.candidate?.changed_text.some(({ layer_id }) => !acknowledgements.has(layer_id)))
        throw new ApiError(400, 'UNACKNOWLEDGED_LAYER', 'Check every added or edited text layer.');

      if (review.status === 'approved' && isDeepStrictEqual(review.approval.tags, input.tags))
        return result;

      const approvedAt = await this.approvals.append(version, input.tags, tx);
      return {
        ...result,
        status: 'approved' as const,
        approval: {
          version_number: version.number,
          caption_revision_id: version.captionRevisionId,
          tags: input.tags,
          approved_at: approvedAt.toISOString(),
        },
      };
    });
  }

  download(brandId: string, postId: string) {
    return this.db.transaction(async (tx) => {
      const { status, version } = await this.readReview(brandId, postId, tx, false);
      if (status !== 'approved' || version.render.state !== 'succeeded' || !version.render.s3Key)
        throw new ApiError(
          409,
          'FINAL_APPROVAL_REQUIRED',
          'Approve this post before downloading it.',
        );
      const file_name = `post-${version.postId}-v${String(version.number)}.png`;
      const download_url = await this.storage.downloadUrl(
        version.render.s3Key,
        'image/png',
        undefined,
        file_name,
      );
      return { download_url, file_name };
    }, readOnly);
  }

  private async readReview(brandId: string, postId: string, tx: Transaction, lockPost: boolean) {
    const post = lockPost
      ? await this.captions.lockPost(brandId, postId, tx)
      : await this.approvals.post(brandId, postId, tx);
    if (!post) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
    const draft = await this.designs.get(brandId, post.id, tx);
    const caption = await this.captions.currentCaption(brandId, post.id, tx);
    if (draft && post.state === 'approved' && caption?.approved) {
      const approval = await this.approvals.active(brandId, post.id, tx);
      if (approval) {
        const version = await this.designs.getVersion(draft, approval.version_number, tx);
        if (!version) throw new Error('Active approval is missing its design version');
        return {
          status: 'approved' as const,
          approval,
          version,
          draft,
          caption,
          brandId,
          postId: post.id,
        };
      }
    }
    const approval = await this.approvals.latest(brandId, post.id, tx);
    const version = draft && (await this.designs.latestVersion(draft, tx));
    return {
      status: approval ? ('cancelled' as const) : ('none' as const),
      approval,
      version,
      draft,
      caption,
      brandId,
      postId: post.id,
    };
  }

  private async blockers(review: Review, tx: Transaction, lockFiles: boolean) {
    const { version, draft, caption, brandId } = review;
    const codes: BlockerCode[] = [];
    if (!version) codes.push('NO_VERSION');
    if (version && !isDeepStrictEqual(draft?.document, version.document))
      codes.push('UNSAVED_DESIGN_CHANGES');
    if (!caption?.approved) codes.push('CAPTION_NOT_APPROVED');
    else if (version && caption.id !== version.captionRevisionId) codes.push('CAPTION_CHANGED');
    if (version && version.render.state !== 'succeeded') codes.push('RENDER_NOT_READY');

    const fileIds = version
      ? designAssetIds(version.document).filter((id) => fileAssetId.test(id))
      : [];
    const filesEligible = await this.assets.allowsFilesForPosts(brandId, fileIds, tx, lockFiles);
    const ineligibleFacts = await this.context.ineligibleStatements(
      brandId,
      version?.captionFactIds ?? (caption?.approved ? caption.factIds : []),
      tx,
    );
    if (!filesEligible || ineligibleFacts.length > 0) codes.push('INELIGIBLE_SOURCE');
    return codes.map(blocker);
  }

  private async present(review: Review, blockers: ReturnType<typeof blocker>[], tx: Transaction) {
    const { status, approval, version, brandId, postId } = review;
    const candidate = version
      ? {
          version_number: version.number,
          render: await this.designService.presentRender(version.render),
          caption: { revision_id: version.captionRevisionId, text: version.captionText },
          changed_text: changedDesignText(
            version.document,
            await this.approvals.generatedDocument(brandId, postId, tx),
            await this.approvals.generatedRewrites(brandId, postId, tx),
          ),
        }
      : null;
    return { status, approval: approval ?? null, candidate, blockers };
  }
}
