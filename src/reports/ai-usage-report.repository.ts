import { and, asc, eq, gte, lt, or, sql } from 'drizzle-orm';
import { union } from 'drizzle-orm/pg-core';
import type { DbExecutor } from '../db/db.js';
import { aiOperations } from '../db/schema/ai-integration.js';
import { brands } from '../db/schema/brands.js';
import { postCaptionRewrites, postCaptionRuns } from '../db/schema/captions.js';
import { postDesignRuns } from '../db/schema/designs.js';
import type { ReportedOperation } from './ai-usage-report.js';

export interface ReportFilter {
  postId?: string;
  /** Operations created at or after this time. */
  from?: Date;
  /** Operations created before this time. */
  to?: Date;
}

/** Read-only queries behind `pnpm report:ai-usage` (D-49). Every query is scoped to one brand. */
export class AiUsageReportRepository {
  constructor(private readonly db: DbExecutor) {}

  /** A brand by ID or slug. */
  async findBrand(reference: string) {
    const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference);
    const [brand] = await this.db
      .select({ id: brands.id, slug: brands.slug, name: brands.name })
      .from(brands)
      .where(
        isId
          ? or(eq(brands.id, reference), eq(brands.slug, reference))
          : eq(brands.slug, reference),
      );
    return brand;
  }

  /** The brand's operations, each with the post it was run for (captions, rewrites, designs). */
  async listOperations(brandId: string, filter: ReportFilter): Promise<ReportedOperation[]> {
    const links = union(
      this.db
        .select({ operationId: postCaptionRuns.operationId, postId: postCaptionRuns.postId })
        .from(postCaptionRuns)
        .where(eq(postCaptionRuns.brandId, brandId)),
      this.db
        .select({
          operationId: postCaptionRewrites.operationId,
          postId: postCaptionRewrites.postId,
        })
        .from(postCaptionRewrites)
        .where(eq(postCaptionRewrites.brandId, brandId)),
      this.db
        .select({ operationId: postDesignRuns.operationId, postId: postDesignRuns.postId })
        .from(postDesignRuns)
        .where(eq(postDesignRuns.brandId, brandId)),
    ).as('post_links');
    const rows = await this.db
      .select({ operation: aiOperations, postId: sql<string | null>`${links.postId}` })
      .from(aiOperations)
      .leftJoin(links, eq(links.operationId, aiOperations.id))
      .where(
        and(
          eq(aiOperations.brandId, brandId),
          filter.postId ? eq(links.postId, filter.postId) : undefined,
          filter.from ? gte(aiOperations.createdAt, filter.from) : undefined,
          filter.to ? lt(aiOperations.createdAt, filter.to) : undefined,
        ),
      )
      .orderBy(asc(aiOperations.createdAt), asc(aiOperations.id));
    return rows;
  }
}
