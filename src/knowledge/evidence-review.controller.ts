import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import {
  confirmEvidenceBody,
  evidenceDecisionBody,
  evidencePath,
  evidenceQuery,
} from './evidence-review.schemas.js';
import { EvidenceReviewService } from './evidence-review.service.js';
import { factsPath } from './facts.schemas.js';

function parse<T>(schema: z.ZodType<T>, input: unknown, message: string, status: 400 | 404 = 400) {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new ApiError(status, status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message);
  return result.data;
}

@Controller('brands/:brandId/evidence')
export class EvidenceReviewController {
  constructor(private readonly service: EvidenceReviewService) {}

  @Get()
  list(@Param() params: unknown, @Query() query: unknown) {
    const { brandId } = parse(factsPath, params, 'Brand not found', 404);
    return this.service.list(brandId, parse(evidenceQuery, query, 'Invalid evidence filter'));
  }

  @Post(':evidenceId/confirm')
  @HttpCode(200)
  confirm(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, evidenceId } = parse(evidencePath, params, 'Evidence not found', 404);
    return this.service.review(brandId, evidenceId, {
      action: 'confirm',
      body: parse(confirmEvidenceBody, body, 'Invalid evidence confirmation'),
    });
  }

  @Post(':evidenceId/reject')
  @HttpCode(200)
  reject(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, evidenceId } = parse(evidencePath, params, 'Evidence not found', 404);
    return this.service.review(brandId, evidenceId, {
      action: 'reject',
      body: parse(evidenceDecisionBody, body, 'Invalid evidence rejection'),
    });
  }

  @Post(':evidenceId/reopen')
  @HttpCode(200)
  reopen(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, evidenceId } = parse(evidencePath, params, 'Evidence not found', 404);
    return this.service.review(brandId, evidenceId, {
      action: 'reopen',
      body: parse(evidenceDecisionBody, body, 'Invalid evidence reopen'),
    });
  }
}
