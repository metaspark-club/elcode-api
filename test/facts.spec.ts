import {
  actionStatus,
  editedStatus,
  FactRetiredError,
  isFactEligible,
  isValidFactContent,
  utcToday,
} from '../src/knowledge/facts.rules.js';
import type {
  FactContent,
  FactState,
  FactStatus,
  FactAction,
} from '../src/knowledge/facts.rules.js';

const content: FactContent = {
  statement: 'Made locally',
  type: 'proof',
  publicUse: 'internal',
  condition: null,
  validFrom: null,
  validTo: null,
};
const confirmed = {
  ...content,
  factId: 'fact',
  revision: 2,
  status: 'confirmed',
  needsRecheck: false,
} as const satisfies FactState & { needsRecheck: boolean };

it.each([
  ['yes', null, true],
  ['internal', null, true],
  ['conditional', 'With permission', true],
  ['conditional', null, false],
  ['yes', 'With permission', false],
  ['internal', 'Private', false],
] as const)('validates public use %s with condition %s', (publicUse, condition, valid) => {
  expect(isValidFactContent({ ...content, publicUse, condition })).toBe(valid);
});
it('rejects reversed dates and accepts inclusive equal dates', () => {
  expect(isValidFactContent({ ...content, validFrom: '2026-12-02', validTo: '2026-12-01' })).toBe(
    false,
  );
  expect(isValidFactContent({ ...content, validFrom: '2026-12-01', validTo: '2026-12-01' })).toBe(
    true,
  );
});
it.each<Partial<FactContent>>([{ statement: 'Made abroad' }, { type: 'offer' }])(
  'un-confirms a content edit: %p',
  (change) => {
    expect(editedStatus(confirmed, { ...content, ...change })).toBe('unconfirmed');
  },
);
it.each<Partial<FactContent>>([
  {},
  { publicUse: 'yes' },
  { publicUse: 'conditional', condition: 'With permission' },
  { validFrom: '2026-12-01' },
  { validTo: '2026-12-31' },
])('keeps confirmation for an unchanged statement and type: %p', (change) => {
  expect(editedStatus(confirmed, { ...content, ...change })).toBe('confirmed');
});
it('keeps an unchanged unconfirmed edit unconfirmed and rejects editing a retired fact', () => {
  expect(editedStatus({ ...confirmed, status: 'unconfirmed' }, content)).toBe('unconfirmed');
  expect(() => editedStatus({ ...confirmed, status: 'retired' }, content)).toThrow(
    FactRetiredError,
  );
});
it.each<[FactStatus, FactAction, FactStatus | null]>([
  ['unconfirmed', 'confirm', 'confirmed'],
  ['unconfirmed', 'retire', 'retired'],
  ['confirmed', 'retire', 'retired'],
  ['retired', 'restore', 'unconfirmed'],
  ['confirmed', 'confirm', null],
  ['retired', 'retire', null],
  ['unconfirmed', 'restore', null],
  ['confirmed', 'restore', null],
])('%s with %s yields %s', (status, action, next) => {
  expect(actionStatus(status, action)).toBe(next);
});
it('rejects confirming a retired fact', () => {
  expect(() => actionStatus('retired', 'confirm')).toThrow(FactRetiredError);
});
it.each<Partial<FactState> & { expected: boolean }>([
  { status: 'unconfirmed', expected: false },
  { status: 'retired', expected: false },
  { publicUse: 'internal', expected: false },
  { expected: true },
  { publicUse: 'conditional', condition: 'With permission', expected: true },
  { validFrom: '2026-12-02', expected: false },
  { validFrom: '2026-12-01', expected: true },
  { validTo: '2026-12-01', expected: true },
  { validTo: '2026-11-30', expected: false },
])('computes eligibility: %p', ({ expected, ...changes }) => {
  expect(isFactEligible({ ...confirmed, publicUse: 'yes', ...changes }, '2026-12-01')).toBe(
    expected,
  );
});
it('uses the UTC date across a year boundary', () => {
  expect(utcToday(new Date('2026-12-31T23:30:00-02:00'))).toBe('2027-01-01');
});
