import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import {
  PersistenceNotFoundError,
  RevisionConflictError,
} from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { WorkspaceSettingsRepository } from '../db/workspace-settings.repository.js';
import { customerActions } from '../settings/workspace-settings.rules.js';
import { StrategyPackageRepository } from '../strategy/strategy-package.repository.js';
import { readPackageContent } from '../strategy/strategy-package.rules.js';
import { fixedBrief, missingBriefFields, unknownBriefReferences } from './brief.rules.js';
import type { BriefSelection } from './brief.rules.js';
import { PostsRepository } from './posts.repository.js';
import type { CurrentPost } from './posts.repository.js';
import type { createPostBody, saveBriefBody } from './posts.schemas.js';

const revisionConflict = () =>
  new ApiError(409, 'REVISION_CONFLICT', 'The brief has changed since it was loaded.');

export function presentPost({ post, brief, packageVersionNumber }: CurrentPost) {
  const selection: BriefSelection = {
    objective_id: brief.objectiveId,
    segment_id: brief.segmentId,
    pillar_id: brief.pillarId,
    campaign_id: brief.campaignId,
    cta_id: brief.ctaId,
  };
  const missing = missingBriefFields(selection);
  return {
    id: post.id,
    brand_id: post.brandId,
    name: post.name,
    state: post.state,
    created_at: post.createdAt.toISOString(),
    brief: {
      revision: brief.revision,
      package_version: { id: brief.packageVersionId, number: packageVersionNumber },
      ...selection,
      customer_action: brief.customerAction,
      prices: brief.prices,
      ...fixedBrief,
      complete: missing.length === 0,
      missing,
      created_at: brief.createdAt.toISOString(),
    },
  };
}

@Injectable()
export class PostsService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly packages: StrategyPackageRepository,
    private readonly settings: WorkspaceSettingsRepository,
    private readonly repository: PostsRepository,
  ) {}

  async list(brandId: string) {
    await this.requireBrand(brandId);
    return { posts: (await this.repository.list(brandId)).map(presentPost) };
  }

  async get(brandId: string, postId: string) {
    await this.requireBrand(brandId);
    return presentPost(await this.requirePost(brandId, postId));
  }

  /** A new post pinned to a published version, its brief empty but for the default action. */
  async create(brandId: string, body: z.infer<typeof createPostBody>) {
    await this.requireBrand(brandId);
    const version = await this.requireVersion(brandId, body.package_version);
    const { defaultCustomerAction } = await this.settings.get();
    const row = await this.repository.create(brandId, body.name, {
      packageVersionId: version.id,
      objective_id: null,
      segment_id: null,
      pillar_id: null,
      campaign_id: null,
      cta_id: null,
      // The column is constrained to these values; parsing narrows its type.
      customerAction: z.enum(customerActions).parse(defaultCustomerAction),
      prices: [],
    });
    return presentPost(row);
  }

  /** Saves the whole brief as the next revision; every chosen row must be in the version. */
  async saveBrief(brandId: string, postId: string, body: z.infer<typeof saveBriefBody>) {
    await this.requireBrand(brandId);
    const current = await this.requirePost(brandId, postId);
    if (body.expected_revision !== current.brief.revision) throw revisionConflict();
    const version = await this.requireVersion(brandId, body.package_version);
    const selection: BriefSelection = {
      objective_id: body.objective_id,
      segment_id: body.segment_id,
      pillar_id: body.pillar_id,
      campaign_id: body.campaign_id,
      cta_id: body.cta_id,
    };
    const unknown = unknownBriefReferences(selection, readPackageContent(version.content));
    if (unknown.length > 0) {
      throw new ApiError(
        400,
        'BRIEF_REFERENCE_NOT_FOUND',
        `Not in package version ${String(version.number)}: ${unknown.join(', ')}`,
      );
    }
    try {
      return presentPost(
        await this.repository.appendBrief(brandId, postId, body.expected_revision, {
          ...selection,
          packageVersionId: version.id,
          customerAction: body.customer_action,
          prices: body.prices,
        }),
      );
    } catch (error) {
      if (error instanceof RevisionConflictError) throw revisionConflict();
      if (error instanceof PersistenceNotFoundError)
        throw new ApiError(404, 'NOT_FOUND', 'Post not found');
      throw error;
    }
  }

  private async requireBrand(brandId: string) {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  }

  private async requirePost(brandId: string, postId: string) {
    const row = await this.repository.get(brandId, postId);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
    return row;
  }

  private async requireVersion(brandId: string, number: number) {
    const version = await this.packages.getVersion(brandId, number);
    if (!version) throw new ApiError(404, 'NOT_FOUND', 'Package version not found');
    return version;
  }
}
