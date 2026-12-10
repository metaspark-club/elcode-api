import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { createBrandBody } from './brands.schemas.js';
import { BrandsService } from './brands.service.js';
import { badRequest, parse } from '../common/parse.js';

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
    const parsed = parse(createBrandBody, body, badRequest('Invalid brand name'));
    return this.brands.create(parsed.name);
  }
}
