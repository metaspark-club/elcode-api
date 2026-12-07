import { validate } from '@elcode-org/contracts';
import type { DesignDocument } from '@elcode-org/contracts';
import { ApiError } from '../common/errors/api.error.js';

export const MAX_DESIGN_DOCUMENT_BYTES = 512 * 1024;
const MAX_LAYERS = 200;

const invalid = (message: string) => new ApiError(400, 'INVALID_DESIGN_DOCUMENT', message);
const words = (value: string) => value.trim().replace(/\s+/gu, ' ');

export function validateDesignDocument(input: unknown, postId: string) {
  let json: string;
  try {
    json = JSON.stringify(input);
  } catch {
    throw invalid('The design must be a JSON document.');
  }
  if (!json) throw invalid('The design must be a JSON document.');
  if (Buffer.byteLength(json, 'utf8') > MAX_DESIGN_DOCUMENT_BYTES)
    throw invalid('The design document must be at most 512 KB.');
  // JSON.stringify escapes NUL and unpaired surrogates, which PostgreSQL jsonb rejects.
  if (/(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i.test(json))
    throw invalid('The design contains text that cannot be stored.');
  const value: unknown = JSON.parse(json);
  if (!validate('design-document', value).valid)
    throw invalid('The design does not match the design document format.');

  const document = value as DesignDocument;
  if (document.layers.length > MAX_LAYERS) throw invalid('The design can have at most 200 layers.');
  if (document.post_id !== postId) throw invalid('The design belongs to a different post.');
  if (
    document.layers[0].role !== 'background' ||
    document.layers.slice(1).some((layer) => layer.role === 'background')
  )
    throw invalid('The design must have exactly one background, as its first layer.');

  const layerIds = new Set<string>();
  const assetIds = new Set<string>();
  for (const layer of document.layers) {
    if (layerIds.has(layer.id)) throw invalid('Layer IDs must be unique.');
    layerIds.add(layer.id);
    if (layer.type === 'image') {
      const { asset_id, mask_asset_id, crop } = layer.props;
      assetIds.add(asset_id);
      if (mask_asset_id !== undefined) assetIds.add(mask_asset_id);
      if (crop && (crop.x + crop.w > 1 || crop.y + crop.h > 1))
        throw invalid('Image crops must stay within the image.');
    }
    if (layer.type === 'text') {
      const { font_asset_id, lines, text } = layer.props;
      if (font_asset_id !== undefined) assetIds.add(font_asset_id);
      if (lines && words(lines.join(' ')) !== words(text))
        throw invalid('Text lines must contain the same words in the same order as the text.');
    }
  }
  return { document, assetIds: [...assetIds] };
}
