import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { validate } from '@elcode-org/contracts';
import { PinoLogger } from 'nestjs-pino';
import { ApiError } from '../common/errors/api.error.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { DbExecutor } from '../db/db.js';
import { WorkspaceSettingsRepository } from '../db/workspace-settings.repository.js';
import { PostsRepository } from '../content/posts.repository.js';
import { factSourceLocator } from '../knowledge/fact-source.js';
import { isFactEligible } from '../knowledge/facts.rules.js';
import { FactsRepository } from '../knowledge/facts.repository.js';
import type { DisplayedFact } from '../knowledge/facts.repository.js';
import { isEligibleForPosts } from '../sources/source-usage.rules.js';
import { StrategyPackageRepository } from '../strategy/strategy-package.repository.js';
import { readPackageContent } from '../strategy/strategy-package.rules.js';
import { buildContext } from './context-snapshot.rules.js';
import type { BuiltContext, SnapshotFact, SnapshotFile } from './context-snapshot.rules.js';
import { ContextRepository } from './context.repository.js';
import type { FileRevisionForPosts } from './context.repository.js';
import { brandNotFound } from '../common/parse.js';

export const CONTEXT_CLOCK = Symbol('CONTEXT_CLOCK');
export interface ContextClock {
  now(): Date;
}

export interface PostContext extends BuiltContext {
  postId: string;
  briefRevision: number;
  packageVersion: { id: string; number: number };
}

const usableTexts = (values: readonly string[]) =>
  values.map((value) => value.trim()).filter((value) => value !== '');

/** A file revision as the snapshot sends it, when it is eligible for posts (D-13). */
function eligibleFile(row: FileRevisionForPosts): SnapshotFile | undefined {
  if (!isEligibleForPosts(row, row.usage)) return undefined;
  const description = row.description?.description.trim();
  return {
    fileId: row.fileId,
    revisionId: row.revisionId,
    revision: row.revision,
    description: description || null,
    mood: usableTexts(row.description?.mood ?? []),
    tags: usableTexts(row.description?.tags ?? []),
    flags: usableTexts(row.description?.review_flags ?? []),
    peopleConsent: row.usage?.peopleConsent === 'yes' ? 'yes' : 'not_applicable',
    createdAt: row.createdAt,
  };
}

function locatorText(locator: {
  passage_label?: string;
  page?: number | null;
  heading?: string | null;
}) {
  const parts = [
    locator.passage_label,
    locator.page ? `page ${String(locator.page)}` : undefined,
    locator.heading?.trim() || undefined,
  ].filter((part) => part !== undefined);
  return parts.length > 0 ? parts.join(' · ') : 'source file';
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
    private readonly settings: WorkspaceSettingsRepository,
    private readonly repository: ContextRepository,
    @Inject(CONTEXT_CLOCK) private readonly clock: ContextClock,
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
      this.eligibleFacts(brandId),
      this.repository.describedPhotos(brandId),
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

    const built = buildContext({
      brandId,
      post: { id: post.post.id, briefRevision: post.brief.revision },
      version: { id: version.id, number: version.number, content },
      facts,
      photos: photos.flatMap((row) => eligibleFile(row) ?? []),
      assets: eligibleAssets,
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
    const eligible = new Set((await this.eligibleFacts(brandId, db)).map((fact) => fact.factId));
    const missing = factIds.filter((id) => !eligible.has(id));
    return Promise.all(
      missing.map(async (id) =>
        uuidPattern.test(id)
          ? ((await this.facts.getForDisplay(brandId, id, db))?.statement ?? 'A deleted fact')
          : "A fact that can't be found",
      ),
    );
  }

  /** Facts eligible for posts today (D-13, D-23, D-31), today in the workspace timezone. */
  private async eligibleFacts(brandId: string, db?: DbExecutor): Promise<SnapshotFact[]> {
    const today = await this.settings.today(this.clock.now(), db);
    const rows = (await this.facts.listForDisplay(brandId, 'confirmed', db)).filter((row) =>
      isFactEligible(row, today, row.sourceAllowsPosts),
    );
    const locators = new Map(
      rows.map((row) => [row.id, factSourceLocator.safeParse(row.sourceLocator).data]),
    );
    const files = await this.repository.filesOfRevisions(
      brandId,
      [...locators.values()].flatMap((locator) =>
        locator ? [locator.source_revision_id.toLowerCase()] : [],
      ),
      db,
    );
    return rows.flatMap((row) => {
      const fact = this.snapshotFact(row, locators.get(row.id), files);
      return fact ? [fact] : [];
    });
  }

  private snapshotFact(
    row: DisplayedFact,
    locator: ReturnType<typeof factSourceLocator.safeParse>['data'],
    files: ReadonlyMap<string, string>,
  ): SnapshotFact | undefined {
    if (row.publicUse === 'internal') return undefined;
    let source: SnapshotFact['source'] = 'user_statement';
    if (row.source === 'evidence') {
      const revisionId = locator?.source_revision_id.toLowerCase();
      const fileId = revisionId ? files.get(revisionId) : undefined;
      // A source-backed fact whose source can't be located is never sent (fail closed).
      if (!locator || !revisionId || !fileId) return undefined;
      source = { fileId, sourceRevisionId: revisionId, locator: locatorText(locator) };
    }
    return {
      factId: row.id,
      revision: row.revision,
      statement: row.statement,
      type: row.type,
      publicUse: row.publicUse,
      condition: row.condition,
      validFrom: row.validFrom,
      validTo: row.validTo,
      supportLevel: row.supportLevel,
      linkedFields: row.linkedFields,
      source,
      updatedAt: row.updatedAt,
    };
  }
}
