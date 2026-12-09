import { Body, Controller, Get, HttpCode, Param, Put } from '@nestjs/common';
import { strategySections } from './question-catalog.js';
import { answerPath, answersPath, saveAnswerBody } from './strategy.schemas.js';
import { StrategyService } from './strategy.service.js';
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

@Controller()
export class StrategyController {
  constructor(private readonly service: StrategyService) {}

  @Get('strategy/questions')
  questions() {
    return { sections: strategySections };
  }

  @Get('brands/:brandId/strategy/answers')
  list(@Param() params: unknown) {
    const parsed = parse(answersPath, params, brandNotFound);
    return this.service.list(parsed.brandId);
  }

  @Put('brands/:brandId/strategy/answers/:questionId')
  @HttpCode(200)
  save(@Param() params: unknown, @Body() body: unknown) {
    parse(answersPath, params, brandNotFound);
    const path = parse(answerPath, params, notFound('Question not found'));
    const parsed = parse(saveAnswerBody, body, badRequest('Invalid answer'));
    return this.service.save(path.brandId, path.questionId, parsed);
  }
}
