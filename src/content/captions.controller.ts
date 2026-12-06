import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import {
  applyRewriteBody,
  approveCaptionBody,
  generateCaptionsBody,
  rewriteCaptionBody,
  rewritePath,
  saveCaptionBody,
} from './captions.schemas.js';
import { CaptionsService } from './captions.service.js';
import { postPath } from './posts.schemas.js';

function parsePost(params: unknown) {
  const parsed = postPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
  return parsed.data;
}

function parseRewrite(params: unknown) {
  const parsed = rewritePath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Rewrite not found');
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

  @Post('captions/cancel')
  @HttpCode(200)
  cancelCaptions(@Param() params: unknown) {
    const { brandId, postId } = parsePost(params);
    return this.service.cancelCaptions(brandId, postId);
  }

  @Post('caption/rewrites')
  @HttpCode(202)
  rewrite(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const parsed = rewriteCaptionBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid rewrite request');
    return this.service.requestRewrite(brandId, postId, parsed.data);
  }

  @Post('caption/rewrites/:rewriteId/apply')
  @HttpCode(200)
  applyRewrite(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId, rewriteId } = parseRewrite(params);
    const parsed = applyRewriteBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid option');
    return this.service.applyRewrite(brandId, postId, rewriteId, parsed.data);
  }

  @Post('caption/rewrites/:rewriteId/cancel')
  @HttpCode(200)
  cancelRewrite(@Param() params: unknown) {
    const { brandId, postId, rewriteId } = parseRewrite(params);
    return this.service.cancelRewrite(brandId, postId, rewriteId);
  }
}
