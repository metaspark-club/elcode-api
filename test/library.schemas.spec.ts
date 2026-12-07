import { libraryQuery, newLibraryDraftBody } from '../src/designs/library.schemas.js';

describe('library request validation', () => {
  it('preserves literal searches and exact tag spelling', () => {
    const query = {
      q: '50%_',
      tag: ' Announcements ',
      limit: '100',
      cursor: '9223372036854775807',
    };
    expect(libraryQuery.parse(query)).toEqual(query);
    expect(libraryQuery.parse({ q: '', tag: '' })).toEqual({ q: '', tag: '' });
    expect(libraryQuery.parse({})).toEqual({});
  });

  it.each([
    { q: ['spring', 'summer'] },
    { q: '\0' },
    { tag: '\ud800' },
    { limit: '0' },
    { limit: '101' },
    { cursor: '9223372036854775808' },
    { cursor: 'malformed' },
  ])('rejects invalid queries (%j)', (query) => {
    expect(libraryQuery.safeParse(query).success).toBe(false);
  });

  it('accepts an optional post name with the same validation as post creation', () => {
    expect(newLibraryDraftBody.parse({})).toEqual({});
    expect(newLibraryDraftBody.parse({ name: '  Spring draft  ' })).toEqual({
      name: 'Spring draft',
    });
    expect(newLibraryDraftBody.safeParse({ name: ' ' }).success).toBe(false);
    expect(newLibraryDraftBody.safeParse({ package_version: 2 }).success).toBe(false);
    expect(newLibraryDraftBody.safeParse(null).success).toBe(false);
  });
});
