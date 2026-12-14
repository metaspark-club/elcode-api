import type {
  IngestionDescribePhotoOutput,
  IngestionEmbedTextsInput,
  IngestionEmbedTextsItem,
  IngestionEmbedTextsOutput,
  ValidationIssue,
} from '@elcode-org/contracts';
import { hashInput, toJson } from '../ai-integration/input-hash.js';
import { usableText } from '../ingestion/ingestion.rules.js';

export const embedTexts = 'ingestion.embed_texts';
/** bge-m3's vector size (D-22). */
export const EMBEDDING_DIMENSIONS = 1024;
/** The contract's limit per call. */
export const EMBEDDING_BATCH_SIZE = 64;

/** What has a vector: the items posts may use, and the brief they are matched against (D-48). */
export const embeddingItemTypes = ['fact', 'passage', 'photo_description', 'query'] as const;
export type EmbeddingItemType = (typeof embeddingItemTypes)[number];

/**
 * An item at one revision: a fact, a passage (always revision 1), a photo's source revision, or a
 * post with its brief revision for `query`.
 */
export interface EmbeddingKey {
  itemType: EmbeddingItemType;
  itemId: string;
  itemRevision: number;
}

export interface EmbeddingContent {
  fact: { statement: string; condition: string | null };
  passage: { text: string; headings: readonly string[] };
  photo_description: Pick<
    IngestionDescribePhotoOutput,
    'description' | 'subjects' | 'setting' | 'mood' | 'tags'
  >;
  query: { text: string };
}

export const embeddingItemId = ({ itemType, itemId, itemRevision }: EmbeddingKey) =>
  `${itemType}:${itemId}:${String(itemRevision)}`;

const itemIdPattern =
  /^([a-z_]+):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9][0-9]{0,8})$/;

export function parseEmbeddingItemId(value: string): EmbeddingKey | undefined {
  const [, type, itemId, revision] = itemIdPattern.exec(value) ?? [];
  const itemType = embeddingItemTypes.find((known) => known === type);
  if (!itemType || !itemId) return undefined;
  return { itemType, itemId, itemRevision: Number(revision) };
}

/**
 * The service reads at most 1,500 words of an item and refuses requests over 5 MB. A character
 * takes at most six JSON bytes, so a full batch at these lengths stays below that.
 */
const MAX_TEXT = 9_000;
const MAX_LIST_ITEMS = 10;
const MAX_LIST_TEXT = 200;

function clean(value: string, max = MAX_TEXT) {
  const text = value.replace(/\s+/gu, ' ').trim();
  // Drop a character the cut would leave half of.
  return text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, '');
}
const cleanList = (values: readonly string[]) =>
  values
    .map((value) => clean(value, MAX_LIST_TEXT))
    .filter((value) => value !== '')
    .slice(0, MAX_LIST_ITEMS);

type Wire = Pick<IngestionEmbedTextsItem, 'type' | 'fields'>;

/** The fields the ingestion service's text template reads for each item type. */
const wire: { [T in EmbeddingItemType]: (content: EmbeddingContent[T]) => Wire } = {
  fact: ({ statement, condition }) => ({
    type: 'fact',
    fields: {
      statement: clean(condition ? `${statement} Condition: ${condition}` : statement),
    },
  }),
  passage: ({ text, headings }) => ({
    type: 'passage',
    fields: { text: clean(text), heading_path: cleanList(headings) },
  }),
  photo_description: ({ description, subjects, setting, mood, tags }) => ({
    type: 'photo_description',
    fields: {
      description: clean(description),
      subjects: cleanList(subjects),
      setting: clean(setting, MAX_LIST_TEXT),
      mood: cleanList(mood).join(', '),
      tags: cleanList(tags),
    },
  }),
  // The contract has no query type. Items are ranked within their own type, so the passage
  // template's fixed wording affects all of them alike.
  query: ({ text }) => ({ type: 'passage', fields: { text: clean(text) } }),
};

const mainField: Record<EmbeddingItemType, string> = {
  fact: 'statement',
  passage: 'text',
  photo_description: 'description',
  query: 'text',
};

/** The hash a stored vector is reused by: the same wire type and fields give the same vector. */
export function embeddingHash({ type, fields }: Wire) {
  return hashInput(toJson({ type, fields }), []);
}

/** What to send for an item, or undefined when it has no text to embed. */
export function embeddingInput<T extends EmbeddingItemType>(
  itemType: T,
  content: EmbeddingContent[T],
) {
  const item = wire[itemType](content);
  const text = item.fields[mainField[itemType]];
  if (typeof text !== 'string' || !usableText(text)) return undefined;
  return { ...item, hash: embeddingHash(item) };
}

function storableVector(vector: readonly number[]) {
  // pgvector stores 32-bit numbers, and cosine distance is undefined for a zero vector.
  const stored = vector.map(Math.fround);
  return stored.every(Number.isFinite) && Math.fround(Math.hypot(...stored)) > 0;
}

/** A result must hold exactly one usable vector for each requested item. */
export function checkEmbeddings(
  input: IngestionEmbedTextsInput,
  output: IngestionEmbedTextsOutput,
): ValidationIssue | undefined {
  const remaining = new Set(input.items.map(({ item_id }) => item_id));
  for (const [index, { item_id, vector }] of output.results.entries()) {
    const path = `/results/${String(index)}`;
    if (!remaining.delete(item_id))
      return {
        path: `${path}/item_id`,
        message: 'must identify a unique item from the request',
        keyword: 'semantic',
      };
    if (!storableVector(vector))
      return {
        path: `${path}/vector`,
        message: 'must be a storable vector with a direction',
        keyword: 'semantic',
      };
  }
  if (remaining.size > 0)
    return {
      path: '/results',
      message: 'must include a vector for each item',
      keyword: 'semantic',
    };
  return undefined;
}
