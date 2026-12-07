import { fixtures } from '@elcode-org/contracts';
import type {
  ContentInterpretFeedbackInput,
  ContentInterpretFeedbackOutput,
  ContentRegenerateBackgroundInput,
} from '@elcode-org/contracts';
import {
  checkBackgroundResult,
  checkFeedbackResult,
  designSummary,
  rewriteLayer,
} from '../src/designs/design-ai.rules.js';
import { changedDesignText } from '../src/designs/final-approval.rules.js';
import { buildBackgroundOutput } from '../src/mock-ai/content.js';
import { designDocument, designText } from './design-fixtures.js';

const feedbackInput = fixtures['content-interpret-feedback-input']?.valid['happy-path'] as
  ContentInterpretFeedbackInput | undefined;
const feedback = fixtures['content-interpret-feedback-output']?.valid['happy-path'] as
  ContentInterpretFeedbackOutput | undefined;
const backgroundInput = fixtures['content-regenerate-background-input']?.valid['happy-path'] as
  ContentRegenerateBackgroundInput | undefined;
if (!feedbackInput || !feedback || !backgroundInput)
  throw new Error('Missing design edit fixtures');

describe('design edit results', () => {
  it.each([
    { name: 'font and position', layer: 'headline', set: { font_size: 63, y: 16 }, accepted: true },
    { name: 'image opacity', layer: 'background', set: { opacity: 0.5 }, accepted: true },
    { name: 'missing layer', layer: 'missing', set: { opacity: 0.5 }, accepted: false },
    {
      name: 'locked layer',
      layer: 'headline',
      set: { font_size: 63 },
      locked: true,
      accepted: false,
    },
    { name: 'font size on an image', layer: 'background', set: { font_size: 63 }, accepted: false },
    { name: 'shape fill on text', layer: 'headline', set: { fill: '#123456' }, accepted: false },
    { name: 'out-of-range opacity', layer: 'headline', set: { opacity: 2 }, accepted: false },
    { name: 'empty patch', layer: 'headline', set: {}, accepted: false },
  ])('validates a $name patch against the pinned document', ({ layer, set, locked, accepted }) => {
    const document = designDocument();
    const layerToLock = document.layers[1];
    if (locked && layerToLock) layerToLock.locked = true;
    const original = structuredClone(document);
    const patch = { layer_id: layer, set };
    const actual = checkFeedbackResult(
      { ...feedbackInput, remember_ticked: false },
      {
        ...feedback,
        routing: { ...feedback.routing, scope: 'this_post', remember: false },
        property_patch: patch,
      },
      document,
    );
    expect(actual.result).toMatchObject({ patch: accepted ? patch : null });
    expect(actual.result?.warnings).toHaveLength(accepted ? 0 : 1);
    expect(document).toEqual(original);
  });

  it.each([
    ['a generated background', 'Fresh background', ''],
    ['solid fallback', 'mock:fallback', ''],
    ['cross-brand key', 'mock:bad_key', '/generated_assets/0/s3_key'],
    ['changed text layer', 'edit-overlay', '/design_document'],
    ['dropped line breaks', 'drop-lines', ''],
    ['changed line breaks', 'edit-lines', '/design_document'],
    ['changed document metadata', 'edit-metadata', '/design_document'],
    ['unregistered mask', 'foreign-mask', '/design_document/layers/0'],
  ])('validates %s', (_, instruction, issuePath) => {
    const document = designDocument();
    const output = buildBackgroundOutput(
      { ...backgroundInput, design_document: document, constraint_text: instruction },
      'brand',
      'operation',
    );
    const overlay = output.design_document.layers[1];
    const saved = document.layers[1];
    if (instruction.endsWith('-lines') && saved?.type === 'text' && overlay?.type === 'text') {
      saved.props.lines = [saved.props.text];
      if (instruction === 'edit-lines') overlay.props.lines = ['Different'];
      else delete overlay.props.lines;
    }
    if (instruction === 'edit-overlay' && overlay) overlay.bbox.y += 1;
    if (instruction === 'edit-metadata') output.design_document.version += 1;
    const background = output.design_document.layers[0];
    if (instruction === 'foreign-mask' && background.type === 'image')
      background.props.mask_asset_id = 'asset_foreign';
    const checked = checkBackgroundResult(document, output, 'brand', 'operation');
    if (issuePath) expect(checked.issue?.path).toBe(issuePath);
    else expect(checked.result?.asset_ids).toEqual(output.background_candidates);
  });

  it('uses the saved box and typography to bound rewrites', () => {
    const document = designDocument();
    const normal = rewriteLayer(document, 'headline');
    const text = designText();
    text.bbox = { ...text.bbox, w: 102, h: 85 };
    const tight = rewriteLayer({ ...document, layers: [document.layers[0], text] }, 'headline');
    expect(tight.max_chars).toBe(3);
    expect(normal.max_chars).toBeGreaterThan(tight.max_chars);
    expect(designSummary(document)[1]).toMatchObject({
      layer_id: 'headline',
      props: { text: normal.current_text },
    });
  });

  it('attributes only exact rewrite text for the matching layer to AI', () => {
    const original = designText();
    const selected = { ...original, props: { ...original.props, text: 'Try it today' } };
    const anotherLayer = { ...selected, id: 'subhead' };
    const edited = { ...selected, id: 'tag', props: { ...selected.props, text: 'Try it today!' } };
    const document = designDocument(undefined, [
      designDocument().layers[0],
      selected,
      anotherLayer,
      edited,
    ]);
    const options = [{ text: selected.props.text }];
    expect(
      changedDesignText(document, designDocument(), [
        { layer_id: selected.id, options },
        { layer_id: edited.id, options },
      ]),
    ).toEqual([
      { layer_id: anotherLayer.id, text: anotherLayer.props.text },
      { layer_id: edited.id, text: edited.props.text },
    ]);
  });
});
