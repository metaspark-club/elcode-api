import type { DesignDocument } from '@elcode-org/contracts';

export interface GeneratedLayerRewrite {
  layer_id: string;
  options: { text: string }[];
}

export function changedDesignText(
  document: DesignDocument,
  generated?: DesignDocument,
  rewrites: GeneratedLayerRewrite[] = [],
) {
  const original = new Map<string, Set<string>>();
  for (const layer of generated?.layers ?? []) {
    if (layer.type === 'text') original.set(layer.id, new Set([layer.props.text]));
  }
  for (const { layer_id, options } of rewrites) {
    const texts = original.get(layer_id) ?? new Set<string>();
    for (const { text } of options) texts.add(text);
    original.set(layer_id, texts);
  }

  return document.layers.flatMap((layer) =>
    layer.type === 'text' && !original.get(layer.id)?.has(layer.props.text)
      ? [{ layer_id: layer.id, text: layer.props.text }]
      : [],
  );
}
