import { Injectable } from '@nestjs/common';
import type { ContentGeneratedAsset, ValidationIssue } from '@elcode-org/contracts';
import type { Transaction } from '../db/db.js';
import { CaptionsRepository } from '../content/captions.repository.js';
import type { VisualDraftResult } from '../ai-integration/worker/operation-contract.js';
import { SourceFileDesignAssetResolver } from './design-asset-resolver.js';
import { DesignRunsRepository } from './design-runs.repository.js';
import { DesignsRepository } from './designs.repository.js';
import { DesignsService } from './designs.service.js';
import { GeneratedAssetsRepository } from './generated-assets.repository.js';

type Run = NonNullable<Awaited<ReturnType<DesignRunsRepository['byOperation']>>>;

@Injectable()
export class VisualDraftResultsService {
  constructor(
    private readonly runs: DesignRunsRepository,
    private readonly captions: CaptionsRepository,
    private readonly assets: SourceFileDesignAssetResolver,
    private readonly generated: GeneratedAssetsRepository,
    private readonly drafts: DesignsRepository,
    private readonly designs: DesignsService,
  ) {}

  async lock(brandId: string, operationId: string, tx: Transaction) {
    const run = await this.runs.byOperation(brandId, operationId, tx);
    if (!run || !(await this.captions.lockPost(brandId, run.postId, tx)))
      throw new Error('A design operation points at a missing post');
    return run;
  }

  async register(
    run: Run,
    { output, fileAssetIds }: VisualDraftResult,
    tx: Transaction,
  ): Promise<ValidationIssue | undefined> {
    const { brandId, postId } = run;
    if (output.design_document.post_id !== postId)
      return {
        path: '/design_document/post_id',
        message: 'must match the post that requested the draft',
        keyword: 'semantic',
      };
    if (!(await this.assets.allowsFilesForPosts(brandId, fileAssetIds, tx)))
      return {
        path: '/design_document/layers',
        message: 'referenced file assets must be eligible for this brand',
        keyword: 'semantic',
      };
    return this.registerGenerated(run, output.generated_assets, tx);
  }

  async registerGenerated(
    { brandId, operationId }: Run,
    assets: ContentGeneratedAsset[],
    tx: Transaction,
  ): Promise<ValidationIssue | undefined> {
    const registered = await this.generated.register(
      brandId,
      assets.map((asset) => ({
        brandId,
        operationId,
        assetId: asset.asset_id,
        s3Key: asset.s3_key,
        height: asset.height,
        width: asset.width,
        model: asset.model,
        modelVersion: asset.model_version,
        seed: asset.seed,
      })),
      tx,
    );
    if (!registered)
      return {
        path: '/generated_assets',
        message: 'must match any already registered asset metadata',
        keyword: 'semantic',
      };
  }

  async isCutoutSourceCurrent(
    { brandId }: Run,
    source: { asset_id: string; source_revision_id: string },
    tx: Transaction,
  ) {
    const photo = await this.assets.eligiblePhoto(brandId, source.asset_id, tx);
    return photo?.revisionId === source.source_revision_id;
  }

  async applyFirstDesign(run: Run, result: VisualDraftResult, tx: Transaction) {
    const { brandId, postId, captionRevisionId } = run;
    const caption = await this.captions.currentCaption(brandId, postId, tx);
    if (!caption?.approved || caption.id !== captionRevisionId) return false;
    if (await this.drafts.get(brandId, postId, tx)) return false;
    await this.designs.createFromProposal(
      brandId,
      postId,
      captionRevisionId,
      result.output.design_document,
      tx,
    );
    return true;
  }
}
