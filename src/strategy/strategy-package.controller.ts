import { Body, Controller, Get, HttpCode, Param, Post, StreamableFile } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { StrategyPackageService } from './strategy-package.service.js';
import {
  answersPath,
  publishBody,
  reviewBody,
  sectionPath,
  strategyExport,
  versionPath,
} from './strategy.schemas.js';

@Controller('brands/:brandId/strategy')
export class StrategyPackageController {
  constructor(private readonly service: StrategyPackageService) {}

  @Get('export.md')
  async exportMarkdown(@Param() params: unknown) {
    const path = answersPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const markdown = await this.service.exportMarkdown(path.data.brandId);
    return new StreamableFile(Buffer.from(markdown, 'utf8'), {
      type: strategyExport.mediaType + '; charset=utf-8',
      disposition: strategyExport.disposition,
    });
  }

  @Get('package')
  packageStatus(@Param() params: unknown) {
    const path = answersPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    return this.service.packageStatus(path.data.brandId);
  }
  @Post('sections/:sectionId/review')
  @HttpCode(200)
  review(@Param() params: unknown, @Body() body: unknown) {
    if (!answersPath.safeParse(params).success)
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const path = sectionPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Section not found');
    const parsed = reviewBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid review');
    return this.service.review(path.data.brandId, path.data.sectionId, parsed.data);
  }
  @Post('versions')
  @HttpCode(201)
  publish(@Param() params: unknown, @Body() body: unknown) {
    const path = answersPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const parsed = publishBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid publish request');
    return this.service.publish(path.data.brandId, parsed.data);
  }
  @Get('versions')
  listVersions(@Param() params: unknown) {
    const path = answersPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    return this.service.listVersions(path.data.brandId);
  }
  @Get('versions/:versionNumber')
  getVersion(@Param() params: unknown) {
    if (!answersPath.safeParse(params).success)
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const path = versionPath.safeParse(params);
    if (!path.success) throw new ApiError(404, 'NOT_FOUND', 'Version not found');
    return this.service.getVersion(path.data.brandId, path.data.versionNumber);
  }
}
