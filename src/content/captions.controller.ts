import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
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
import { badRequest, notFound, parse } from '../common/parse.js';

function parsePost(params: unknown) {
  return parse(postPath, params, notFound('Post not found'));
}

function parseRewrite(params: unknown) {
  return parse(rewritePath, params, notFound('Rewrite not found'));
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
    const parsed = parse(generateCaptionsBody, body, badRequest('Invalid caption request'));
    return this.service.generate(brandId, postId, parsed);
  }

  @Put('caption')
  save(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const parsed = parse(saveCaptionBody, body, badRequest('Invalid caption'));
    return this.service.save(brandId, postId, parsed);
  }

  @Post('caption/approve')
  @HttpCode(200)
  approve(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const parsed = parse(approveCaptionBody, body, badRequest('Invalid approval'));
    return this.service.approve(brandId, postId, parsed.expected_revision);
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
    const parsed = parse(rewriteCaptionBody, body, badRequest('Invalid rewrite request'));
    return this.service.requestRewrite(brandId, postId, parsed);
  }

  @Post('caption/rewrites/:rewriteId/apply')
  @HttpCode(200)
  applyRewrite(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId, rewriteId } = parseRewrite(params);
    const parsed = parse(applyRewriteBody, body, badRequest('Invalid option'));
    return this.service.applyRewrite(brandId, postId, rewriteId, parsed);
  }

  @Post('caption/rewrites/:rewriteId/cancel')
  @HttpCode(200)
  cancelRewrite(@Param() params: unknown) {
    const { brandId, postId, rewriteId } = parseRewrite(params);
    return this.service.cancelRewrite(brandId, postId, rewriteId);
  }
}
