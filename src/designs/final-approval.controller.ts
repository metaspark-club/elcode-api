import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { postPath } from '../content/posts.schemas.js';
import { finalApprovalBody } from './final-approval.schemas.js';
import { FinalApprovalService } from './final-approval.service.js';
import { badRequest, notFound, parse } from '../common/parse.js';

function parsePath(params: unknown) {
  return parse(postPath, params, notFound('Post not found'));
}

@Controller('brands/:brandId/posts/:postId/final-approval')
export class FinalApprovalController {
  constructor(private readonly service: FinalApprovalService) {}

  @Get()
  get(@Param() params: unknown) {
    const { brandId, postId } = parsePath(params);
    return this.service.get(brandId, postId);
  }

  @Post()
  @HttpCode(200)
  approve(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePath(params);
    const result = parse(finalApprovalBody, body, badRequest('Invalid final approval request'));
    return this.service.approve(brandId, postId, result);
  }

  @Get('download')
  download(@Param() params: unknown) {
    const { brandId, postId } = parsePath(params);
    return this.service.download(brandId, postId);
  }
}
