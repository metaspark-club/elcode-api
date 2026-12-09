import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { postPath, postsPath } from '../content/posts.schemas.js';
import { libraryQuery, newLibraryDraftBody } from './library.schemas.js';
import { LibraryService } from './library.service.js';
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

function parsePost(params: unknown) {
  return parse(postPath, params, notFound('Post not found'));
}

@Controller('brands/:brandId/library')
export class LibraryController {
  constructor(private readonly service: LibraryService) {}

  @Get()
  list(@Param() params: unknown, @Query() query: unknown) {
    const path = parse(postsPath, params, brandNotFound);
    const result = parse(libraryQuery, query, badRequest('Invalid library query'));
    return this.service.list(path.brandId, result);
  }

  @Get(':postId')
  get(@Param() params: unknown) {
    const { brandId, postId } = parsePost(params);
    return this.service.get(brandId, postId);
  }

  @Post(':postId/new-draft')
  newDraft(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, postId } = parsePost(params);
    const result = parse(
      newLibraryDraftBody,
      body === undefined ? {} : body,
      badRequest('Invalid library draft request'),
    );
    return this.service.newDraft(brandId, postId, result.name);
  }
}
