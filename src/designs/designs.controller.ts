import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { postPath, postsPath } from '../content/posts.schemas.js';
import { DesignAssetsService } from './design-assets.service.js';
import { DesignAiService } from './design-ai.service.js';
import { DesignGenerationService } from './design-generation.service.js';
import {
  designAssetsQuery,
  designBackgroundBody,
  designCommentBody,
  designRemoveBackgroundBody,
  designRewriteBody,
  designRevisionBody,
  designVersionPath,
  generateVisualBody,
  saveDesignDraftBody,
} from './designs.schemas.js';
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
  constructor(
    private readonly service: DesignsService,
    private readonly generation: DesignGenerationService,
    private readonly ai: DesignAiService,
  ) {}

  @Post('ai/comment')
  @HttpCode(202)
  comment(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.ai.start(brandId, postId, {
      kind: 'comment',
      ...parse(designCommentBody, body, invalidBody()),
    });
  }

  @Post('ai/background')
  @HttpCode(202)
  background(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.ai.start(brandId, postId, {
      kind: 'background',
      ...parse(designBackgroundBody, body, invalidBody()),
    });
  }

  @Post('ai/rewrite')
  @HttpCode(202)
  rewrite(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.ai.start(brandId, postId, {
      kind: 'rewrite',
      ...parse(designRewriteBody, body, invalidBody()),
    });
  }

  @Post('ai/remove-background')
  @HttpCode(202)
  removeBackground(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.ai.start(brandId, postId, {
      kind: 'remove_background',
      ...parse(designRemoveBackgroundBody, body, invalidBody()),
    });
  }

  @Get('ai/latest')
  getAiRun(@Param() params: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.ai.get(brandId, postId);
  }

  @Post('ai/latest/cancel')
  @HttpCode(200)
  cancelAiRun(@Param() params: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.ai.cancel(brandId, postId);
  }

  @Post('generate')
  @HttpCode(202)
  generate(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.generation.generate(
      brandId,
      postId,
      parse(generateVisualBody, body ?? {}, invalidBody()),
    );
  }

  @Get('generation')
  getGeneration(@Param() params: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.generation.get(brandId, postId);
  }

  @Post('generation/cancel')
  @HttpCode(200)
  cancelGeneration(@Param() params: unknown) {
    const { brandId, postId } = parse(postPath, params, missingDesign());
    return this.generation.cancel(brandId, postId);
  }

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

  @Post('versions/:number/render')
  @HttpCode(202)
  retryRender(@Param() params: unknown) {
    const { brandId, postId, number } = parse(designVersionPath, params, missingVersion());
    return this.service.retryRender(brandId, postId, number);
  }

  @Post('versions/:number/restore')
  @HttpCode(200)
  restoreVersion(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId, number } = parse(designVersionPath, params, missingVersion());
    const { expected_revision } = parse(designRevisionBody, body, invalidBody());
    return this.service.restoreVersion(brandId, postId, number, expected_revision);
  }
}

@Controller('brands/:brandId/design-assets')
export class DesignAssetsController {
  constructor(private readonly service: DesignAssetsService) {}

  @Get()
  get(@Param() params: unknown, @Query() query: unknown) {
    const { brandId } = parse(postsPath, params, new ApiError(404, 'NOT_FOUND', 'Brand not found'));
    const { ids } = parse(designAssetsQuery, query, invalidBody());
    return this.service.get(brandId, ids);
  }
}
