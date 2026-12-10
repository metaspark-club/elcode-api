import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { createPostBody, postPath, postsPath, saveBriefBody } from './posts.schemas.js';
import { PostsService } from './posts.service.js';
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

function parseBrand(params: unknown) {
  return parse(postsPath, params, brandNotFound);
}

function parsePost(params: unknown) {
  parseBrand(params);
  return parse(postPath, params, notFound('Post not found'));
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
    const parsed = parse(createPostBody, body, badRequest('Invalid post'));
    return this.service.create(brandId, parsed);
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
    const parsed = parse(saveBriefBody, body, badRequest('Invalid brief'));
    return this.service.saveBrief(brandId, postId, parsed);
  }
}
