import { isEligibleForPosts, validateUsageDecision } from '../src/sources/source-usage.rules.js';

const currentPhoto = {
  brandId: 'brand',
  fileId: 'file',
  revision: 2,
  currentRevision: 2,
  kind: 'photo',
  processingState: 'stored',
  archived: false,
  aiPeoplePresent: null,
} as const;

const approved = {
  brandId: currentPhoto.brandId,
  fileId: currentPhoto.fileId,
  sourceRevision: currentPhoto.revision,
  decision: 'use_in_posts',
  rightsConfirmed: true,
  peoplePresent: true,
  peopleConsent: 'yes',
} as const;

describe('usage decision rules', () => {
  it('requires confirmed rights for use in posts', () => {
    expect(validateUsageDecision('photo', { ...approved, rightsConfirmed: false })).toMatch(
      /rights/i,
    );
  });

  it.each([null, 'no', 'unknown'] as const)(
    'requires consent for a photo with people when the answer is %s',
    (peopleConsent) => {
      expect(validateUsageDecision('photo', { ...approved, peopleConsent })).toMatch(/consent/i);
    },
  );

  it('accepts known consent for a photo with people', () => {
    expect(validateUsageDecision('photo', approved)).toBeUndefined();
  });

  it('accepts a photo without people and no consent answer', () => {
    expect(
      validateUsageDecision('photo', { ...approved, peoplePresent: false, peopleConsent: null }),
    ).toBeUndefined();
  });

  it('requires a photo with unspecified presence to have confirmed consent', () => {
    expect(
      validateUsageDecision('photo', { ...approved, peoplePresent: null, peopleConsent: null }),
    ).toMatch(/consent/i);
    expect(validateUsageDecision('photo', { ...approved, peoplePresent: null })).toBeUndefined();
  });

  it('blocks an explicit unknown consent answer even without a people-present flag', () => {
    expect(
      validateUsageDecision('document', {
        ...approved,
        peoplePresent: null,
        peopleConsent: 'unknown',
      }),
    ).toMatch(/consent/i);
  });

  it.each(['document', 'note'] as const)('accepts a %s with no people answers', (kind) => {
    expect(
      validateUsageDecision(kind, { ...approved, peoplePresent: null, peopleConsent: null }),
    ).toBeUndefined();
  });

  it('honors a people-present flag on a non-photo', () => {
    expect(validateUsageDecision('document', { ...approved, peopleConsent: null })).toMatch(
      /consent/i,
    );
  });

  it.each(['reference_only', 'do_not_use'] as const)(
    'accepts %s without rights or consent',
    (decision) => {
      for (const peopleConsent of [null, 'no', 'unknown'] as const) {
        expect(
          validateUsageDecision('photo', {
            ...approved,
            decision,
            rightsConfirmed: false,
            peopleConsent,
          }),
        ).toBeUndefined();
      }
    },
  );
});

describe('post eligibility', () => {
  it('accepts a current stored photo with an exact, valid use-in-posts decision', () => {
    expect(isEligibleForPosts(currentPhoto, approved)).toBe(true);
  });

  it('requires consent when the AI found people unless a person records no people', () => {
    const photo = { ...currentPhoto, aiPeoplePresent: true };
    const unconfirmed = { ...approved, peoplePresent: null, peopleConsent: null };
    expect(isEligibleForPosts(photo, unconfirmed)).toBe(false);
    expect(isEligibleForPosts(photo, { ...unconfirmed, peoplePresent: false })).toBe(true);
    expect(isEligibleForPosts(photo, { ...unconfirmed, peopleConsent: 'yes' })).toBe(true);
  });

  it.each([
    { archived: true },
    { processingState: 'pending' },
    { currentRevision: 3 },
    { currentRevision: null },
  ] as const)('rejects an unavailable revision (%j)', (changes) => {
    expect(isEligibleForPosts({ ...currentPhoto, ...changes }, approved)).toBe(false);
  });

  it.each([
    null,
    { ...approved, brandId: 'other-brand' },
    { ...approved, fileId: 'other-file' },
    { ...approved, sourceRevision: 1 },
    { ...approved, decision: 'reference_only' },
    { ...approved, decision: 'do_not_use' },
    { ...approved, rightsConfirmed: false },
    { ...approved, peopleConsent: 'unknown' },
  ] as const)('rejects a missing, mismatched or ineligible decision (%j)', (decision) => {
    expect(isEligibleForPosts(currentPhoto, decision)).toBe(false);
  });
});
