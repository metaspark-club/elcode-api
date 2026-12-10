import { Body, Controller, Get, Header, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { IngestionService } from '../ingestion/ingestion.service.js';
import {
  createNoteBody,
  createSourceBody,
  listSourcesQuery,
  putSourceUsageBody,
  replacementTextBody,
  replaceSourceBody,
  sourceFilePath,
  sourceRevisionPath,
  sourcesPath,
} from './sources.schemas.js';
import { SourcesService } from './sources.service.js';
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

@Controller('brands/:brandId')
export class SourcesController {
  constructor(
    private readonly service: SourcesService,
    private readonly ingestion: IngestionService,
  ) {}

  @Get('processing')
  processing(@Param() params: unknown) {
    const { brandId } = parse(sourcesPath, params, brandNotFound);
    return this.ingestion.processing(brandId);
  }

  @Get('files/:fileId/revisions/:revision/passages')
  passages(@Param() params: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    return this.ingestion.passages(brandId, fileId, revision);
  }

  @Get('files/:fileId/revisions/:revision/evidence')
  evidence(@Param() params: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    return this.ingestion.evidence(brandId, fileId, revision);
  }

  @Get('files/:fileId/revisions/:revision/photo-description')
  photoDescription(@Param() params: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    return this.ingestion.photoDescription(brandId, fileId, revision);
  }

  @Post('files/:fileId/revisions/:revision/replacement-text')
  @HttpCode(202)
  replacementText(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    const { text } = parse(replacementTextBody, body, badRequest('Invalid replacement text'));
    return this.ingestion.replaceText(brandId, fileId, revision, text);
  }

  @Post('files/:fileId/revisions/:revision/retry')
  @HttpCode(202)
  retry(@Param() params: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    return this.ingestion.retry(brandId, fileId, revision);
  }

  @Get('files')
  list(@Param() params: unknown, @Query() query: unknown) {
    const { brandId } = parse(sourcesPath, params, brandNotFound);
    const { archived } = parse(listSourcesQuery, query, badRequest('Invalid archive filter'));
    return this.service.list(brandId, archived === 'true');
  }

  @Get('review-queue/files')
  reviewQueue(@Param() params: unknown) {
    const { brandId } = parse(sourcesPath, params, brandNotFound);
    return this.service.reviewQueue(brandId);
  }

  @Get('files/:fileId')
  detail(@Param() params: unknown) {
    const { brandId, fileId } = parse(sourceFilePath, params, notFound('File not found'));
    return this.service.detail(brandId, fileId);
  }

  @Post('files')
  @Header('Cache-Control', 'no-store')
  create(@Param() params: unknown, @Body() body: unknown) {
    const { brandId } = parse(sourcesPath, params, brandNotFound);
    return this.service.create(
      brandId,
      parse(createSourceBody, body, badRequest('Invalid file upload')),
    );
  }

  @Post('files/:fileId/revisions')
  @Header('Cache-Control', 'no-store')
  replace(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, fileId } = parse(sourceFilePath, params, notFound('File not found'));
    return this.service.replace(
      brandId,
      fileId,
      parse(replaceSourceBody, body, badRequest('Invalid replacement upload')),
    );
  }

  @Post('files/:fileId/revisions/:revision/complete')
  @HttpCode(200)
  complete(@Param() params: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    return this.service.complete(brandId, fileId, revision);
  }

  @Get('files/:fileId/revisions/:revision/download')
  @Header('Cache-Control', 'no-store')
  download(@Param() params: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    return this.service.download(brandId, fileId, revision);
  }

  @Get('files/:fileId/revisions/:revision/usage')
  getUsage(@Param() params: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    return this.service.getUsage(brandId, fileId, revision);
  }

  @Put('files/:fileId/revisions/:revision/usage')
  saveUsage(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, fileId, revision } = parse(
      sourceRevisionPath,
      params,
      notFound('File revision not found'),
    );
    return this.service.saveUsage(
      brandId,
      fileId,
      revision,
      parse(putSourceUsageBody, body, badRequest('Invalid usage decision')),
    );
  }

  @Post('notes')
  note(@Param() params: unknown, @Body() body: unknown) {
    const { brandId } = parse(sourcesPath, params, brandNotFound);
    return this.service.createNote(
      brandId,
      parse(createNoteBody, body, badRequest('Invalid pasted note')),
    );
  }

  @Post('files/:fileId/archive')
  @HttpCode(200)
  archive(@Param() params: unknown) {
    const { brandId, fileId } = parse(sourceFilePath, params, notFound('File not found'));
    return this.service.archive(brandId, fileId, true);
  }

  @Post('files/:fileId/restore')
  @HttpCode(200)
  restore(@Param() params: unknown) {
    const { brandId, fileId } = parse(sourceFilePath, params, notFound('File not found'));
    return this.service.archive(brandId, fileId, false);
  }
}
