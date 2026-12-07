import type { ContentGenerateVisualDraftOutput } from '@elcode-org/contracts';
import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, notExists } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { DbExecutor, Transaction } from '../db/db.js';
import { aiOperations, aiProposals } from '../db/schema/ai-integration.js';
import { postCaptionRevisions } from '../db/schema/captions.js';
import {
  designRenders,
  designs,
  designVersions,
  postDesignRuns,
  postFinalApprovals,
} from '../db/schema/designs.js';
import { posts } from '../db/schema/posts.js';
import type { DesignVersion } from './designs.repository.js';
import { designAiTypes } from './design-ai.rules.js';
import type { GeneratedLayerRewrite } from './final-approval.rules.js';

const approvalFields = {
  version_number: designVersions.number,
  caption_revision_id: designVersions.captionRevisionId,
  tags: postFinalApprovals.tags,
  approvedAt: postFinalApprovals.approvedAt,
};
type ApprovalRow = {
  version_number: number;
  caption_revision_id: string;
  tags: string[];
  approvedAt: Date;
};
const presentApproval = ({ approvedAt, ...row }: ApprovalRow) => ({
  ...row,
  approved_at: approvedAt.toISOString(),
});

@Injectable()
export class FinalApprovalRepository {
  async latest(brandId: string, postId: string, db: DbExecutor) {
    const [row] = await this.events(brandId, postId, db).limit(1);
    return row && presentApproval(row);
  }

  async history(brandId: string, postId: string, db: DbExecutor) {
    return (await this.events(brandId, postId, db)).map(presentApproval);
  }

  private events(brandId: string, postId: string, db: DbExecutor) {
    return db
      .select(approvalFields)
      .from(postFinalApprovals)
      .innerJoin(designVersions, eq(designVersions.id, postFinalApprovals.versionId))
      .where(and(eq(postFinalApprovals.brandId, brandId), eq(postFinalApprovals.postId, postId)))
      .orderBy(desc(postFinalApprovals.id));
  }

  async active(brandId: string, postId: string, db: DbExecutor) {
    const current = this.current(brandId, db);
    const [row] = await db
      .select({
        version_number: current.version_number,
        caption_revision_id: current.caption_revision_id,
        tags: current.tags,
        approvedAt: current.approvedAt,
      })
      .from(current)
      .where(eq(current.postId, postId));
    return row && presentApproval(row);
  }

  /** Only the latest approval can be active, and only while its exact design and caption match. */
  current(brandId: string, db: DbExecutor) {
    const newerApproval = alias(postFinalApprovals, 'newer_approval');
    const newerCaption = alias(postCaptionRevisions, 'newer_caption');
    return db
      .select({
        ...approvalFields,
        approvalId: postFinalApprovals.id,
        postId: postFinalApprovals.postId,
        brandId: postFinalApprovals.brandId,
        name: posts.name,
        briefRevision: posts.currentBriefRevision,
        document: designVersions.document,
        captionText: postCaptionRevisions.text,
        captionFactIds: postCaptionRevisions.factIds,
        s3Key: designRenders.s3Key,
        width: designRenders.width,
        height: designRenders.height,
      })
      .from(postFinalApprovals)
      .innerJoin(posts, eq(posts.id, postFinalApprovals.postId))
      .innerJoin(designVersions, eq(designVersions.id, postFinalApprovals.versionId))
      .innerJoin(designs, eq(designs.id, designVersions.designId))
      .innerJoin(designRenders, eq(designRenders.versionId, designVersions.id))
      .innerJoin(
        postCaptionRevisions,
        eq(postCaptionRevisions.id, designVersions.captionRevisionId),
      )
      .where(
        and(
          eq(postFinalApprovals.brandId, brandId),
          eq(posts.state, 'approved'),
          eq(designs.document, designVersions.document),
          eq(postCaptionRevisions.approved, true),
          eq(postCaptionRevisions.briefRevision, posts.currentBriefRevision),
          notExists(
            db
              .select({ id: newerApproval.id })
              .from(newerApproval)
              .where(
                and(
                  eq(newerApproval.brandId, postFinalApprovals.brandId),
                  eq(newerApproval.postId, postFinalApprovals.postId),
                  gt(newerApproval.id, postFinalApprovals.id),
                ),
              ),
          ),
          notExists(
            db
              .select({ id: newerCaption.id })
              .from(newerCaption)
              .where(
                and(
                  eq(newerCaption.postId, postCaptionRevisions.postId),
                  gt(newerCaption.revision, postCaptionRevisions.revision),
                ),
              ),
          ),
        ),
      )
      .as('current_approvals');
  }

  async append(
    version: Pick<DesignVersion, 'id' | 'brandId' | 'postId'>,
    tags: string[],
    tx: Transaction,
  ) {
    const { id: versionId, brandId, postId } = version;
    const [row] = await tx
      .insert(postFinalApprovals)
      .values({ brandId, postId, versionId, tags })
      .returning({ approvedAt: postFinalApprovals.approvedAt });
    if (!row) throw new Error('Final approval insert did not return a row');
    await tx
      .update(posts)
      .set({ state: 'approved' })
      .where(and(eq(posts.brandId, brandId), eq(posts.id, postId)));
    return row.approvedAt;
  }

  async post(brandId: string, postId: string, db: DbExecutor) {
    const [row] = await db
      .select({ id: posts.id, state: posts.state })
      .from(posts)
      .where(and(eq(posts.brandId, brandId), eq(posts.id, postId)));
    return row;
  }

  async generatedDocument(brandId: string, postId: string, db: DbExecutor) {
    const [row] = await db
      .select({ output: aiProposals.output })
      .from(postDesignRuns)
      .innerJoin(
        aiProposals,
        and(
          eq(aiProposals.brandId, postDesignRuns.brandId),
          eq(aiProposals.operationId, postDesignRuns.operationId),
        ),
      )
      .where(
        and(
          eq(postDesignRuns.brandId, brandId),
          eq(postDesignRuns.postId, postId),
          eq(aiProposals.state, 'applied'),
        ),
      )
      .orderBy(asc(postDesignRuns.id))
      .limit(1);
    // The worker validates the visual output before applying it as the initial design.
    const output = row?.output as unknown as ContentGenerateVisualDraftOutput | undefined;
    return output?.design_document;
  }

  async generatedRewrites(brandId: string, postId: string, db: DbExecutor) {
    const rows = await db
      .select({ output: aiProposals.output })
      .from(postDesignRuns)
      .innerJoin(
        aiOperations,
        and(
          eq(aiOperations.id, postDesignRuns.operationId),
          eq(aiOperations.brandId, postDesignRuns.brandId),
        ),
      )
      .innerJoin(
        aiProposals,
        and(
          eq(aiProposals.operationId, aiOperations.id),
          eq(aiProposals.brandId, aiOperations.brandId),
        ),
      )
      .where(
        and(
          eq(postDesignRuns.brandId, brandId),
          eq(postDesignRuns.postId, postId),
          eq(aiOperations.type, designAiTypes.rewrite),
          eq(aiOperations.state, 'succeeded'),
        ),
      );
    // Only the worker's validated projection is stored as a layer rewrite proposal.
    return rows.map(({ output }) => output as unknown as GeneratedLayerRewrite);
  }
}
