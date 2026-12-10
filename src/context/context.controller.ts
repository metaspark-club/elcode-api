import { Controller, Get, Param } from '@nestjs/common';
import { postPath, postsPath } from '../content/posts.schemas.js';
import { ContextBuilder } from './context-builder.service.js';
import { brandNotFound, notFound, parse } from '../common/parse.js';

@Controller('brands/:brandId/posts/:postId/context')
export class ContextController {
  constructor(private readonly builder: ContextBuilder) {}

  /** What a content operation would receive for the post's current brief revision (D-35). */
  @Get('')
  async preview(@Param() params: unknown) {
    parse(postsPath, params, brandNotFound);
    const parsed = parse(postPath, params, notFound('Post not found'));
    const context = await this.builder.build(parsed.brandId, parsed.postId);
    return {
      post_id: context.postId,
      brief_revision: context.briefRevision,
      package_version: context.packageVersion,
      content_hash: context.snapshot.content_hash,
      depends_on: context.dependsOn,
      snapshot: context.snapshot,
    };
  }
}
