import { Body, Controller, Get, HttpCode, Param, Put } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { strategySections } from './question-catalog.js';
import { answerPath, answersPath, saveAnswerBody } from './strategy.schemas.js';
import { StrategyService } from './strategy.service.js';

@Controller()
export class StrategyController {
  constructor(private readonly service: StrategyService) {}

  @Get('strategy/questions')
  questions() {
    return { sections: strategySections };
  }

  @Get('brands/:brandId/strategy/answers')
  list(@Param() params: unknown) {
    const parsed = answersPath.safeParse(params);
    if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    return this.service.list(parsed.data.brandId);
  }

  @Put('brands/:brandId/strategy/answers/:questionId')
  @HttpCode(200)
  save(@Param() params: unknown, @Body() body: unknown) {
    if (!answersPath.safeParse(params).success)
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const path = answerPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Question not found');
    const parsed = saveAnswerBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid answer');
    return this.service.save(path.data.brandId, path.data.questionId, parsed.data);
  }
}
