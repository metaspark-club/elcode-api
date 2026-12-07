import { fixtures, validateOperationOutput } from '@elcode-org/contracts';
import type {
  ContentGenerateVisualDraftInput,
  ContentGenerateVisualDraftOutput,
} from '@elcode-org/contracts';
import {
  checkVisualOutput,
  generatedAssetId,
  generateVisualDraft,
} from '../src/designs/visual-draft.rules.js';
import { buildVisualDraftOutput } from '../src/mock-ai/content.js';
import { designBackground, designText } from './design-fixtures.js';

const input = fixtures['content-generate-visual-draft-input']?.valid[
  'happy-path'
] as ContentGenerateVisualDraftInput;
const brand = input.snapshot.brand_id;
const operation = 'mock-visual-operation';

function fixture() {
  return buildVisualDraftOutput(input, brand, operation);
}

function firstAsset(output: ContentGenerateVisualDraftOutput) {
  const [asset] = output.generated_assets;
  if (!asset) throw new Error('Expected a generated asset in the fixture');
  return asset;
}

type Change = (output: ContentGenerateVisualDraftOutput) => void;
const cases: Array<[string, string, Change]> = [
  [
    'another post',
    '/design_document',
    (out) => {
      out.design_document.post_id = 'another_post';
    },
  ],
  [
    'background out of order',
    '/design_document',
    (out) => {
      out.design_document.layers.unshift(designText());
    },
  ],
  [
    'multiple backgrounds',
    '/design_document',
    (out) => {
      out.design_document.layers.push(designBackground('asset_another'));
    },
  ],
  [
    'an unlisted candidate',
    '/background_candidates',
    (out) => {
      out.background_candidates = ['asset_gen_unknown'];
    },
  ],
  [
    'the wrong first candidate',
    '/background_candidates',
    (out) => {
      out.background_candidates.reverse();
    },
  ],
  [
    'no candidate for a generated background',
    '/background_candidates',
    (out) => {
      out.background_candidates = [];
    },
  ],
  [
    'a key from another brand',
    '/generated_assets/0/s3_key',
    (out) => {
      firstAsset(out).s3_key = 'generated/other/mock-visual-operation/seed.png';
    },
  ],
  [
    'a key from another operation',
    '/generated_assets/0/s3_key',
    (out) => {
      firstAsset(out).s3_key = `generated/${brand}/other/seed.png`;
    },
  ],
  [
    'a cut-out from another brand',
    '/generated_assets/0/s3_key',
    (out) => {
      firstAsset(out).s3_key = 'generated/other/cutouts/seed.png';
    },
  ],
  [
    'a parent directory segment',
    '/generated_assets/0/s3_key',
    (out) => {
      firstAsset(out).s3_key = `generated/${brand}/${operation}/../seed.png`;
    },
  ],
  [
    'an ID that names a different key',
    '/generated_assets/0/asset_id',
    (out) => {
      firstAsset(out).asset_id = 'asset_another';
    },
  ],
  [
    'a repeated generated asset',
    '/generated_assets/2/asset_id',
    (out) => {
      out.generated_assets.push({ ...firstAsset(out) });
    },
  ],
  [
    'an unsafe seed',
    '/generated_assets/0',
    (out) => {
      firstAsset(out).seed = Number.MAX_SAFE_INTEGER + 1;
    },
  ],
  [
    'a fallback without warnings',
    '/warnings',
    (out) => {
      out.background_fallback_used = true;
    },
  ],
];

it.each(cases)('rejects %s', (_description, path, change) => {
  const output = fixture();
  change(output);
  expect(checkVisualOutput(input, output, brand, operation)).toMatchObject({ issue: { path } });
});

it('rejects an envelope brand that differs from the snapshot brand', () => {
  expect(checkVisualOutput(input, fixture(), 'another_brand', operation)).toMatchObject({
    issue: { path: '/brand_id' },
  });
});

it('allows a brand cut-out and identifies uploaded file references', () => {
  const output = fixture();
  const key = `generated/${brand}/cutouts/mask.png`;
  const id = generatedAssetId(key);
  output.generated_assets.push({
    ...firstAsset(output),
    s3_key: key,
    asset_id: id,
  });
  const [background] = output.design_document.layers;
  if (background.type !== 'image') throw new Error('Expected background image');
  background.props.mask_asset_id = id;
  expect(checkVisualOutput(input, output, brand, operation)).toEqual({
    fileAssetIds: ['asset_elcode_logo'],
  });
});

it.each(['generate', 'solid', 'asset'] as const)(
  'accepts a mock %s background',
  (background_mode) => {
    const request = { ...input, background_mode };
    const output = buildVisualDraftOutput(request, brand, operation);
    expect(validateOperationOutput(generateVisualDraft, output)).toEqual({ valid: true });
    expect(checkVisualOutput(request, output, brand, operation)).not.toHaveProperty('issue');
  },
);
