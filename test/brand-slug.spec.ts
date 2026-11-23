import { slugifyBrandName } from '../src/brands/brand-slug.js';

it.each([
  ['EL-OS Sport', 'el-os-sport'],
  ['ELCODER', 'elcoder'],
  ['  Café   Crème ', 'cafe-creme'],
  ['!!!', ''],
  ['مرحبا', ''],
  ['a--b__c', 'a-b-c'],
])('derives the slug for %s', (name, slug) => {
  expect(slugifyBrandName(name)).toBe(slug);
});

it('limits a 100-character name to 64 characters without a trailing hyphen', () => {
  const slug = slugifyBrandName(`${'a'.repeat(63)} ${'b'.repeat(36)}`);
  expect(slug).toBe('a'.repeat(63));
  expect(slug.length).toBeLessThanOrEqual(64);
  expect(slug).not.toMatch(/-$/);
});
