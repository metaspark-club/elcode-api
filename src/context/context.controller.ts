import { Controller, Get, Param } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { postPath, postsPath } from '../content/posts.schemas.js';
import { ContextBuilder } from './context-builder.service.js';

@Controller('brands/:brandId/posts/:postId/context')
export class ContextController {
  constructor(private readonly builder: ContextBuilder) {}

  /** What a content operation would receive for the post's current brief revision (D-35). */
  @Get('')
  async preview(@Param() params: unknown) {
    if (!postsPath.safeParse(params).success)
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const parsed = postPath.safeParse(params);
    if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Post not found');
    const context = await this.builder.build(parsed.data.brandId, parsed.data.postId);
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
