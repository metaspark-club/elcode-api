import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { approveCaptionBody, generateCaptionsBody, saveCaptionBody } from './captions.schemas.js';
import { CaptionsService } from './captions.service.js';
import { postPath } from './posts.schemas.js';

function parsePost(params: unknown) {
  const parsed = postPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
  return parsed.data;
}

@Controller('brands/:brandId/posts/:postId')
export class CaptionsController {
  constructor(private readonly service: CaptionsService) {}

  @Get('captions')
  get(@Param() params: unknown) {
    const { brandId, postId } = parsePost(params);
    return this.service.get(brandId, postId);
  }

  @Post('captions')
  @HttpCode(202)
  generate(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const parsed = generateCaptionsBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid caption request');
    return this.service.generate(brandId, postId, parsed.data);
  }

  @Put('caption')
  save(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const parsed = saveCaptionBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid caption');
    return this.service.save(brandId, postId, parsed.data);
  }

  @Post('caption/approve')
  @HttpCode(200)
  approve(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const parsed = approveCaptionBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid approval');
    return this.service.approve(brandId, postId, parsed.data.expected_revision);
  }
}
