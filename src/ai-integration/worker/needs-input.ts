const MAX_ITEMS = 20;
const MAX_LENGTH = 200;

/** The items a `needs_input` error asks for (D-21): trimmed strings only, capped for storage. */
export function needsInputItems(details: unknown): string[] {
  const asked =
    typeof details === 'object' && details !== null && 'needs_input' in details
      ? details.needs_input
      : undefined;
  if (!Array.isArray(asked)) return [];
  return asked
    .flatMap((item) => (typeof item === 'string' && item.trim() ? [item.trim()] : []))
    .slice(0, MAX_ITEMS)
    .map((item) => item.slice(0, MAX_LENGTH));
}
