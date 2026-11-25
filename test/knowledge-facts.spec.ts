import {
  actionStatus,
  isFactEligible,
  validateFactDates,
  validatePublicUse,
} from '../src/knowledge/facts.rules.js';
import { createFactBody, updateFactBody } from '../src/knowledge/facts.schemas.js';

const today = '2026-11-24';
const publicFact = {
  statement: 'The first session is free.',
  status: 'confirmed',
  publicUse: 'yes',
  condition: null,
  validFrom: null,
  validTo: null,
  needsRecheck: false,
} as const;
const update = {
  expected_revision: 1,
  statement: 'The first session is free.',
  type: 'offer',
  public_use: 'internal',
  condition: null,
  valid_from: null,
  valid_to: null,
} as const;

it.each([null, '', ' \n\t '])('rejects a conditional fact with condition %p', (condition) => {
  expect(validatePublicUse('conditional', condition)).toBeDefined();
  expect(isFactEligible({ ...publicFact, publicUse: 'conditional', condition }, today)).toBe(false);
});

it('keeps a condition only on conditional facts', () => {
  expect(validatePublicUse('conditional', 'During staffed hours')).toBeUndefined();
  expect(validatePublicUse('yes', 'During staffed hours')).toBeDefined();
  expect(validatePublicUse('internal', null)).toBeUndefined();
});

it('rejects reversed dates and allows equal or open boundaries', () => {
  expect(validateFactDates('2026-11-25', today)).toBeDefined();
  expect(validateFactDates(today, today)).toBeUndefined();
  expect(validateFactDates(today, null)).toBeUndefined();
  expect(validateFactDates(null, today)).toBeUndefined();
});

it('excludes unconfirmed, retired, internal, expired and not-yet-valid facts', () => {
  expect(isFactEligible({ ...publicFact, status: 'unconfirmed' }, today)).toBe(false);
  expect(isFactEligible({ ...publicFact, status: 'retired' }, today)).toBe(false);
  expect(isFactEligible({ ...publicFact, publicUse: 'internal' }, today)).toBe(false);
  expect(isFactEligible({ ...publicFact, validTo: '2026-11-23' }, today)).toBe(false);
  expect(isFactEligible({ ...publicFact, validFrom: '2026-11-25' }, today)).toBe(false);
});

it('includes date-valid public and conditional facts, with inclusive bounds', () => {
  for (const fact of [
    publicFact,
    { ...publicFact, publicUse: 'conditional', condition: 'During staffed hours' } as const,
  ]) {
    expect(isFactEligible(fact, today)).toBe(true);
    expect(isFactEligible({ ...fact, validFrom: today, validTo: today }, today)).toBe(true);
  }
});

it('excludes a fact that needs re-checking, states a price, or lost its source permission', () => {
  expect(isFactEligible({ ...publicFact, needsRecheck: true }, today)).toBe(false);
  expect(isFactEligible({ ...publicFact, statement: 'Membership costs 50 EGP.' }, today)).toBe(
    false,
  );
  expect(isFactEligible(publicFact, today, false)).toBe(false);
});

it('excludes a fact whose source quote states a price', () => {
  const quoted = (quote: string) => ({ ...publicFact, sourceLocator: { quote } });
  expect(isFactEligible(quoted('Join us for 750 EGP a month.'), today)).toBe(false);
  expect(isFactEligible(quoted('The first session is free.'), today)).toBe(true);
});

it('confirms a confirmed fact again only to clear a re-check', () => {
  expect(actionStatus('confirmed', 'confirm')).toBeNull();
  expect(actionStatus('confirmed', 'confirm', true)).toBe('confirmed');
});

it('rejects price in both create and edit requests', () => {
  expect(createFactBody.safeParse({ statement: 'Membership', type: 'price' }).success).toBe(false);
  expect(updateFactBody.safeParse({ ...update, type: 'price' }).success).toBe(false);
});

it('accepts real calendar dates and rejects malformed or impossible ones', () => {
  for (const valid_from of ['2026-02-29', '2026-4-1', '0000-01-01']) {
    expect(updateFactBody.safeParse({ ...update, valid_from }).success).toBe(false);
  }
  expect(updateFactBody.safeParse({ ...update, valid_from: '2028-02-29' }).success).toBe(true);
});
