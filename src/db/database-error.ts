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
