import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { postPath } from '../content/posts.schemas.js';
import { finalApprovalBody } from './final-approval.schemas.js';
import { FinalApprovalService } from './final-approval.service.js';

function parsePath(params: unknown) {
  const result = postPath.safeParse(params);
  if (!result.success) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
  return result.data;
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
    const result = finalApprovalBody.safeParse(body);
    if (!result.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid final approval request');
    return this.service.approve(brandId, postId, result.data);
  }

  @Get('download')
  download(@Param() params: unknown) {
    const { brandId, postId } = parsePath(params);
    return this.service.download(brandId, postId);
  }
}
