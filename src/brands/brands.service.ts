import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { DuplicateRecordError } from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { brands } from '../db/schema/brands.js';
import { slugifyBrandName } from './brand-slug.js';

export interface PublicBrand {
  id: string;
  slug: string;
  name: string;
  created_at: string;
}

@Injectable()
export class BrandsService {
  constructor(private readonly brands: BrandsRepository) {}

  async list(): Promise<{ brands: PublicBrand[] }> {
    return { brands: (await this.brands.list()).map((row) => this.serialize(row)) };
  }

  async create(name: string): Promise<PublicBrand> {
    const slug = slugifyBrandName(name);
    if (slug === '') {
      throw new ApiError(400, 'BAD_REQUEST', 'The brand name needs at least one letter or digit.');
    }
    try {
      return this.serialize(await this.brands.create({ slug, name }));
    } catch (error) {
      if (error instanceof DuplicateRecordError) {
        throw new ApiError(
          409,
          'BRAND_EXISTS',
          'A brand with this name, or one too similar to it, already exists.',
        );
      }
      throw error;
    }
  }

  private serialize(row: typeof brands.$inferSelect): PublicBrand {
    return { id: row.id, slug: row.slug, name: row.name, created_at: row.createdAt.toISOString() };
  }
}
