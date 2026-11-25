import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { DuplicateRecordError } from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { strategyPackageVersions } from '../db/schema/strategy.js';
import { FactsRepository } from '../knowledge/facts.repository.js';
import { serializeFact } from '../knowledge/facts.response.js';
import type { PublicFact } from '../knowledge/facts.response.js';
import { SourcesRepository } from '../sources/sources.repository.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import { hasStrategyAnswers, renderBrandStrategy } from './strategy-export.markdown.js';
import type { ExportFactSource } from './strategy-export.markdown.js';
import { factSourceLocators } from './strategy-export.sources.js';
import { StrategyPackageRepository } from './strategy-package.repository.js';
import {
  buildDraftPackageContent,
  buildPackageContent,
  currentAnswers,
  findReviewableSection,
  isReviewCurrent,
  isSectionReady,
  packageChanged,
  publishBlockers,
  reviewableSectionIds,
  sameRevisions,
  sectionHasGaps,
  sectionRevisions,
  sectionStatus,
} from './strategy-package.rules.js';
import type {
  AnswerRevisions,
  PackageContent,
  PublishBlocker,
  ReviewRecord,
  SectionStatus,
} from './strategy-package.rules.js';
import type { publishBody, reviewBody } from './strategy.schemas.js';

export interface PublicVersionSummary {
  id: string;
  number: number;
  published_at: string;
  gap_count: number;
}
export interface PublicVersion {
  id: string;
  number: number;
  published_at: string;
  sections: PackageContent['sections'];
  gaps: string[];
  facts: PublicFact[];
}
export interface PublicSectionReview {
  review_id: string;
  section_id: string;
  status: 'reviewed' | 'reviewed_with_gaps';
  answer_revisions: AnswerRevisions;
  reviewed_at: string;
}
export interface PublicPackageStatus {
  sections: Array<{
    section_id: string;
    status: SectionStatus;
    review_id: string | null;
    reviewed_at: string | null;
  }>;
  basics_complete: boolean;
  latest_version: { id: string; number: number; published_at: string } | null;
  draft_changed: boolean;
  can_publish: boolean;
  blockers: PublishBlocker[];
}

