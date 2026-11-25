import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { DuplicateRecordError } from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { FactsRepository } from '../knowledge/facts.repository.js';
import type { strategyPackageVersions } from '../db/schema/strategy.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import { StrategyPackageRepository } from './strategy-package.repository.js';
import {
  draftChanged,
  readPackageContent,
  buildPackageContent,
  currentAnswers,
  findReviewableSection,
  isReviewCurrent,
  isSectionReady,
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
  facts: PackageContent['facts'];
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
        facts: new Map((await this.facts.listCurrent(brandId, tx)).map((row) => [row.factId, row])),
      }),
    );
    const content = latest ? readPackageContent(latest.content) : null;
    const blockers = publishBlockers(answers, reviews, facts, content);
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
      draft_changed: draftChanged(answers, facts, content),
      can_publish: blockers.length === 0,
      blockers,
    };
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
        const facts = new Map(
          (await this.facts.listCurrent(brandId, tx)).map((row) => [row.factId, row]),
        );
        const blockers = publishBlockers(
          answers,
          reviews,
          facts,
          latest ? readPackageContent(latest.content) : null,
        );
        if (blockers.some((b) => b.code !== 'NO_CHANGES'))
          throw new ApiError(409, 'PUBLISH_BLOCKED', 'The package is not ready to publish.');
        if (blockers.length)
          throw new ApiError(
            409,
            'NOTHING_TO_PUBLISH',
            'Nothing has changed since the latest version.',
          );
        return this.serializeVersion(
          await this.repository.insertVersion(
            brandId,
            {
              number: body.expected_version + 1,
              content: buildPackageContent(answers, reviews, facts),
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
    const content = readPackageContent(row.content);
    return {
      id: row.id,
      number: row.number,
      published_at: row.publishedAt.toISOString(),
      sections: content.sections,
      gaps: content.gaps,
      facts: content.facts,
    };
  }
}
