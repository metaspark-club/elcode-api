import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { DashboardNextActionService } from './dashboard-next-action.service.js';
import { FollowUpGenerationService } from './follow-up-generation.service.js';
import { FollowUpQuestionsService } from './follow-up-questions.service.js';
import {
  answerFollowUpBody,
  dismissFollowUpBody,
  followUpItemPath,
  followUpPath,
} from './follow-up.schemas.js';

function brandParams(params: unknown) {
  const parsed = followUpPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  return parsed.data;
}

function questionParams(params: unknown) {
  const parsed = followUpItemPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Follow-up question not found');
  return parsed.data;
}

@Controller('brands/:brandId')
export class FollowUpController {
  constructor(
    private readonly questions: FollowUpQuestionsService,
    private readonly generation: FollowUpGenerationService,
    private readonly dashboard: DashboardNextActionService,
  ) {}

  @Get('follow-up-questions')
  list(@Param() params: unknown) {
    return this.questions.list(brandParams(params).brandId);
  }

  @Post('follow-up-questions/generate')
  @HttpCode(202)
  generate(@Param() params: unknown) {
    return this.generation.manual(brandParams(params).brandId);
  }

  @Post('follow-up-questions/:followUpId/answer')
  @HttpCode(200)
  answer(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, followUpId } = questionParams(params);
    const parsed = answerFollowUpBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid answer');
    return this.questions.answer(brandId, followUpId, parsed.data);
  }

  @Post('follow-up-questions/:followUpId/dismiss')
  @HttpCode(200)
  dismiss(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, followUpId } = questionParams(params);
    const parsed = dismissFollowUpBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid dismissal');
    return this.questions.dismiss(brandId, followUpId, parsed.data.expected_revision);
  }

  @Get('dashboard/next-action')
  nextAction(@Param() params: unknown) {
    return this.dashboard.get(brandParams(params).brandId);
  }
}
