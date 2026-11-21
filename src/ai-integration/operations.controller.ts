import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { validateOperationInput } from '@elcode-org/contracts';
import type { SystemEchoInput } from '@elcode-org/contracts';
import { ApiError } from '../common/errors/api.error.js';
import { OperationsService } from './operations.service.js';
import { createBody, operationPath, uuid } from './operations.schemas.js';

function parseOperationPath(params: unknown) {
  const result = operationPath.safeParse(params);
  if (!result.success) throw new ApiError(404, 'NOT_FOUND', 'Operation not found');
  return result.data;
}

@Controller('brands/:brandId/operations')
export class OperationsController {
  constructor(private readonly operations: OperationsService) {}

  @Post()
  @HttpCode(202)
  create(@Param('brandId') brandId: string, @Body() body: unknown) {
    const brand = uuid.safeParse(brandId);
    if (!brand.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid brand ID');
    const parsed = createBody.safeParse(body);
    if (!parsed.success || !validateOperationInput(parsed.data.type, parsed.data.input).valid) {
      throw new ApiError(400, 'BAD_REQUEST', 'Invalid operation input');
    }
    return this.operations.create(brand.data, {
      type: parsed.data.type,
      input: parsed.data.input as SystemEchoInput,
      expectedRevision: parsed.data.expected_revision,
      requestId: parsed.data.request_id,
    });
  }

  @Get(':operationId')
  get(@Param() params: unknown) {
    const { brandId, operationId } = parseOperationPath(params);
    return this.operations.get(brandId, operationId);
  }

  @Post(':operationId/cancel')
  @HttpCode(200)
  cancel(@Param() params: unknown) {
    const { brandId, operationId } = parseOperationPath(params);
    return this.operations.cancel(brandId, operationId);
  }
}
