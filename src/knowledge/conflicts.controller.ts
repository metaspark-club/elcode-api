import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import {
  conflictPath,
  conflictsPath,
  dismissConflictBody,
  resolveConflictBody,
} from './conflicts.schemas.js';
import { ConflictsService } from './conflicts.service.js';

function parseBrand(params: unknown) {
  const parsed = conflictsPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  return parsed.data;
}

function parseConflict(params: unknown) {
  parseBrand(params);
  const parsed = conflictPath.safeParse(params);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Conflict not found');
  return parsed.data;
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
    const parsed = resolveConflictBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid conflict resolution');
    return this.service.resolve(brandId, conflictId, parsed.data);
  }

  @Post(':conflictId/dismiss')
  @HttpCode(200)
  dismiss(@Param() params: unknown, @Body() body: unknown) {
    const { brandId, conflictId } = parseConflict(params);
    const parsed = dismissConflictBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid conflict dismissal');
    return this.service.dismiss(brandId, conflictId, parsed.data.expected_revision);
  }
}
