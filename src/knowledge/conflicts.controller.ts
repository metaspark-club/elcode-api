import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  conflictPath,
  conflictsPath,
  dismissConflictBody,
  resolveConflictBody,
} from './conflicts.schemas.js';
import { ConflictsService } from './conflicts.service.js';
import { badRequest, brandNotFound, notFound, parse } from '../common/parse.js';

function parseBrand(params: unknown) {
  return parse(conflictsPath, params, brandNotFound);
}

function parseConflict(params: unknown) {
  parseBrand(params);
  return parse(conflictPath, params, notFound('Conflict not found'));
}

@Controller('brands/:brandId/conflicts')
export class ConflictsController {
  constructor(private readonly service: ConflictsService) {}

  @Get()
  list(@Param() params: unknown) {
    return this.service.list(parseBrand(params).brandId);
  }

  @Post('detect')
  @HttpCode(202)
  detect(@Param() params: unknown) {
    return this.service.detect(parseBrand(params).brandId);
  }

  @Post(':conflictId/resolve')
  @HttpCode(200)
  resolve(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, conflictId } = parseConflict(params);
    const parsed = parse(resolveConflictBody, body, badRequest('Invalid conflict resolution'));
    return this.service.resolve(brandId, conflictId, parsed);
  }

  @Post(':conflictId/dismiss')
  @HttpCode(200)
  dismiss(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, conflictId } = parseConflict(params);
    const parsed = parse(dismissConflictBody, body, badRequest('Invalid conflict dismissal'));
    return this.service.dismiss(brandId, conflictId, parsed.expected_revision);
  }
}
