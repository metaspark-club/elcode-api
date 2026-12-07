import {
  MAX_DESIGN_DOCUMENT_BYTES,
  validateDesignDocument,
} from '../src/designs/design-document.rules.js';
import {
  designBackground,
  designDocument,
  designPhotoId,
  designPostId,
  designText,
} from './design-fixtures.js';

const background = designBackground(designPhotoId);
const text = designText();
const withLines = (lines: [string, ...string[]]) => ({ ...text, props: { ...text.props, lines } });
const withCrop = (crop: { x: number; y: number; w: number; h: number }) =>
  designDocument(designPostId, [{ ...background, props: { ...background.props, crop } }, text]);
const withLayerCount = (count: number) =>
  designDocument(designPostId, [
    background,
    ...Array.from({ length: count - 1 }, (_, i) => ({ ...text, id: `text-${String(i)}` })),
  ]);

describe('design document validation', () => {
  it.each([
    ['a format 1 document', { ...designDocument(), schema_version: 1 }, 'document format'],
    ['an incorrect post ID', designDocument('other-post'), 'different post'],
    ['no background', designDocument(designPostId, [text]), 'exactly one background'],
    ['a later background', designDocument(designPostId, [text, background]), 'first layer'],
    [
      'two backgrounds',
      designDocument(designPostId, [background, { ...background, id: 'second-bg' }]),
      'exactly one background',
    ],
    ['duplicate layer IDs', designDocument(designPostId, [background, text, text]), 'unique'],
    ['a crop past the right edge', withCrop({ x: 0.5, y: 0, w: 0.6, h: 1 }), 'crops'],
    ['a crop past the bottom edge', withCrop({ x: 0, y: 0.5, w: 1, h: 0.6 }), 'crops'],
    [
      'reordered text words',
      designDocument(designPostId, [background, withLines(['today', 'Book a trial'])]),
      'same words',
    ],
    [
      'a line that splits a word',
      designDocument(designPostId, [background, withLines(['Book a tri', 'al today'])]),
      'same words',
    ],
    [
      'missing text words',
      designDocument(designPostId, [background, withLines(['Book a trial'])]),
      'same words',
    ],
    ['too many layers', withLayerCount(201), 'at most 200 layers'],
    [
      'invalid JSONB text',
      { ...designDocument(), tokens_ref: 'bad\u0000text' },
      'cannot be stored',
    ],
  ])('rejects %s', (_name, document, message) => {
    expect(() => validateDesignDocument(document, designPostId)).toThrow(message);
  });

  it.each([
    ['a crop that meets the edges', withCrop({ x: 0.2, y: 0.25, w: 0.8, h: 0.75 })],
    ['200 layers', withLayerCount(200)],
    [
      'different wrapping and whitespace',
      designDocument(designPostId, [background, withLines([' Book\t a  ', 'trial\u00a0today '])]),
    ],
  ])('accepts %s', (_name, document) => {
    expect(validateDesignDocument(document, designPostId).document).toEqual(document);
  });

  it('applies the serialized UTF-8 byte limit at the exact boundary', () => {
    const document = { ...designDocument(), tokens_ref: '' };
    const padding = MAX_DESIGN_DOCUMENT_BYTES - Buffer.byteLength(JSON.stringify(document));
    document.tokens_ref = 'ش'.repeat(Math.floor(padding / 2)) + 'a'.repeat(padding % 2);
    expect(validateDesignDocument(document, designPostId).document).toEqual(document);
    document.tokens_ref += 'ش';
    expect(() => validateDesignDocument(document, designPostId)).toThrow('at most 512 KB');
  });

  it('collects and deduplicates image, font and mask asset IDs', () => {
    const mask = 'asset_019a8f00-0000-7000-8000-000000000004';
    const font = 'asset_019a8f00-0000-7000-8000-000000000005';
    const document = designDocument(designPostId, [
      { ...background, props: { ...background.props, mask_asset_id: mask } },
      { ...background, id: 'photo', role: 'photo' },
      { ...text, props: { ...text.props, font_asset_id: font } },
    ]);
    expect(validateDesignDocument(document, designPostId).assetIds).toEqual([
      designPhotoId,
      mask,
      font,
    ]);
  });
});
