import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { validateOperationInput } from '@elcode-org/contracts';
import type { SystemEchoInput } from '@elcode-org/contracts';
import { OperationsService } from './operations.service.js';
import { createBody, operationPath, uuid } from './operations.schemas.js';
import { badRequest, notFound, parse } from '../common/parse.js';

const invalidInput = badRequest('Invalid operation input');

function parseOperationPath(params: unknown) {
  return parse(operationPath, params, notFound('Operation not found'));
}

@Controller('brands/:brandId/operations')
export class OperationsController {
  constructor(private readonly operations: OperationsService) {}

  @Post()
  @HttpCode(202)
  create(@Param('brandId') brandId: string, @Body() body: unknown) {
    const brand = parse(uuid, brandId, badRequest('Invalid brand ID'));
    const parsed = parse(createBody, body, invalidInput);
    if (!validateOperationInput(parsed.type, parsed.input).valid) throw invalidInput();
    return this.operations.create(brand, {
      type: parsed.type,
      input: parsed.input as SystemEchoInput,
      expectedRevision: parsed.expected_revision,
      requestId: parsed.request_id,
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
