/** True when a (possibly Drizzle-wrapped) driver error is a unique violation of `constraint`. */
export function isUniqueViolation(error: unknown, constraint: string): boolean {
  const seen = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      'code' in current &&
      current.code === '23505' &&
      'constraint' in current &&
      current.constraint === constraint
    )
      return true;
    if (!('cause' in current)) break;
    current = current.cause;
  }
  return false;
}

/** The first string `code` on the error or its `cause` chain, such as a Postgres SQLSTATE. */
export function databaseErrorCode(error: unknown): string | undefined {
  const seen = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if ('code' in current && typeof current.code === 'string') return current.code;
    if (!('cause' in current)) break;
    current = current.cause;
  }
  return undefined;
}

// Drizzle wraps driver errors with SQL and parameters. Report the underlying cause instead.
export function formatDatabaseError(error: unknown, databaseUrl: string): string {
  let message = 'Unknown database error';
  let code: string | undefined;
  const seen = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if ('message' in current && typeof current.message === 'string') message = current.message;
    if ('code' in current && typeof current.code === 'string') code = current.code;
    if (!('cause' in current)) break;
    current = current.cause;
  }
  const detail = code ? `${message} (code: ${code})` : message;
  return detail
    .replaceAll(databaseUrl, '[REDACTED]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"<>]+/gi, '[REDACTED]');
}
