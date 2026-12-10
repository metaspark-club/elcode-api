import { Body, Controller, Get, HttpCode, Param, Post, StreamableFile } from '@nestjs/common';
import { StrategyPackageService } from './strategy-package.service.js';
import {
  answersPath,
  publishBody,
  reviewBody,
  sectionPath,
  strategyExport,
  versionPath,
} from './strategy.schemas.js';
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

@Controller('brands/:brandId/strategy')
export class StrategyPackageController {
  constructor(private readonly service: StrategyPackageService) {}

  @Get('export.md')
  async exportMarkdown(@Param() params: unknown) {
    const path = parse(answersPath, params, brandNotFound);
    const markdown = await this.service.exportMarkdown(path.brandId);
    return new StreamableFile(Buffer.from(markdown, 'utf8'), {
      type: strategyExport.mediaType + '; charset=utf-8',
      disposition: strategyExport.disposition,
    });
  }

  @Get('package')
  packageStatus(@Param() params: unknown) {
    const path = parse(answersPath, params, brandNotFound);
    return this.service.packageStatus(path.brandId);
  }
  @Post('sections/:sectionId/review')
  @HttpCode(200)
  review(@Param() params: unknown, @Body() body: unknown) {
    parse(answersPath, params, brandNotFound);
    const path = parse(sectionPath, params, notFound('Section not found'));
    const parsed = parse(reviewBody, body, badRequest('Invalid review'));
    return this.service.review(path.brandId, path.sectionId, parsed);
  }
  @Post('versions')
  @HttpCode(201)
  publish(@Param() params: unknown, @Body() body: unknown) {
    const path = parse(answersPath, params, brandNotFound);
    const parsed = parse(publishBody, body, badRequest('Invalid publish request'));
    return this.service.publish(path.brandId, parsed);
  }
  @Get('versions')
  listVersions(@Param() params: unknown) {
    const path = parse(answersPath, params, brandNotFound);
    return this.service.listVersions(path.brandId);
  }
  @Get('versions/:versionNumber')
  getVersion(@Param() params: unknown) {
    parse(answersPath, params, brandNotFound);
    const path = parse(versionPath, params, notFound('Version not found'));
    return this.service.getVersion(path.brandId, path.versionNumber);
  }
}
