import { createHash } from 'node:crypto';
import type {
  ContentGeneratedAsset,
  ContentGenerateVisualDraftInput,
  ContentGenerateVisualDraftOutput,
  ValidationIssue,
} from '@elcode-org/contracts';
import { ApiError } from '../common/errors/api.error.js';
import { validateDesignDocument } from './design-document.rules.js';

export const generateVisualDraft = 'content.generate_visual_draft';

export const generatedAssetId = (key: string) =>
  `asset_gen_${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;

const issue = (path: string, message: string): ValidationIssue => ({
  path,
  message,
  keyword: 'semantic',
});

export const cutoutPrefix = (brandId: string) => `generated/${brandId}/cutouts/`;

export function checkGeneratedAsset(
  asset: ContentGeneratedAsset,
  path: string,
  prefixes: string[],
  generated?: ReadonlySet<string>,
) {
  if (
    !prefixes.some(
      (prefix) => asset.s3_key.startsWith(prefix) && asset.s3_key.length > prefix.length,
    ) ||
    asset.s3_key.split('/').some((part) => part === '' || part === '.' || part === '..') ||
    asset.s3_key.includes('\\')
  )
    return issue(`${path}/s3_key`, 'must name an image in the allowed storage prefix');
  if (asset.asset_id !== generatedAssetId(asset.s3_key) || generated?.has(asset.asset_id))
    return issue(`${path}/asset_id`, 'must uniquely identify its generated key');
  if (![asset.seed, asset.width, asset.height].every(Number.isSafeInteger))
    return issue(path, 'seed and dimensions must be safe integers');
}

export function checkVisualOutput(
  input: ContentGenerateVisualDraftInput,
  output: ContentGenerateVisualDraftOutput,
  brandId: string,
  aiOperationId: string,
) {
  if (input.snapshot.brand_id !== brandId)
    return { issue: issue('/brand_id', 'must match the input snapshot brand') };
  let design: ReturnType<typeof validateDesignDocument>;
  try {
    design = validateDesignDocument(output.design_document, input.approved_caption.post_id);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { issue: issue('/design_document', error.message) };
  }

  const checked = checkGeneratedBackground(output, design.document, brandId, aiOperationId);
  if (checked.issue) return { issue: checked.issue };
  return { fileAssetIds: design.assetIds.filter((id) => !checked.generated.has(id)) };
}

export function checkGeneratedBackground(
  output: Pick<
    ContentGenerateVisualDraftOutput,
    'generated_assets' | 'background_candidates' | 'background_fallback_used' | 'warnings'
  >,
  document: ContentGenerateVisualDraftOutput['design_document'],
  brandId: string,
  aiOperationId: string,
) {
  const generated = new Set<string>();
  const prefixes = [`generated/${brandId}/${aiOperationId}/`, cutoutPrefix(brandId)];
  for (const [index, asset] of output.generated_assets.entries()) {
    const issue = checkGeneratedAsset(
      asset,
      `/generated_assets/${String(index)}`,
      prefixes,
      generated,
    );
    if (issue) return { issue };
    generated.add(asset.asset_id);
  }

  const [background] = document.layers;
  const [first] = output.background_candidates;
  const backgroundId = background.type === 'image' ? background.props.asset_id : undefined;
  if (
    output.background_candidates.some((candidate) => !generated.has(candidate)) ||
    (backgroundId && generated.has(backgroundId) ? first !== backgroundId : first !== undefined)
  )
    return {
      issue: issue(
        '/background_candidates',
        'must list generated assets with the design background first',
      ),
    };
  if (output.background_fallback_used && output.warnings.length === 0)
    return { issue: issue('/warnings', 'must explain the background fallback') };

  return { generated };
}
