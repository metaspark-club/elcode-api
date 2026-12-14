import { Inject, Injectable } from '@nestjs/common';
import { ContextRepository } from '../context/context.repository.js';
import type { FileRevisionForPosts } from '../context/context.repository.js';
import type { DbExecutor } from '../db/db.js';
import { WorkspaceSettingsRepository } from '../db/workspace-settings.repository.js';
import { factSourceLocator } from '../knowledge/fact-source.js';
import { FactsRepository } from '../knowledge/facts.repository.js';
import type { DisplayedFact } from '../knowledge/facts.repository.js';
import { isFactEligible } from '../knowledge/facts.rules.js';
import type { FactType, SupportLevel } from '../knowledge/facts.rules.js';
import { isEligibleForPosts } from '../sources/source-usage.rules.js';

export const ELIGIBILITY_CLOCK = Symbol('ELIGIBILITY_CLOCK');
export interface EligibilityClock {
  now(): Date;
}

/** A fact that is eligible for posts today, at its current revision. */
export interface EligibleFact {
  factId: string;
  revision: number;
  statement: string;
  type: FactType;
  publicUse: 'yes' | 'conditional';
  condition: string | null;
  validFrom: string | null;
  validTo: string | null;
  supportLevel: SupportLevel;
  linkedFields: readonly string[];
  source: 'user_statement' | { fileId: string; sourceRevisionId: string; locator: string };
  updatedAt: Date;
}

/** A file revision that is eligible for posts. */
export interface EligibleFile {
  fileId: string;
  revisionId: string;
  revision: number;
  /** The photo description, when the photo has one. */
  description: string | null;
  mood: string[];
  tags: string[];
  flags: string[];
  peopleConsent: 'yes' | 'not_applicable';
  createdAt: Date;
}

const usableTexts = (values: readonly string[]) =>
  values.map((value) => value.trim()).filter((value) => value !== '');

/** A file revision as posts may use it, when it is eligible (D-13). */
export function eligibleFile(row: FileRevisionForPosts): EligibleFile | undefined {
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

/**
 * The one place that decides what posts may use (architecture §10): the fact ledger, the photos
 * and the files whose passages may be searched. Passages add their own conditions in
 * `RetrievalRepository.passages`, from the facts and files decided here.
 */
@Injectable()
export class KnowledgeEligibility {
  constructor(
    private readonly facts: FactsRepository,
    private readonly settings: WorkspaceSettingsRepository,
    private readonly files: ContextRepository,
    @Inject(ELIGIBILITY_CLOCK) private readonly clock: EligibilityClock,
  ) {}

  /** Facts eligible for posts today (D-13, D-23, D-31), today in the workspace timezone. */
  async eligibleFacts(brandId: string, db?: DbExecutor): Promise<EligibleFact[]> {
    const today = await this.settings.today(this.clock.now(), db);
    const rows = (await this.facts.listForDisplay(brandId, 'confirmed', db)).filter((row) =>
      isFactEligible(row, today, row.sourceAllowsPosts),
    );
    const locators = new Map(
      rows.map((row) => [row.id, factSourceLocator.safeParse(row.sourceLocator).data]),
    );
    const files = await this.files.filesOfRevisions(
      brandId,
      [...locators.values()].flatMap((locator) =>
        locator ? [locator.source_revision_id.toLowerCase()] : [],
      ),
      db,
    );
    return rows.flatMap((row) => eligibleFact(row, locators.get(row.id), files) ?? []);
  }

  /** Current described photos eligible for posts, newest first. */
  async eligiblePhotos(brandId: string): Promise<EligibleFile[]> {
    return (await this.files.describedPhotos(brandId)).flatMap((row) => eligibleFile(row) ?? []);
  }

  /** The current file revisions, other than photos and fonts, that posts may draw on. */
  async eligibleDocumentRevisions(brandId: string): Promise<string[]> {
    return (await this.files.documentsForPosts(brandId))
      .filter((row) => isEligibleForPosts(row, row.usage))
      .map((row) => row.revisionId);
  }
}

function eligibleFact(
  row: DisplayedFact,
  locator: ReturnType<typeof factSourceLocator.safeParse>['data'],
  files: ReadonlyMap<string, string>,
): EligibleFact | undefined {
  if (row.publicUse === 'internal') return undefined;
  let source: EligibleFact['source'] = 'user_statement';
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
