import { isDeepStrictEqual } from 'node:util';
import { validate } from '@elcode-org/contracts';
import type {
  ContentInterpretFeedbackInput,
  ContentInterpretFeedbackOutput,
  ContentInterpretFeedbackPropertyPatch,
  ContentRegenerateBackgroundOutput,
  DesignDocument,
  DesignLayerText,
  ValidationIssue,
} from '@elcode-org/contracts';
import { ApiError } from '../common/errors/api.error.js';
import { rewriteCaptionField } from '../content/caption.rules.js';
import { designAssetIds, validateDesignDocument } from './design-document.rules.js';
import { checkGeneratedBackground } from './visual-draft.rules.js';

export const designAiTypes = {
  comment: 'content.interpret_feedback',
  background: 'content.regenerate_background',
  remove_background: 'content.remove_background',
  rewrite: rewriteCaptionField,
} as const;

export const designSummary = (document: DesignDocument) =>
  document.layers.map(({ id, role, type, bbox, props }) => ({
    layer_id: id,
    role,
    type,
    bbox,
    props,
  }));

export function rewriteLayer(document: DesignDocument, id: string) {
  const layer = document.layers.find((entry) => entry.id === id);
  if (
    layer?.type !== 'text' ||
    layer.locked ||
    !layer.props.text.trim() ||
    (layer.role !== 'headline' &&
      layer.role !== 'subhead' &&
      layer.role !== 'cta' &&
      layer.role !== 'tag')
  )
    throw new ApiError(
      400,
      'REWRITE_TARGET_INVALID',
      'Select an unlocked headline, subhead, CTA or tag with text.',
    );
  return {
    layer_id: layer.id,
    field_role: layer.role,
    current_text: layer.props.text,
    max_chars: layerCapacity(layer),
  };
}

function layerCapacity({ bbox, props }: DesignLayerText) {
  const width = Math.max(
    props.font_size * 0.6 + (props.letter_spacing ?? 0),
    props.font_size * 0.3,
  );
  const columns = Math.max(1, Math.floor(bbox.w / width));
  const lines = Math.max(1, Math.floor(bbox.h / (props.font_size * (props.line_height ?? 1.2))));
  return Math.min(2200, columns * lines);
}

const issue = (path: string, message: string): ValidationIssue => ({
  path,
  message,
  keyword: 'semantic',
});

function acceptsPatch(document: DesignDocument, patch: ContentInterpretFeedbackPropertyPatch) {
  const draft = structuredClone(document);
  const layer = draft.layers.find(({ id }) => id === patch.layer_id);
  if (!layer || layer.locked) return false;
  const { x, y, w, h, ...props } = patch.set;
  Object.assign(layer.props, props);
  Object.assign(layer.bbox, {
    x: x ?? layer.bbox.x,
    y: y ?? layer.bbox.y,
    w: w ?? layer.bbox.w,
    h: h ?? layer.bbox.h,
  });
  try {
    validateDesignDocument(draft, document.post_id);
    return true;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return false;
  }
}

export function checkFeedbackResult(
  input: ContentInterpretFeedbackInput,
  output: Omit<ContentInterpretFeedbackOutput, 'property_patch'> & { property_patch: unknown },
  document: DesignDocument,
) {
  const { routing, property_patch: candidate } = output;
  const { target, constraint_text, clarifying_question } = routing;
  if (
    routing.remember !== (routing.scope === 'remember') ||
    (routing.remember && !input.remember_ticked)
  )
    return { issue: issue('/routing/remember', 'must match scope and the request preference') };
  if (routing.confidence < 0.5 && (target !== 'ambiguous' || !clarifying_question?.trim()))
    return { issue: issue('/routing', 'low confidence requires a clarifying question') };

  const proposed = validate('content-interpret-feedback-property-patch', candidate).valid
    ? (candidate as ContentInterpretFeedbackPropertyPatch)
    : null;
  const patch =
    target === 'parameter' && proposed && acceptsPatch(document, proposed) ? proposed : null;
  const matching = document.layers.filter(({ role }) => role === routing.layer_role);
  const patchLayer = document.layers.find(({ id }) => id === proposed?.layer_id);
  const layerId =
    target === 'parameter'
      ? patchLayer?.id
      : (target === 'text_field' || target === 'background') && matching.length === 1
        ? matching[0]?.id
        : null;
  return {
    result: {
      routing: { target, layer_id: layerId ?? null, clarifying_question, constraint_text },
      patch,
      warnings:
        (target === 'parameter' || candidate !== null) && !patch
          ? [
              ...output.warnings,
              'The suggested property patch could not be applied to the saved design.',
            ]
          : output.warnings,
    },
  };
}

/**
 * The AI service does not echo a text layer's stored line breaks. The returned overlays are never
 * saved, so missing `lines` is not a change; different `lines` still is.
 */
function withoutDroppedLines(
  original: DesignDocument['layers'],
  returned: DesignDocument['layers'],
) {
  return original.map((layer, index) => {
    const echoed = returned[index];
    if (!('lines' in layer.props) || (echoed && 'lines' in echoed.props)) return layer;
    const props = Object.fromEntries(
      Object.entries(layer.props).filter(([key]) => key !== 'lines'),
    );
    return { ...layer, props };
  });
}

export function checkBackgroundResult(
  document: DesignDocument,
  output: ContentRegenerateBackgroundOutput,
  brandId: string,
  aiOperationId: string,
) {
  let checked: ReturnType<typeof validateDesignDocument>;
  try {
    checked = validateDesignDocument(output.design_document, document.post_id);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { issue: issue('/design_document', error.message) };
  }
  const { layers: originalLayers, ...originalFields } = document;
  const { layers, ...fields } = checked.document;
  if (
    !isDeepStrictEqual(fields, originalFields) ||
    !isDeepStrictEqual(layers.slice(1), withoutDroppedLines(originalLayers, layers).slice(1))
  )
    return { issue: issue('/design_document', 'only the background layer may change') };

  const assets = checkGeneratedBackground(output, checked.document, brandId, aiOperationId);
  if (assets.issue) return { issue: assets.issue };
  const originalAssets = new Set(designAssetIds(document));
  if (checked.assetIds.some((id) => !originalAssets.has(id) && !assets.generated.has(id)))
    return {
      issue: issue('/design_document/layers/0', 'must reference a pinned or generated asset'),
    };
  return {
    result: {
      asset_ids: output.background_candidates,
      warnings: output.warnings,
      needs_input: output.needs_input,
    },
  };
}
