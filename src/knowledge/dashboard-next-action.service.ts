import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { IngestionRepository } from '../ingestion/ingestion.repository.js';
import { SourcesRepository } from '../sources/sources.repository.js';
import { StrategyAnswersRepository } from '../strategy/strategy-answers.repository.js';
import { StrategyPackageRepository } from '../strategy/strategy-package.repository.js';
import {
  currentAnswers,
  findReviewableSection,
  isReviewCurrent,
  reviewableSectionIds,
} from '../strategy/strategy-package.rules.js';
import { FollowUpQuestionsRepository } from './follow-up-questions.repository.js';

interface NextActionCandidates {
  usageFileId?: string;
  evidence?: { fileId: string; revision: number };
  followUpId?: string;
  sectionId?: string;
}

export function chooseNextAction(brandId: string, candidates: NextActionCandidates) {
  const brand = `/brands/${brandId}`;
  if (candidates.usageFileId)
    return {
      kind: 'review_file_usage',
      message: 'Decide how a source file may be used.',
      href: `${brand}/intelligence?view=review-queue&file=${candidates.usageFileId}`,
    } as const;
  if (candidates.evidence)
    return {
      kind: 'review_evidence',
      message: 'Review the evidence extracted from a source file.',
      href: `${brand}/intelligence?view=evidence&file=${candidates.evidence.fileId}&revision=${String(candidates.evidence.revision)}`,
    } as const;
  if (candidates.followUpId)
    return {
      kind: 'answer_follow_up',
      message: 'Answer an open follow-up question.',
      href: `${brand}/dashboard?question=${candidates.followUpId}`,
    } as const;
  if (candidates.sectionId)
    return {
      kind: 'review_strategy_section',
      message: 'Review the next unreviewed strategy section.',
      href: `${brand}/strategy?section=${candidates.sectionId}`,
    } as const;
  return {
    kind: 'publish_strategy',
    message: 'Publish the brand strategy package.',
    href: `${brand}/strategy?view=publish`,
  } as const;
}

@Injectable()
export class DashboardNextActionService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly sources: SourcesRepository,
    private readonly ingestion: IngestionRepository,
    private readonly followUps: FollowUpQuestionsRepository,
    private readonly answers: StrategyAnswersRepository,
    private readonly packages: StrategyPackageRepository,
  ) {}

  get(brandId: string) {
    return this.packages.repeatableRead(async (tx) => {
      if (!(await this.brands.getById(brandId, brandId, tx)))
        throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
      const [usage] = await this.sources.listReviewQueue(brandId, tx).limit(1);
      if (usage) return chooseNextAction(brandId, { usageFileId: usage.file.id });
      const evidence = await this.ingestion.nextEvidenceReview(brandId, tx);
      if (evidence) return chooseNextAction(brandId, { evidence });
      const followUpId = await this.followUps.firstOpen(brandId, tx);
      if (followUpId) return chooseNextAction(brandId, { followUpId });
      const answers = currentAnswers(await this.answers.listCurrent(brandId, tx));
      const reviews = await this.packages.latestReviews(brandId, tx);
      const sectionId = reviewableSectionIds.find((id) => {
        const section = findReviewableSection(id);
        return section && !isReviewCurrent(section, answers, reviews.get(id));
      });
      return chooseNextAction(brandId, { sectionId });
    });
  }
}
