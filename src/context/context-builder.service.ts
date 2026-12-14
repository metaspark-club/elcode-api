import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { validate } from '@elcode-org/contracts';
import { PinoLogger } from 'nestjs-pino';
import { ApiError } from '../common/errors/api.error.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { DbExecutor } from '../db/db.js';
import { PostsRepository } from '../content/posts.repository.js';
import { FactsRepository } from '../knowledge/facts.repository.js';
import { briefQuery } from '../retrieval/brief-query.js';
import { eligibleFile, KnowledgeEligibility } from '../retrieval/knowledge-eligibility.service.js';
import { RetrievalService } from '../retrieval/retrieval.service.js';
import { StrategyPackageRepository } from '../strategy/strategy-package.repository.js';
import { readPackageContent } from '../strategy/strategy-package.rules.js';
import { buildContext } from './context-snapshot.rules.js';
import type { BuiltContext, SnapshotFile } from './context-snapshot.rules.js';
import { ContextRepository } from './context.repository.js';
import { brandNotFound } from '../common/parse.js';

export interface PostContext extends BuiltContext {
  postId: string;
  briefRevision: number;
  packageVersion: { id: string; number: number };
}

/** A canonical UUID, as fact IDs are stored: a fact ID that doesn't match names no fact. */
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Builds the context snapshot for a post's current brief revision (D-35). Reads only the
 * brand's own records; nothing is stored.
 */
@Injectable()
export class ContextBuilder {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly posts: PostsRepository,
    private readonly packages: StrategyPackageRepository,
    private readonly facts: FactsRepository,
    private readonly repository: ContextRepository,
    private readonly eligibility: KnowledgeEligibility,
    private readonly retrieval: RetrievalService,
    private readonly logger: PinoLogger,
  ) {}

  async build(brandId: string, postId: string): Promise<PostContext> {
    if (!(await this.brands.getById(brandId, brandId))) throw brandNotFound();
    const post = await this.posts.get(brandId, postId);
    if (!post) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
    const version = await this.packages.getVersion(brandId, post.packageVersionNumber);
    if (!version) throw new Error('A brief revision points at a missing package version');
    const content = readPackageContent(version.content);

    const [facts, photos, assets] = await Promise.all([
      this.eligibility.eligibleFacts(brandId),
      this.eligibility.eligiblePhotos(brandId),
      this.repository.fileRevisions(
        brandId,
        content.assets.map((asset) => ({ fileId: asset.file_id, revision: asset.revision })),
      ),
    ]);
    const eligibleAssets = new Map<string, SnapshotFile>();
    for (const row of assets) {
      const file = eligibleFile(row);
      if (file) eligibleAssets.set(file.fileId, file);
    }

    const { brief } = post;
    const ranked = await this.retrieval.forBrief(
      brandId,
      {
        postId: post.post.id,
        briefRevision: brief.revision,
        text: briefQuery(content, {
          objective_id: brief.objectiveId,
          segment_id: brief.segmentId,
          pillar_id: brief.pillarId,
          campaign_id: brief.campaignId,
          cta_id: brief.ctaId,
        }),
      },
      facts,
      photos,
    );

    const built = buildContext({
      brandId,
      post: { id: post.post.id, briefRevision: post.brief.revision },
      version: { id: version.id, number: version.number, content },
      facts,
      photos,
      assets: eligibleAssets,
      ranked,
    });
    const check = validate('context-snapshot', { ...built.snapshot, snapshot_id: randomUUID() });
    if (!check.valid) {
      // Paths and keywords only: the snapshot holds the brand's text, which is never logged.
      const issues = check.errors.map((issue) => `${issue.path} ${issue.keyword}`);
      this.logger.error(
        { brand_id: brandId, post_id: postId, issues },
        'Context snapshot does not match the contract',
      );
      throw new Error('The context snapshot does not match the contract');
    }
    return {
      ...built,
      postId: post.post.id,
      briefRevision: post.brief.revision,
      packageVersion: { id: version.id, number: version.number },
    };
  }

  /**
   * The statements of those facts that are no longer eligible for posts (D-37). A fact ID that
   * isn't a UUID can't name a stored fact, so it counts as ineligible without a query.
   */
  async ineligibleStatements(
    brandId: string,
    factIds: readonly string[],
    db?: DbExecutor,
  ): Promise<string[]> {
    if (factIds.length === 0) return [];
    const eligible = new Set(
      (await this.eligibility.eligibleFacts(brandId, db)).map((fact) => fact.factId),
    );
    const missing = factIds.filter((id) => !eligible.has(id));
    return Promise.all(
      missing.map(async (id) =>
        uuidPattern.test(id)
          ? ((await this.facts.getForDisplay(brandId, id, db))?.statement ?? 'A deleted fact')
          : "A fact that can't be found",
      ),
    );
  }
}
