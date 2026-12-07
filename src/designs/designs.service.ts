import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import type { PostState } from '../content/brief.rules.js';
import { CaptionsRepository } from '../content/captions.repository.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { SourceStorageProvider } from '../sources/source-storage.provider.js';
import { DESIGN_ASSET_RESOLVER } from './design-asset-resolver.js';
import type { DesignAssetResolver } from './design-asset-resolver.js';
import { validateDesignDocument } from './design-document.rules.js';
import { DesignRendersRepository } from './design-renders.repository.js';
import { DesignsRepository } from './designs.repository.js';
import type { DesignRow } from './designs.repository.js';

type VersionSummary = Awaited<ReturnType<DesignsRepository['listVersions']>>[number];

const canEditDesign = (state: PostState) =>
  state === 'caption_approved' || state === 'design_editing' || state === 'approved';
const designNotEditable = () =>
  new ApiError(
    409,
    'DESIGN_NOT_EDITABLE',
    'The post is not in a state that allows design editing.',
  );

@Injectable()
export class DesignsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly designs: DesignsRepository,
    private readonly captions: CaptionsRepository,
    @Inject(DESIGN_ASSET_RESOLVER) private readonly assets: DesignAssetResolver,
    private readonly renders: DesignRendersRepository,
    private readonly storage: SourceStorageProvider,
  ) {}

  get(brandId: string, postId: string) {
    return this.db.transaction(
      async (tx) => this.present(await this.requireDesign(brandId, postId, tx), tx),
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  saveDraft(brandId: string, postId: string, expectedRevision: number, input: unknown) {
    return this.edit(
      brandId,
      postId,
      expectedRevision,
      async (draft, tx) => {
        const document = await this.checkDocument(draft.brandId, draft.postId, input, tx);
        const updated = await this.designs.updateDraft(
          draft,
          { document, captionRevisionId: draft.captionRevisionId },
          tx,
        );
        await this.designs.markDesignEditing(draft.brandId, draft.postId, tx);
        return this.present(updated, tx);
      },
      { allowCopiedDraft: true },
    );
  }

  freezeVersion(brandId: string, postId: string, expectedRevision: number) {
    return this.edit(brandId, postId, expectedRevision, async (draft, tx) => {
      const caption = await this.captions.currentCaption(brandId, postId, tx);
      if (!caption?.approved)
        throw new ApiError(409, 'CAPTION_NOT_APPROVED', 'Approve the current caption first.');
      const version = await this.designs.appendVersion(draft, caption.id, tx);
      const render = await this.renders.enqueue(version, tx);
      if (!render) throw new Error('Design render insert did not return a row');
      return { ...(await this.versionSummary({ ...version, render })), document: version.document };
    });
  }

  async getVersion(brandId: string, postId: string, number: number) {
    const version = await this.requireVersion(await this.requireDesign(brandId, postId), number);
    return { ...(await this.versionSummary(version)), document: version.document };
  }

  async retryRender(brandId: string, postId: string, number: number) {
    const version = await this.requireVersion(await this.requireDesign(brandId, postId), number);
    const render = await this.renders.retry(version);
    if (!render)
      throw new ApiError(
        409,
        'DESIGN_RENDER_NOT_FAILED',
        'Only failed design renders can be retried.',
      );
    return this.presentRender(render);
  }

  restoreVersion(brandId: string, postId: string, number: number, expectedRevision: number) {
    return this.edit(brandId, postId, expectedRevision, async (draft, tx) => {
      const { document, captionRevisionId } = await this.requireVersion(draft, number, tx);
      const updated = await this.designs.updateDraft(draft, { document, captionRevisionId }, tx);
      await this.designs.markDesignEditing(draft.brandId, draft.postId, tx);
      return this.present(updated, tx);
    });
  }

  /** Uses the current approved caption and keeps any existing frozen versions. */
  createFromProposal(
    brandId: string,
    postId: string,
    captionRevisionId: string,
    input: unknown,
    tx?: Transaction,
  ) {
    const create = async (tx: Transaction) => {
      const post = await this.lockPost(brandId, postId, tx);
      const caption = await this.captions.currentCaption(brandId, post.id, tx);
      if (!caption?.approved || caption.id !== captionRevisionId)
        throw new ApiError(
          409,
          'CAPTION_CHANGED',
          'The proposal requires the current approved caption.',
        );
      if (!canEditDesign(post.state)) throw designNotEditable();
      const document = await this.checkDocument(brandId, post.id, input, tx);
      const draft = await this.designs.get(brandId, post.id, tx);
      const values = { document, captionRevisionId: caption.id };
      const saved = draft
        ? await this.designs.updateDraft(draft, values, tx)
        : await this.designs.insert(brandId, post.id, values, tx);
      await this.designs.markDesignEditing(brandId, post.id, tx);
      return this.present(saved, tx);
    };
    return tx ? create(tx) : this.db.transaction(create);
  }

  private edit<T>(
    brandId: string,
    postId: string,
    expectedRevision: number,
    write: (draft: DesignRow, tx: Transaction) => Promise<T>,
    { allowCopiedDraft = false } = {},
  ) {
    return this.db.transaction(async (tx) => {
      const post = await this.lockPost(brandId, postId, tx);
      const draft = await this.requireDesign(brandId, post.id, tx);
      if (draft.draftRevision !== expectedRevision)
        throw new ApiError(
          409,
          'REVISION_CONFLICT',
          'The design draft has changed since it was loaded.',
        );
      if (!canEditDesign(post.state)) {
        if (!allowCopiedDraft || post.state !== 'drafting') throw designNotEditable();
        // A library copy starts with a draft bound to its first, unapproved caption.
        const caption = await this.captions.latestCaption(brandId, post.id, tx);
        if (caption?.id !== draft.captionRevisionId || caption.approved) throw designNotEditable();
      }
      return write(draft, tx);
    });
  }

  private async lockPost(brandId: string, postId: string, tx: Transaction) {
    const post = await this.captions.lockPost(brandId, postId, tx);
    if (!post) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
    return post;
  }

  private async requireDesign(brandId: string, postId: string, db?: DbExecutor) {
    const draft = await this.designs.get(brandId, postId, db);
    if (!draft) throw new ApiError(404, 'NOT_FOUND', 'Design not found');
    return draft;
  }

  private async requireVersion(draft: DesignRow, number: number, db?: DbExecutor) {
    const version = await this.designs.getVersion(draft, number, db);
    if (!version) throw new ApiError(404, 'NOT_FOUND', 'Design version not found');
    return version;
  }

  private async checkDocument(brandId: string, postId: string, input: unknown, tx: Transaction) {
    const { document, assetIds } = validateDesignDocument(input, postId);
    if (!(await this.assets.allowsAll(brandId, assetIds, tx)))
      throw new ApiError(400, 'INVALID_DESIGN_ASSET', 'The design refers to an unavailable asset.');
    return document;
  }

  private async present(draft: DesignRow, db: DbExecutor) {
    const caption = await this.captions.currentCaption(draft.brandId, draft.postId, db);
    const versions = await this.designs.listVersions(draft, db);
    return {
      draft_revision: draft.draftRevision,
      document: draft.document,
      caption_revision_id: draft.captionRevisionId,
      caption_changed: !caption?.approved || caption.id !== draft.captionRevisionId,
      versions: await Promise.all(versions.map((version) => this.versionSummary(version))),
    };
  }

  private async versionSummary(row: VersionSummary) {
    return {
      number: row.number,
      caption_revision_id: row.captionRevisionId,
      created_at: row.createdAt.toISOString(),
      render: await this.presentRender(row.render),
    };
  }

  async presentRender({ state, failure, s3Key }: VersionSummary['render']) {
    return {
      state,
      failure: state === 'failed' ? failure : null,
      ...(state === 'succeeded' && s3Key
        ? { download_url: await this.storage.downloadUrl(s3Key, 'image/png') }
        : {}),
    };
  }
}
