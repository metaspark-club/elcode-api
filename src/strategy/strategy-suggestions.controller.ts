import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  acceptSuggestionBody,
  answerPath,
  answersPath,
  generateSuggestionsBody,
  suggestionPath,
} from './strategy.schemas.js';
import { StrategyService } from './strategy.service.js';
import { StrategySuggestionsService, suggestionNotFound } from './strategy-suggestions.service.js';
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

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
    const parsed = parse(
      generateSuggestionsBody,
      body === undefined ? {} : body,
      badRequest('Invalid suggestion request'),
    );
    return this.suggestions.generate(brandId, parsed.section_id);
  }

  @Get('suggestions')
  list(@Param() params: unknown) {
    return this.suggestions.list(this.brand(params).brandId);
  }

  @Post('suggestions/:suggestionId/accept')
  @HttpCode(200)
  accept(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, suggestionId } = this.suggestion(params);
    const parsed = parse(acceptSuggestionBody, body, badRequest('Invalid accept request'));
    return this.answers.accept(brandId, suggestionId, parsed.expected_revision);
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
    const path = parse(answerPath, params, notFound('Question not found'));
    return this.answers.getAnalysis(path.brandId, path.questionId);
  }

  private brand(params: unknown) {
    return parse(answersPath, params, brandNotFound);
  }

  private suggestion(params: unknown) {
    this.brand(params);
    return parse(suggestionPath, params, suggestionNotFound);
  }
}
