export const workspaceTimeZones = [
  'Europe/London',
  'Europe/Dublin',
  'Europe/Lisbon',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Amsterdam',
  'Europe/Madrid',
  'Europe/Rome',
  'Europe/Athens',
  'Africa/Cairo',
  'Asia/Riyadh',
] as const;
export type WorkspaceTimeZone = (typeof workspaceTimeZones)[number];
export const customerActions = ['book', 'call', 'message', 'visit', 'none'] as const;
export type CustomerAction = (typeof customerActions)[number];
export const defaultWorkspaceSettings = {
  timezone: 'Europe/London',
  defaultCustomerAction: 'message',
} as const satisfies { timezone: WorkspaceTimeZone; defaultCustomerAction: CustomerAction };
/** The calendar date (YYYY-MM-DD) at `now` in `timeZone`. */
export function dateInTimeZone(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  return ['year', 'month', 'day']
    .map((type) => parts.find((part) => part.type === type)?.value)
    .join('-');
}
