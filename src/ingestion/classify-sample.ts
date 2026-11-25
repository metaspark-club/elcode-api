import type { IngestionLabelledPassage } from '@elcode-org/contracts';

function prefix(text: string, length: number): string {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/u, '');
}

export function classifySample(
  clean: readonly IngestionLabelledPassage[],
  headings: readonly string[],
  maxCharacters: number,
) {
  const passages: IngestionLabelledPassage[] = [];
  const outline: string[] = [];
  const passageBudget = headings.length ? Math.floor(maxCharacters * 0.75) : maxCharacters;
  let remaining = passageBudget;
  for (const { label, text } of clean) {
    const part = prefix(text, remaining);
    if (!part.length) break;
    passages.push({ label, text: part });
    remaining -= part.length;
    if (part.length < text.length) break;
  }
  remaining += maxCharacters - passageBudget;
  for (const heading of headings) {
    const part = prefix(heading, remaining);
    if (!part.length) break;
    outline.push(part);
    remaining -= part.length;
    if (part.length < heading.length) break;
  }
  return { passages, outline };
}
