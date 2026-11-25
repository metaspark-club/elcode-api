import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import {
  confirmFactBody,
  createFactBody,
  factPath,
  factsPath,
  factsQuery,
  patchFactBody,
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

  @Post()
  create(@Param() params: unknown, @Body() body: unknown) {
    const { brandId } = parseBrand(params);
    const parsed = createFactBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.service.create(brandId, parsed.data);
  }

  @Get()
  list(@Param() params: unknown, @Query() query: unknown) {
    const { brandId } = parseBrand(params);
    const parsed = factsQuery.safeParse(query);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid facts filter');
    return this.service.list(brandId, parsed.data);
  }

  @Get(':factId')
  get(@Param() params: unknown) {
    const { brandId, factId } = parseFact(params);
    return this.service.get(brandId, factId);
  }

  @Patch(':factId')
  patch(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, factId } = parseFact(params);
    const parsed = patchFactBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact edit');
    return this.service.patch(brandId, factId, parsed.data);
  }

  @Post(':factId/confirm')
  @HttpCode(200)
  confirm(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, factId } = parseFact(params);
    const parsed = confirmFactBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact confirmation');
    return this.service.confirm(brandId, factId, parsed.data);
  }
}
