import { fixtures } from '@elcode-org/contracts';
import type {
  ContentInterpretFeedbackInput,
  ContentInterpretFeedbackOutput,
  ContentRegenerateBackgroundInput,
  ContentGenerateVisualDraftInput,
  ContentRemoveBackgroundInput,
  OperationRequest,
} from '@elcode-org/contracts';
import { validateResultEnvelope } from '../src/ai-integration/worker/operation-contract.js';
import type { Json } from '../src/ai-integration/input-hash.js';
import type { FileRevisionForPosts } from '../src/context/context.repository.js';
import {
  checkBackgroundResult,
  checkFeedbackResult,
  designSummary,
  rewriteLayer,
} from '../src/designs/design-ai.rules.js';
import { changedDesignText } from '../src/designs/final-approval.rules.js';
import { buildBackgroundOutput, buildRemoveBackgroundOutput } from '../src/mock-ai/content.js';
import { assertMockRequest } from '../src/mock-ai/validation.js';
import { designDocument, designText } from './design-fixtures.js';
import { buildOperationRequest, validateResult } from './operation-handlers.js';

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
describe('photo keys for design AI', () => {
  const fixture = fixtures['operation-request']?.valid['remove-background'] as OperationRequest;
  const input = fixture.input as ContentRemoveBackgroundInput;
  const operation = {
    brandId: fixture.brand_id,
    requestId: fixture.request_id,
    snapshotId: fixture.snapshot_id,
    inputHash: fixture.input_hash.slice('sha256:'.length),
    type: 'content.remove_background',
  } as const;
  const fileId = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e';
  const assetId = `asset_${fileId}`;
  const row: FileRevisionForPosts = {
    revisionId: input.source_revision_id,
    brandId: operation.brandId,
    fileId,
    revision: 1,
    currentRevision: 1,
    kind: 'photo',
    processingState: 'stored',
    mimeType: 'image/png',
    s3Key: input.s3_key,
    archived: false,
    createdAt: new Date(),
    usage: {
      brandId: operation.brandId,
      fileId,
      sourceRevision: 1,
      revision: 1,
      decision: 'use_in_posts',
      rightsConfirmed: true,
      peoplePresent: false,
      peopleConsent: null,
      reuse: null,
      avoid: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    description: null,
    aiPeoplePresent: null,
  };
  const snapshot = {
    input: {
      asset_id: assetId,
      source_revision_id: input.source_revision_id,
      layer_id: 'photo',
      language: 'en',
    },
    dependsOn: fixture.depends_on,
  };

  it('sends the pinned key for an eligible photo and keeps the layer ID local', () => {
    const built = buildOperationRequest(operation, snapshot, [row]);
    if ('refused' in built) throw new Error(built.refused);
    expect(built.context).toBe('photo');
    expect(built.request.input).toEqual({
      asset_id: assetId,
      source_revision_id: input.source_revision_id,
      language: 'en',
      s3_key: input.s3_key,
    });
    expect(built.request.input_hash).toBe(fixture.input_hash);
    expect(() => {
      assertMockRequest(built.request);
    }).not.toThrow();
    expect(() => {
      assertMockRequest({ ...built.request, depends_on: [] });
    }).toThrow('Source pin');
    expect(buildOperationRequest(operation, { ...snapshot, dependsOn: [] }, [row])).toEqual({
      refused: 'source_pin_mismatch',
    });
  });

  it.each([
    { brandId: 'another-brand' },
    { currentRevision: 2 },
    { kind: 'font' },
    { usage: null },
    { s3Key: null },
    { archived: true },
  ] satisfies Partial<FileRevisionForPosts>[])(
    'blocks unavailable cut-out photos (%j)',
    (change) => {
      expect(buildOperationRequest(operation, snapshot, [{ ...row, ...change }])).toEqual({
        refused: 'source_photo_unavailable',
      });
    },
  );

  it('adds only eligible pinned snapshot photos to the visual request', () => {
    const input = structuredClone(
      fixtures['content-generate-visual-draft-input']?.valid['happy-path'],
    ) as ContentGenerateVisualDraftInput;
    input.snapshot.brand_id = operation.brandId;
    input.approved_caption.post_id = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4f';
    input.snapshot.retrieval_candidates.photos = [
      {
        asset_id: assetId,
        brand_id: operation.brandId,
        kind: 'photo',
        source_revision_id: row.revisionId,
        description: 'Portrait',
        flags: [],
        people_consent: 'not_applicable',
      },
    ];
    const visual = {
      input: JSON.parse(JSON.stringify(input)) as Json,
      dependsOn: [
        ...snapshot.dependsOn,
        {
          record_type: 'package_version',
          record_id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c50',
          revision: input.snapshot.package_version,
        },
        { record_type: 'brief_revision', record_id: input.approved_caption.post_id, revision: 1 },
        { record_type: 'caption_revision', record_id: input.approved_caption.post_id, revision: 1 },
      ],
    };
    const visualOp = { ...operation, type: 'content.generate_visual_draft' } as const;
    expect(buildOperationRequest(visualOp, visual, [row])).toMatchObject({
      request: { input: { photo_sources: [{ asset_id: assetId, s3_key: row.s3Key }] } },
    });
    const unavailable = buildOperationRequest(visualOp, visual, [{ ...row, usage: null }]);
    expect(unavailable).toHaveProperty('request.input');
    expect(unavailable).not.toHaveProperty('request.input.photo_sources');
    expect(visual.input).not.toHaveProperty('photo_sources');
  });

  it('returns only the layer ID, mask ID and warnings for a valid cut-out', () => {
    const built = buildOperationRequest(operation, snapshot, [row]);
    if ('refused' in built) throw new Error(built.refused);
    const output = buildRemoveBackgroundOutput(operation.brandId, 'cutout-operation');
    const result = {
      schema_version: 2,
      request_id: built.request.request_id,
      brand_id: built.request.brand_id,
      snapshot_id: built.request.snapshot_id,
      input_hash: built.request.input_hash,
      operation_type: built.request.operation_type,
      operation_id: 'cutout-operation',
      output,
      provenance: { model: 'mock-ai', prompt_version: null, pipeline_version: 'mock-0.1.0' },
    };
    const checked = () =>
      validateResult(
        validateResultEnvelope(result),
        built.request,
        result.operation_id,
        built.context,
      );
    expect(checked()).toMatchObject({
      valid: true,
      output: {
        layer_id: 'photo',
        mask_asset_id: output.mask_asset.asset_id,
        warnings: output.warnings,
      },
    });
    output.mask_asset.s3_key = `generated/${operation.brandId}/cutout-operation/mask.png`;
    expect(checked()).toMatchObject({
      valid: false,
      code: 'invalid_content',
      details: { errors: [{ path: '/mask_asset/s3_key' }] },
    });
  });
});
