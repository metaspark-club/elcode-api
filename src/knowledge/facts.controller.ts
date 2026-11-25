import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import type { FactAction } from './facts.rules.js';
import {
  createFactBody,
  factActionBody,
  factPath,
  factsPath,
  factsQuery,
  updateFactBody,
} from './facts.schemas.js';
import { FactsService } from './facts.service.js';

function parseBrand(params: unknown) {
  const parsed = factsPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  return parsed.data;
}

function parseFact(params: unknown) {
  parseBrand(params);
  const parsed = factPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
  return parsed.data;
}

@Controller('brands/:brandId/facts')
export class FactsController {
  constructor(private readonly service: FactsService) {}

  @Get('')
  list(@Param() params: unknown, @Query() query: unknown) {
    const { brandId } = parseBrand(params);
    const parsed = factsQuery.safeParse(query);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid facts filter');
    return this.service.list(brandId, parsed.data);
  }

  @Post('')
  create(@Param() params: unknown, @Body() body: unknown) {
    const { brandId } = parseBrand(params);
    const parsed = createFactBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.create(brandId, parsed.data);
  }

  @Get(':factId')
  get(@Param() params: unknown) {
    const { brandId, factId } = parseFact(params);
    return this.service.get(brandId, factId);
  }

  @Put(':factId')
  @HttpCode(200)
  update(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, factId } = parseFact(params);
    const parsed = updateFactBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.update(brandId, factId, parsed.data);
  }

  @Post(':factId/confirm')
  @HttpCode(200)
  confirm(@Param() params: unknown, @Body() body: unknown) {
    return this.act(params, body, 'confirm');
  }

  @Post(':factId/retire')
  @HttpCode(200)
  retire(@Param() params: unknown, @Body() body: unknown) {
    return this.act(params, body, 'retire');
  }

  @Post(':factId/restore')
  @HttpCode(200)
  restore(@Param() params: unknown, @Body() body: unknown) {
    return this.act(params, body, 'restore');
  }

  private act(params: unknown, body: unknown, action: FactAction) {
    const { brandId, factId } = parseFact(params);
    const parsed = factActionBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.act(brandId, factId, action, parsed.data);
  }
}
