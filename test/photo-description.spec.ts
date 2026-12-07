import { fixtures, validate } from '@elcode-org/contracts';
import type { IngestionDescribePhotoOutput } from '@elcode-org/contracts';
import { buildOperationRequest } from '../src/ai-integration/worker/operation-contract.js';
import { describePhoto } from '../src/ingestion/ingestion.rules.js';
import {
  checkPhotoDescription,
  photoVocabulary,
} from '../src/ingestion/photo-description.rules.js';

const output = fixtures['ingestion-describe-photo-output']?.valid['happy-path'];
if (!validate('ingestion-describe-photo-output', output).valid) {
  throw new Error('Missing valid photo description fixture');
}
const proposal = output as IngestionDescribePhotoOutput;

it('accepts a photo proposal with storable text and well-formed flags', () => {
  expect(checkPhotoDescription(proposal)).toBeUndefined();
  expect(
    checkPhotoDescription({
      ...proposal,
      people: { count: 1, faces_visible: false, minors_possible: true },
      review_flags: ['consent_needed', 'minors_possible', 'other_review_flag'],
    }),
  ).toBeUndefined();
});

const invalidDescriptions: [Partial<IngestionDescribePhotoOutput>, string][] = [
  [{ people: { ...proposal.people, faces_visible: true } }, '/people'],
  [{ people: { ...proposal.people, minors_possible: true } }, '/people'],
  [{ people: { ...proposal.people, count: Number.MAX_SAFE_INTEGER + 1 } }, '/people'],
  [{ description: '  ' }, '/description'],
  [{ setting: 'bad\u0000text' }, '/setting'],
  [{ text_in_image: 'x'.repeat(4001) }, '/text_in_image'],
  [{ review_flags: Array.from({ length: 21 }, () => 'consent_needed') }, '/review_flags'],
  [{ quality: { ...proposal.quality, issues: [''] } }, '/quality/issues/0'],
  [
    { suggested_uses: [{ pillar: ' ', use: 'gallery', reason: 'A reason.' }] },
    '/suggested_uses/0/pillar',
  ],
];
it.each(invalidDescriptions)('rejects invalid photo fields at %s (%s)', (patch, path) => {
  expect(checkPhotoDescription({ ...proposal, ...patch })).toMatchObject({
    path,
    keyword: 'semantic',
  });
});

it('keeps photo vocabulary optional and reads answered fields from a published snapshot', () => {
  expect(photoVocabulary()).toEqual({});
  const mood = {
    question_id: '6.1',
    revision: 1,
    state: 'answered',
    value: {
      's6.mood.words': ['bright', '  playful  ', 'clear'],
      's6.mood.anti': ['flat'],
    },
  } as const;
  const pillars = {
    question_id: '7.1',
    revision: 1,
    state: 'decide_later',
    value: {
      's7.pillars': [{ id: 'one', name: 'Launches', purpose: 'Show new products' }],
    },
  } as const;
  expect(
    photoVocabulary({
      sections: [
        { section_id: 's6', review: null, questions: [mood] },
        { section_id: 's7', review: null, questions: [pillars] },
      ],
    }),
  ).toEqual({ mood_words: ['bright', 'playful', 'clear'] });
});

it('checks the photo input schema and exact source revision pin before submission', () => {
  const [brandId, requestId, snapshotId, revisionId] = [
    '019ab0fa-bcde-7000-8000-000000000001',
    '019ab0fa-bcde-7000-8000-000000000002',
    '019ab0fa-bcde-7000-8000-000000000003',
    '019ab0fa-bcde-7000-8000-000000000004',
  ] as const;
  const operation = {
    type: describePhoto,
    brandId,
    requestId,
    snapshotId,
    inputHash: 'a'.repeat(64),
  } satisfies Parameters<typeof buildOperationRequest>[0];
  const snapshot = {
    input: {
      source_revision_id: revisionId,
      file_url: 'https://example.test/photo.png',
      media_type: 'image/png',
    },
    dependsOn: [{ record_type: 'source_revision', record_id: revisionId, revision: 1 }],
  };
  expect(buildOperationRequest(operation, snapshot)).toMatchObject({
    request: { input: snapshot.input },
  });
  expect(
    buildOperationRequest(operation, {
      ...snapshot,
      input: { ...snapshot.input, source_revision_id: snapshotId },
    }),
  ).toEqual({ refused: 'source_pin_mismatch' });
  expect(
    buildOperationRequest(operation, {
      ...snapshot,
      input: { ...snapshot.input, media_type: 'application/pdf' },
    }),
  ).toEqual({ refused: 'input_invalid' });
});
