import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { createBrandBody } from './brands.schemas.js';
import { BrandsService } from './brands.service.js';

@Controller('brands')
export class BrandsController {
  constructor(private readonly brands: BrandsService) {}

  @Get()
  list() {
    return this.brands.list();
  }

  @Post()
  @HttpCode(201)
  create(@Body() body: unknown) {
    const parsed = createBrandBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid brand name');
    return this.brands.create(parsed.data.name);
  }
}
