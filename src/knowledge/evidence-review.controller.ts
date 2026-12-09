import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  confirmEvidenceBody,
  evidenceDecisionBody,
  evidencePath,
  evidenceQuery,
} from './evidence-review.schemas.js';
import { EvidenceReviewService } from './evidence-review.service.js';
import { factsPath } from './facts.schemas.js';
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

@Controller('brands/:brandId/evidence')
export class EvidenceReviewController {
  constructor(private readonly service: EvidenceReviewService) {}

  @Get()
  list(@Param() params: unknown, @Query() query: unknown) {
    const { brandId } = parse(factsPath, params, brandNotFound);
    return this.service.list(
      brandId,
      parse(evidenceQuery, query, badRequest('Invalid evidence filter')),
    );
  }

  @Post(':evidenceId/confirm')
  @HttpCode(200)
  confirm(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, evidenceId } = parse(evidencePath, params, notFound('Evidence not found'));
    return this.service.review(brandId, evidenceId, {
      action: 'confirm',
      body: parse(confirmEvidenceBody, body, badRequest('Invalid evidence confirmation')),
    });
  }

  @Post(':evidenceId/reject')
  @HttpCode(200)
  reject(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, evidenceId } = parse(evidencePath, params, notFound('Evidence not found'));
    return this.service.review(brandId, evidenceId, {
      action: 'reject',
      body: parse(evidenceDecisionBody, body, badRequest('Invalid evidence rejection')),
    });
  }

  @Post(':evidenceId/reopen')
  @HttpCode(200)
  reopen(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, evidenceId } = parse(evidencePath, params, notFound('Evidence not found'));
    return this.service.review(brandId, evidenceId, {
      action: 'reopen',
      body: parse(evidenceDecisionBody, body, badRequest('Invalid evidence reopen')),
    });
  }
}
