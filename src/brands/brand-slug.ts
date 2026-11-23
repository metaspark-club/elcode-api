export const BRAND_SLUG_MAX_LENGTH = 64;

/** Derives the URL slug from a brand name; '' when the name has no Latin letter or digit. */
export function slugifyBrandName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, BRAND_SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
}
