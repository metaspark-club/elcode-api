import {
  confirmationError,
  isDateValidCandidate,
  newFactState,
  validateFactDates,
  validatePublicUse,
} from '../src/knowledge/facts.rules.js';
import { createFactBody, patchFactBody } from '../src/knowledge/facts.schemas.js';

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

it('defaults new facts to draft and internal only', () => {
  expect(newFactState).toEqual({ status: 'draft', publicUse: 'internal' });
});

it('requires an explicit public-use choice when confirming', () => {
  expect(confirmationError(undefined, null)).toBeDefined();
  expect(confirmationError('internal', null)).toBeUndefined();
  expect(confirmationError('yes', null)).toBeUndefined();
});

it.each([null, '', ' \n\t '])('rejects a conditional fact with condition %p', (condition) => {
  expect(confirmationError('conditional', condition)).toBeDefined();
  expect(validatePublicUse('conditional', condition)).toBeDefined();
  expect(isDateValidCandidate({ ...publicFact, publicUse: 'conditional', condition }, today)).toBe(
    false,
  );
});

it('allows an explicit conditional choice with a condition', () => {
  expect(confirmationError('conditional', 'During staffed hours')).toBeUndefined();
});

it('rejects reversed dates and allows equal or open boundaries', () => {
  expect(validateFactDates('2026-11-25', today)).toBeDefined();
  expect(validateFactDates(today, today)).toBeUndefined();
  expect(validateFactDates(today, null)).toBeUndefined();
  expect(validateFactDates(null, today)).toBeUndefined();
});

it('excludes draft, internal, expired and not-yet-valid facts', () => {
  expect(isDateValidCandidate({ ...publicFact, status: 'draft' }, today)).toBe(false);
  expect(isDateValidCandidate({ ...publicFact, publicUse: 'internal' }, today)).toBe(false);
  expect(isDateValidCandidate({ ...publicFact, validTo: '2026-11-23' }, today)).toBe(false);
  expect(isDateValidCandidate({ ...publicFact, validFrom: '2026-11-25' }, today)).toBe(false);
});

it('includes date-valid public and conditional facts, with inclusive bounds', () => {
  for (const fact of [
    publicFact,
    { ...publicFact, publicUse: 'conditional', condition: 'During staffed hours' } as const,
  ]) {
    expect(isDateValidCandidate(fact, today)).toBe(true);
    expect(isDateValidCandidate({ ...fact, validFrom: today, validTo: today }, today)).toBe(true);
  }
});

it('excludes a date-valid public fact while its evidence needs re-checking', () => {
  expect(isDateValidCandidate({ ...publicFact, needsRecheck: true }, today)).toBe(false);
});

it('rejects price in both create and edit requests', () => {
  expect(createFactBody.safeParse({ statement: 'Membership', type: 'price' }).success).toBe(false);
  expect(patchFactBody.safeParse({ expected_revision: 1, type: 'price' }).success).toBe(false);
});

it('accepts real calendar dates and rejects malformed or impossible ones', () => {
  for (const valid_from of ['2026-02-29', '2026-4-1', '0000-01-01']) {
    expect(patchFactBody.safeParse({ expected_revision: 1, valid_from }).success).toBe(false);
  }
  expect(patchFactBody.safeParse({ expected_revision: 1, valid_from: '2028-02-29' }).success).toBe(
    true,
  );
});
