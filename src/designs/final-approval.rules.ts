import type { DesignDocument } from '@elcode-org/contracts';

export function changedDesignText(document: DesignDocument, generated?: DesignDocument) {
  const original = new Map<string, string>();
  for (const layer of generated?.layers ?? []) {
    if (layer.type === 'text') original.set(layer.id, layer.props.text);
  }

  return document.layers.flatMap((layer) =>
    layer.type === 'text' && original.get(layer.id) !== layer.props.text
      ? [{ layer_id: layer.id, text: layer.props.text }]
      : [],
  );
}
