import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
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
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

function parseBrand(params: unknown) {
  return parse(factsPath, params, brandNotFound);
}

function parseFact(params: unknown) {
  parseBrand(params);
  return parse(factPath, params, notFound('Fact not found'));
}

@Controller('brands/:brandId/facts')
export class FactsController {
  constructor(private readonly service: FactsService) {}

  @Get('')
  list(@Param() params: unknown, @Query() query: unknown) {
    const { brandId } = parseBrand(params);
    const parsed = parse(factsQuery, query, badRequest('Invalid facts filter'));
    return this.service.list(brandId, parsed);
  }

  @Post('')
  create(@Param() params: unknown, @Body() body: unknown) {
    const { brandId } = parseBrand(params);
    const parsed = parse(createFactBody, body, badRequest('Invalid fact'));
    return this.service.create(brandId, parsed);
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
    const parsed = parse(updateFactBody, body, badRequest('Invalid fact'));
    return this.service.update(brandId, factId, parsed);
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
    const parsed = parse(factActionBody, body, badRequest('Invalid fact'));
    return this.service.act(brandId, factId, action, parsed);
  }
}
