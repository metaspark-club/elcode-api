import { Injectable } from '@nestjs/common';
import { usableText } from '../ingestion/ingestion.rules.js';
import { containsPrice } from '../knowledge/price-text.js';
import { KnowledgeEligibility } from './knowledge-eligibility.service.js';
import type { EligibleFact, EligibleFile } from './knowledge-eligibility.service.js';
import { RetrievalRepository } from './retrieval.repository.js';
import type { BriefToMatch, RankedPassage } from './retrieval.repository.js';

/** Passages per post (D-48). */
export const PASSAGE_LIMIT = 10;
const PASSAGE_PAGE = 30;

export interface RankedKnowledge {
  /** IDs of the given facts that match the brief, best first. */
  facts: string[];
  /** Source revision IDs of the given photos that match the brief, best first. */
  photos: string[];
  passages: RankedPassage[];
}

/** Finds what best matches a brief among the items posts may use (D-48). */
@Injectable()
export class RetrievalService {
  constructor(
    private readonly eligibility: KnowledgeEligibility,
    private readonly repository: RetrievalRepository,
  ) {}

  /** `facts` and `photos` are the brand's eligible ones, all of them. */
  async forBrief(
    brandId: string,
    brief: BriefToMatch,
    facts: readonly EligibleFact[],
    photos: readonly EligibleFile[],
  ): Promise<RankedKnowledge> {
    if (!usableText(brief.text)) return { facts: [], photos: [], passages: [] };
    const [rankedFacts, rankedPhotos, passages] = await Promise.all([
      this.repository.rank(
        brandId,
        'fact',
        brief,
        facts.map((fact) => ({
          id: fact.factId,
          revision: fact.revision,
          words: [fact.statement, fact.condition ?? ''].join('\n'),
        })),
      ),
      this.repository.rank(
        brandId,
        'photo_description',
        brief,
        photos.map((photo) => ({
          id: photo.revisionId,
          revision: photo.revision,
          words: [photo.description ?? '', ...photo.tags, ...photo.mood].join('\n'),
        })),
      ),
      this.passages(brandId, brief, facts),
    ]);
    return { facts: rankedFacts, photos: rankedPhotos, passages };
  }

  /** Reads ranked pages until enough are free of prices, so a priced one never takes a place. */
  private async passages(brandId: string, brief: BriefToMatch, facts: readonly EligibleFact[]) {
    const allowed = {
      revisionIds: await this.eligibility.eligibleDocumentRevisions(brandId),
      factIds: facts.map((fact) => fact.factId),
    };
    const found: RankedPassage[] = [];
    for (let offset = 0; found.length < PASSAGE_LIMIT; offset += PASSAGE_PAGE) {
      const page = await this.repository.passages(brandId, brief, allowed, {
        limit: PASSAGE_PAGE,
        offset,
      });
      found.push(...page.filter(({ text }) => !containsPrice(text)));
      if (page.length < PASSAGE_PAGE) break;
    }
    return found.slice(0, PASSAGE_LIMIT);
  }
}
