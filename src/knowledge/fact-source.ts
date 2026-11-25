import { z } from 'zod';

const revisionId = z.uuid();
const passageLabel = z.string().regex(/^P[1-9][0-9]*$/);
const page = z.int().positive();
const quote = z.string().refine((value) => {
  // U+FEFF inside a word is not a word break (JavaScript's \s matches it).
  const words = value.replaceAll('﻿', '').trim().split(/\s+/u);
  return words.length <= 25 && words[0] !== '';
});

export const evidenceSourceLocator = z.object({
  source_revision_id: revisionId,
  passage_label: passageLabel,
  page: page.nullable(),
  heading: z.string().nullable(),
  quote,
});

/** Earlier strategy snapshots may have a locator without a passage label or a quote. */
export const factSourceLocator = z.object({
  source_revision_id: revisionId,
  passage_label: passageLabel.optional(),
  page: page.nullish(),
  heading: z.string().nullish(),
  quote: quote.optional().catch(undefined),
});

export type FactSourceLocator = z.infer<typeof factSourceLocator>;
