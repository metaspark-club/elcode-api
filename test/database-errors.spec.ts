import { formatDatabaseError, isUniqueViolation } from '../src/db/database-error.js';

it('recognizes a wrapped unique violation only for the named constraint', () => {
  const cause = Object.assign(new Error('duplicate key'), {
    code: '23505',
    constraint: 'brands_slug_unique',
  });
  const wrapper = new Error('Failed query', { cause });
  expect(isUniqueViolation(wrapper, 'brands_slug_unique')).toBe(true);
  expect(isUniqueViolation(cause, 'brands_slug_unique')).toBe(true);
  expect(isUniqueViolation(wrapper, 'other_unique')).toBe(false);
  expect(
    isUniqueViolation({ code: '23503', constraint: 'brands_slug_unique' }, 'brands_slug_unique'),
  ).toBe(false);
  expect(isUniqueViolation(null, 'brands_slug_unique')).toBe(false);
  const cycle: { cause?: unknown } = {};
  cycle.cause = cycle;
  expect(isUniqueViolation(cycle, 'brands_slug_unique')).toBe(false);
});

it('reports the underlying Postgres message and code without the wrapper query or URL', () => {
  const url = 'postgresql://user:secret@localhost:55432/database';
  const cause = Object.assign(new Error('password authentication failed for user "user"'), {
    code: '28P01',
  });
  const wrapper = new Error(`Failed query against ${url}`, { cause });
  expect(formatDatabaseError(wrapper, url)).toBe(
    'password authentication failed for user "user" (code: 28P01)',
  );
});
it('redacts connection URLs in error messages', () => {
  const url = 'postgresql://user:secret@localhost:55432/database';
  const message = formatDatabaseError(
    new Error(`Cannot connect to ${url} or postgres://other:secret@localhost/db`),
    url,
  );
  expect(message).toBe('Cannot connect to [REDACTED] or [REDACTED]');
  expect(message).not.toContain('secret');
});
it('handles non-Error failures without serializing arbitrary objects', () => {
  expect(formatDatabaseError({ password: 'secret' }, 'postgresql://user:secret@localhost/db')).toBe(
    'Unknown database error',
  );
});
