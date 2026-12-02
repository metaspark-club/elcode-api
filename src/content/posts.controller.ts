import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { createPostBody, postPath, postsPath, saveBriefBody } from './posts.schemas.js';
import { PostsService } from './posts.service.js';

function parseBrand(params: unknown) {
  const parsed = postsPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  return parsed.data;
}

function parsePost(params: unknown) {
  parseBrand(params);
  const parsed = postPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
  return parsed.data;
}

@Controller('brands/:brandId/posts')
export class PostsController {
  constructor(private readonly service: PostsService) {}

  @Get('')
  list(@Param() params: unknown) {
    return this.service.list(parseBrand(params).brandId);
  }

  @Post('')
  create(@Param() params: unknown, @Body() body: unknown) {
    const { brandId } = parseBrand(params);
    const parsed = createPostBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid post');
    return this.service.create(brandId, parsed.data);
  }

  @Get(':postId')
  get(@Param() params: unknown) {
    const { brandId, postId } = parsePost(params);
    return this.service.get(brandId, postId);
  }

  @Put(':postId/brief')
  @HttpCode(200)
  saveBrief(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const parsed = saveBriefBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid brief');
    return this.service.saveBrief(brandId, postId, parsed.data);
  }
}