@Injectable()
export class StrategyPackageService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly answers: StrategyAnswersRepository,
    private readonly repository: StrategyPackageRepository,
    private readonly facts: FactsRepository,
    private readonly sources: SourcesRepository,
  ) {}

  async packageStatus(brandId: string): Promise<PublicPackageStatus> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    // One snapshot, so the statuses, blockers and latest version agree with each other.
    const { answers, reviews, latest, facts } = await this.repository.repeatableRead(
      async (tx) => ({
        answers: currentAnswers(await this.answers.listCurrent(brandId, tx)),
        reviews: await this.repository.latestReviews(brandId, tx),
        latest: await this.repository.latestVersion(brandId, tx),
        facts: await this.facts.list(brandId, 'confirmed', tx),
      }),
    );
    const blockers = publishBlockers(answers, reviews, latest?.content ?? null, facts);
    return {
      sections: reviewableSectionIds.map((id) => {
        const section = findReviewableSection(id);
        if (!section) throw new Error('Missing catalog section');
        const review = reviews.get(id);
        const current = isReviewCurrent(section, answers, review);
        return {
          section_id: id,
          status: sectionStatus(section, answers, review),
          review_id: current && review ? review.id : null,
          reviewed_at: current && review ? review.createdAt.toISOString() : null,
        };
      }),
      basics_complete: !blockers.some((b) => b.code === 'BASICS_INCOMPLETE'),
      latest_version: latest
        ? { id: latest.id, number: latest.number, published_at: latest.publishedAt.toISOString() }
        : null,
      draft_changed: !latest || packageChanged(answers, facts, latest.content),
      can_publish: blockers.length === 0,
      blockers,
    };
  }
  async exportMarkdown(brandId: string): Promise<string> {
    const input = await this.repository.repeatableRead(async (tx) => {
      const brand = await this.brands.getById(brandId, brandId, tx);
      if (!brand) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
      const version = await this.repository.latestVersion(brandId, tx);
      let content: PackageContent;
      if (version) {
        content = version.content;
      } else {
        const answers = currentAnswers(await this.answers.listCurrent(brandId, tx));
        const reviews = await this.repository.latestReviews(brandId, tx);
        const facts = await this.facts.list(brandId, 'confirmed', tx);
        content = buildDraftPackageContent(answers, reviews, facts.map(serializeFact));
        if (!hasStrategyAnswers(content))
          throw new ApiError(409, 'NOTHING_TO_EXPORT', 'Add a strategy answer before exporting.');
        content.fact_sources = factSourceLocators(facts);
      }

      const locators = Object.entries({
        ...content.fact_sources,
        ...Object.fromEntries(
          (content.facts ?? []).flatMap((fact) =>
            fact.source === 'user_statement' ? [] : [[fact.id, fact.source] as const],
          ),
        ),
      });
      const sources = new Map<string, ExportFactSource>();
      const superseded = new Set<string>();
      const sourceRestricted = new Set<string>();
      if (locators.length) {
        const ids = [...new Set(locators.map(([, locator]) => locator.source_revision_id))];
        const revisions = await this.sources.findEvidenceRevisions(brandId, ids, tx);
        const byId = new Map(revisions.map((revision) => [revision.id, revision]));
        for (const [id, locator] of locators) {
          const source = byId.get(locator.source_revision_id.toLowerCase());
          if (!source?.allowsPostFacts) sourceRestricted.add(id);
          if (!source) continue;
          if ((source.currentRevision ?? 0) > source.revision) superseded.add(id);
          sources.set(id, {
            file: source.originalFilename ?? source.fileName,
            version: source.revision,
            passageLabel: locator.passage_label,
            page: locator.page,
            heading: locator.heading,
            quote: locator.quote,
          });
        }
      }
      const snapshotFacts = content.facts ?? [];
      const evidenceIds = snapshotFacts
        .filter(({ source }) => source !== 'user_statement')
        .map(({ id }) => id);
      const liveFlags =
        version && evidenceIds.length
          ? new Map(
              (await this.facts.recheckForFacts(brandId, evidenceIds, tx)).map((fact) => [
                fact.id,
                fact.needsRecheck,
              ]),
            )
          : new Map<string, boolean>();
      return {
        brandName: brand.name,
        content: {
          ...content,
          facts: snapshotFacts.map((fact) => ({
            ...fact,
            needs_recheck:
              fact.source !== 'user_statement'
                ? (liveFlags.get(fact.id) ?? fact.needs_recheck ?? false)
                : fact.needs_recheck || superseded.has(fact.id),
          })),
        },
        version: version ?? null,
        sourceRestricted,
        sources,
        generatedAt: new Date(),
      };
    });
    return renderBrandStrategy(input);
  }
  async review(
    brandId: string,
    sectionId: string,
    body: z.infer<typeof reviewBody>,
  ): Promise<PublicSectionReview> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const section = findReviewableSection(sectionId);
    const id = reviewableSectionIds.find((id) => id === sectionId);
    if (!section || !id) throw new ApiError(404, 'NOT_FOUND', 'Section not found');
    const pins = body.answer_revisions;
    if (
      Object.keys(pins).length !== section.questions.length ||
      section.questions.some((q) => !Object.hasOwn(pins, q.id))
    ) {
      throw new ApiError(400, 'BAD_REQUEST', 'Invalid review');
    }
    const answers = currentAnswers(await this.answers.listCurrent(brandId));
    if (!sameRevisions(pins, sectionRevisions(section, answers)))
      throw new ApiError(409, 'REVISION_CONFLICT', 'The section has changed since it was loaded.');
    if (!isSectionReady(section, answers))
      throw new ApiError(
        409,
        'SECTION_NOT_READY',
        'Every question must be answered or deferred before review.',
      );
    const latest = (await this.repository.latestReviews(brandId)).get(sectionId);
    if (latest && isReviewCurrent(section, answers, latest)) return this.serializeReview(latest);
    return this.serializeReview(
      await this.repository.appendReview(brandId, {
        sectionId: id,
        answerRevisions: pins,
        withGaps: sectionHasGaps(section, answers),
      }),
    );
  }
  async publish(brandId: string, body: z.infer<typeof publishBody>): Promise<PublicVersion> {
    try {
      return await this.repository.repeatableRead(async (tx) => {
        if (!(await this.brands.getById(brandId, brandId, tx)))
          throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
        const latest = await this.repository.latestVersion(brandId, tx);
        if ((latest?.number ?? 0) !== body.expected_version)
          throw new ApiError(409, 'VERSION_CONFLICT', 'A newer version has been published.');
        const answers = currentAnswers(await this.answers.listCurrent(brandId, tx));
        const reviews = await this.repository.latestReviews(brandId, tx);
        const facts = await this.facts.list(brandId, 'confirmed', tx);
        const blockers = publishBlockers(answers, reviews, latest?.content ?? null, facts);
        if (blockers.some((b) => b.code !== 'NO_CHANGES'))
          throw new ApiError(409, 'PUBLISH_BLOCKED', 'The package is not ready to publish.');
        if (blockers.length)
          throw new ApiError(
            409,
            'NOTHING_TO_PUBLISH',
            'Nothing has changed since the latest version.',
          );
        const content = buildPackageContent(answers, reviews, facts.map(serializeFact));
        const locators = factSourceLocators(facts);
        if (Object.keys(locators).length) content.fact_sources = locators;
        return this.serializeVersion(
          await this.repository.insertVersion(
            brandId,
            {
              number: body.expected_version + 1,
              content,
            },
            tx,
          ),
        );
      });
    } catch (error) {
      if (error instanceof DuplicateRecordError)
        throw new ApiError(409, 'VERSION_CONFLICT', 'A newer version has been published.');
      throw error;
    }
  }
  async listVersions(brandId: string): Promise<{ versions: PublicVersionSummary[] }> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    return {
      versions: (await this.repository.listVersions(brandId)).map((row) => ({
        id: row.id,
        number: row.number,
        published_at: row.publishedAt.toISOString(),
        gap_count: row.gapCount,
      })),
    };
  }
  async getVersion(brandId: string, versionNumber: number): Promise<PublicVersion> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const row = await this.repository.getVersion(brandId, versionNumber);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Version not found');
    return this.serializeVersion(row);
  }
  private serializeReview(row: ReviewRecord): PublicSectionReview {
    return {
      review_id: row.id,
      section_id: row.sectionId,
      status: row.withGaps ? 'reviewed_with_gaps' : 'reviewed',
      answer_revisions: row.answerRevisions,
      reviewed_at: row.createdAt.toISOString(),
    };
  }
  private serializeVersion(row: typeof strategyPackageVersions.$inferSelect): PublicVersion {
    return {
      id: row.id,
      number: row.number,
      published_at: row.publishedAt.toISOString(),
      sections: row.content.sections,
      gaps: row.content.gaps,
      facts: (row.content.facts ?? []).map((fact) => ({
        ...fact,
        evidence_id: fact.evidence_id ?? null,
        needs_recheck: fact.needs_recheck ?? false,
      })),
    };
  }
}
