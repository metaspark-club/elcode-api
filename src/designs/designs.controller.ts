import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { postPath } from '../content/posts.schemas.js';
import { designRevisionBody, designVersionPath, saveDesignDraftBody } from './designs.schemas.js';
import { DesignsService } from './designs.service.js';

function parse<T>(schema: z.ZodType<T>, input: unknown, error: ApiError) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw error;
  return parsed.data;
}

const invalidBody = () => new ApiError(400, 'BAD_REQUEST', 'Invalid design request');
const missingDesign = () => new ApiError(404, 'NOT_FOUND', 'Design not found');
const missingVersion = () => new ApiError(404, 'NOT_FOUND', 'Design version not found');

@Controller('brands/:brandId/posts/:postId/design')
export class DesignsController {
  constructor(private readonly service: DesignsService) {}

  @Get()
  get(@Param() params: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.service.get(brandId, postId);
  }

  @Put('draft')
  saveDraft(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    const { expected_revision, document } = parse(saveDesignDraftBody, body, invalidBody());
    return this.service.saveDraft(brandId, postId, expected_revision, document);
  }

  @Post('versions')
  freezeVersion(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    const { expected_revision } = parse(designRevisionBody, body, invalidBody());
    return this.service.freezeVersion(brandId, postId, expected_revision);
  }

  @Get('versions/:number')
  getVersion(@Param() params: unknown) {
    const { brandId, postId, number } = parse(designVersionPath, params, missingVersion());
    return this.service.getVersion(brandId, postId, number);
  }

  @Post('versions/:number/restore')
  @HttpCode(200)
  restoreVersion(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId, number } = parse(designVersionPath, params, missingVersion());
    const { expected_revision } = parse(designRevisionBody, body, invalidBody());
    return this.service.restoreVersion(brandId, postId, number, expected_revision);
  }
}
