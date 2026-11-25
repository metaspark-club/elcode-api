import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import {
  acceptSuggestionBody,
  answerPath,
  answersPath,
  generateSuggestionsBody,
  suggestionPath,
} from './strategy.schemas.js';
import { StrategyService } from './strategy.service.js';
import { StrategySuggestionsService, suggestionNotFound } from './strategy-suggestions.service.js';

@Controller('brands/:brandId/strategy')
export class StrategySuggestionsController {
  constructor(
    private readonly suggestions: StrategySuggestionsService,
    private readonly answers: StrategyService,
  ) {}

  @Post('suggestions/generate')
  @HttpCode(202)
  generate(@Param() params: unknown, @Body() body: unknown) {
    const { brandId } = this.brand(params);
    const parsed = generateSuggestionsBody.safeParse(body === undefined ? {} : body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid suggestion request');
    return this.suggestions.generate(brandId, parsed.data.section_id);
  }

  @Get('suggestions')
  list(@Param() params: unknown) {
    return this.suggestions.list(this.brand(params).brandId);
  }

  @Post('suggestions/:suggestionId/accept')
  @HttpCode(200)
  accept(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, suggestionId } = this.suggestion(params);
    const parsed = acceptSuggestionBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid accept request');
    return this.answers.accept(brandId, suggestionId, parsed.data.expected_revision);
  }

  @Post('suggestions/:suggestionId/dismiss')
  @HttpCode(200)
  dismiss(@Param() params: unknown) {
    const { brandId, suggestionId } = this.suggestion(params);
    return this.suggestions.dismiss(brandId, suggestionId);
  }

  @Get('answers/:questionId/analysis')
  analysis(@Param() params: unknown) {
    this.brand(params);
    const path = answerPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Question not found');
    return this.answers.getAnalysis(path.data.brandId, path.data.questionId);
  }

  private brand(params: unknown) {
    const path = answersPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    return path.data;
  }

  private suggestion(params: unknown) {
    this.brand(params);
    const path = suggestionPath.safeParse(params);
    if (!path.success) throw suggestionNotFound();
    return path.data;
  }
}
