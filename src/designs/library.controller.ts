import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { postPath, postsPath } from '../content/posts.schemas.js';
import { libraryQuery, newLibraryDraftBody } from './library.schemas.js';
import { LibraryService } from './library.service.js';

function parsePost(params: unknown) {
  const result = postPath.safeParse(params);
  if (!result.success) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
  return result.data;
}

@Controller('brands/:brandId/library')
export class LibraryController {
  constructor(private readonly service: LibraryService) {}

  @Get()
  list(@Param() params: unknown, @Query() query: unknown) {
    const path = postsPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const result = libraryQuery.safeParse(query);
    if (!result.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid library query');
    return this.service.list(path.data.brandId, result.data);
  }

  @Get(':postId')
  get(@Param() params: unknown) {
    const { brandId, postId } = parsePost(params);
    return this.service.get(brandId, postId);
  }

  @Post(':postId/new-draft')
  newDraft(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const result = newLibraryDraftBody.safeParse(body === undefined ? {} : body);
    if (!result.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid library draft request');
    return this.service.newDraft(brandId, postId, result.data.name);
  }
}
