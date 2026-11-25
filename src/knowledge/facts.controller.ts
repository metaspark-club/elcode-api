import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import {
  createFactBody,
  factActionBody,
  factPath,
  factsPath,
  updateFactBody,
} from './facts.schemas.js';
import { FactsService } from './facts.service.js';

@Controller('brands/:brandId/facts')
export class FactsController {
  constructor(private readonly service: FactsService) {}
  @Get('')
  list(@Param() params: unknown) {
    const path = factsPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    return this.service.list(path.data.brandId);
  }
  @Post('')
  create(@Param() params: unknown, @Body() body: unknown) {
    const path = factsPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const parsed = createFactBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.create(path.data.brandId, parsed.data);
  }
  @Put(':factId')
  @HttpCode(200)
  update(@Param() params: unknown, @Body() body: unknown) {
    if (!factsPath.safeParse(params).success)
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const path = factPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    const parsed = updateFactBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.update(path.data.brandId, path.data.factId, parsed.data);
  }
  @Post(':factId/confirm')
  @HttpCode(200)
  confirm(@Param() params: unknown, @Body() body: unknown) {
    if (!factsPath.safeParse(params).success)
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const path = factPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    const parsed = factActionBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.act(path.data.brandId, path.data.factId, 'confirm', parsed.data);
  }
  @Post(':factId/retire')
  @HttpCode(200)
  retire(@Param() params: unknown, @Body() body: unknown) {
    if (!factsPath.safeParse(params).success)
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const path = factPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    const parsed = factActionBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.act(path.data.brandId, path.data.factId, 'retire', parsed.data);
  }
  @Post(':factId/restore')
  @HttpCode(200)
  restore(@Param() params: unknown, @Body() body: unknown) {
    if (!factsPath.safeParse(params).success)
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const path = factPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    const parsed = factActionBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.act(path.data.brandId, path.data.factId, 'restore', parsed.data);
  }
}
