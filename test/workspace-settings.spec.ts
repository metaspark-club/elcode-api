import {
  dateInTimeZone,
  workspaceTimeZones,
  customerActions,
  defaultWorkspaceSettings,
} from '../src/settings/workspace-settings.rules.js';

it.each([
  ['2026-11-24T23:30:00Z', 'Europe/London', '2026-11-24'],
  ['2026-11-24T23:30:00Z', 'Africa/Cairo', '2026-11-25'],
  ['2026-11-24T23:30:00Z', 'Europe/Paris', '2026-11-25'],
  ['2026-07-01T22:30:00Z', 'Europe/London', '2026-07-01'],
  ['2026-07-01T23:30:00Z', 'Europe/London', '2026-07-02'],
  ['2026-11-24T20:59:59Z', 'Asia/Riyadh', '2026-11-24'],
  ['2026-11-24T21:00:00Z', 'Asia/Riyadh', '2026-11-25'],
  ['2026-12-31T23:30:00-02:00', 'Europe/London', '2027-01-01'],
])('dateInTimeZone gives the local calendar date: %s in %s', (now, zone, expected) => {
  expect(dateInTimeZone(new Date(now), zone)).toBe(expected);
});
it('every listed timezone is a valid IANA zone', () => {
  for (const timeZone of workspaceTimeZones)
    expect(() => new Intl.DateTimeFormat('en-US', { timeZone })).not.toThrow();
});
it('the defaults are in the lists', () => {
  expect(workspaceTimeZones).toContain(defaultWorkspaceSettings.timezone);
  expect(customerActions).toContain(defaultWorkspaceSettings.defaultCustomerAction);
});
