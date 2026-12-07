import type { ContentGenerateVisualDraftOutput } from '@elcode-org/contracts';
import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { DbExecutor, Transaction } from '../db/db.js';
import { aiOperations, aiProposals } from '../db/schema/ai-integration.js';
import { designVersions, postDesignRuns, postFinalApprovals } from '../db/schema/designs.js';
import { posts } from '../db/schema/posts.js';
import type { DesignVersion } from './designs.repository.js';
import { designAiTypes } from './design-ai.rules.js';
import type { GeneratedLayerRewrite } from './final-approval.rules.js';

@Injectable()
export class FinalApprovalRepository {
  async latest(brandId: string, postId: string, db: DbExecutor) {
    const [row] = await db
      .select({
        version_number: designVersions.number,
        caption_revision_id: designVersions.captionRevisionId,
        tags: postFinalApprovals.tags,
        approvedAt: postFinalApprovals.approvedAt,
      })
      .from(postFinalApprovals)
      .innerJoin(designVersions, eq(designVersions.id, postFinalApprovals.versionId))
      .where(and(eq(postFinalApprovals.brandId, brandId), eq(postFinalApprovals.postId, postId)))
      .orderBy(desc(postFinalApprovals.id))
      .limit(1);
    return (
      row && {
        version_number: row.version_number,
        caption_revision_id: row.caption_revision_id,
        tags: row.tags,
        approved_at: row.approvedAt.toISOString(),
      }
    );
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
