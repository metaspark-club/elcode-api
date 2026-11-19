import { formatDatabaseError } from '../src/db/database-error.js';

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
