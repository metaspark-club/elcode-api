import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { CaptionsRepository } from '../content/captions.repository.js';
import { PostsRepository } from '../content/posts.repository.js';
import { presentPost } from '../content/posts.service.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { SourceStorageProvider } from '../sources/source-storage.provider.js';
import { DesignsRepository } from './designs.repository.js';
import { FinalApprovalRepository } from './final-approval.repository.js';
import { LibraryRepository } from './library.repository.js';
import type { LibraryQuery } from './library.schemas.js';

const readOnly = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
const missingPost = () => new ApiError(404, 'NOT_FOUND', 'Approved post not found');
type ItemRow = Awaited<ReturnType<LibraryRepository['page']>>[number];

@Injectable()
export class LibraryService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly brands: BrandsRepository,
    private readonly library: LibraryRepository,
    private readonly approvals: FinalApprovalRepository,
    private readonly posts: PostsRepository,
    private readonly captions: CaptionsRepository,
    private readonly designs: DesignsRepository,
    private readonly storage: SourceStorageProvider,
  ) {}

  list(brandId: string, query: LibraryQuery) {
    return this.db.transaction(async (tx) => {
      if (!(await this.brands.getById(brandId, brandId, tx)))
        throw new ApiError(404, 'NOT_FOUND', 'Brand not found');

      const anchor = query.cursor
        ? await this.library.anchor(brandId, query.cursor, tx)
        : undefined;
      if (query.cursor && !anchor) throw new ApiError(404, 'NOT_FOUND', 'Library cursor not found');

      const limit = Number(query.limit ?? 25);
      const rows = await this.library.page(brandId, query, limit + 1, anchor, tx);
      const stats = await this.library.stats(brandId, tx);
      const page = rows.slice(0, limit);
      return {
        items: await Promise.all(page.map((row) => this.presentItem(row))),
        ...stats,
        next_cursor: rows.length > limit ? (page.at(-1)?.approvalId.toString() ?? null) : null,
      };
    }, readOnly);
  }

  get(brandId: string, postId: string) {
    return this.db.transaction(async (tx) => {
      const entry = await this.requireEntry(brandId, postId, tx);
      return {
        ...(await this.presentItem(entry)),
        caption_text: entry.captionText,
        document: entry.document,
        approval_history: await this.approvals.history(brandId, postId, tx),
      };
    }, readOnly);
  }

  newDraft(brandId: string, postId: string, name?: string) {
    return this.db.transaction(async (tx) => {
      if (!(await this.captions.lockPost(brandId, postId, tx))) throw missingPost();
      const entry = await this.requireEntry(brandId, postId, tx);
      const source = await this.posts.get(brandId, postId, tx);
      if (!source) throw missingPost();
      const { brief } = source;
      const copy = await this.posts.create(
        brandId,
        name ?? source.post.name,
        {
          packageVersionId: brief.packageVersionId,
          objective_id: brief.objectiveId,
          segment_id: brief.segmentId,
          pillar_id: brief.pillarId,
          campaign_id: brief.campaignId,
          cta_id: brief.ctaId,
          customerAction: brief.customerAction,
          prices: brief.prices,
        },
        tx,
      );
      const captionRevisionId = await this.captions.append(
        brandId,
        copy.post.id,
        0,
        {
          text: entry.captionText,
          factIds: entry.captionFactIds,
          approved: false,
          briefRevision: copy.brief.revision,
        },
        tx,
      );
      // Source and generated assets are registered to the brand and usable by the copy.
      await this.designs.insert(
        brandId,
        copy.post.id,
        { captionRevisionId, document: { ...entry.document, post_id: copy.post.id } },
        tx,
      );
      return presentPost(copy);
    });
  }

  private async requireEntry(brandId: string, postId: string, db: DbExecutor) {
    const entry = await this.library.get(brandId, postId, db);
    if (!entry) throw missingPost();
    return entry;
  }

  private async presentItem(row: ItemRow) {
    if (!row.s3Key || row.width === null || row.height === null)
      throw new Error('Approved post is missing its rendered PNG');
    return {
      post_id: row.postId,
      name: row.name,
      tags: row.tags,
      approved_at: row.approvedAt.toISOString(),
      package_version: { id: row.packageVersionId, number: row.packageVersionNumber },
      version_number: row.versionNumber,
      preview_url: await this.storage.previewUrl(row.s3Key, 'image/png'),
      width: row.width,
      height: row.height,
    };
  }
}
