import { createHash } from 'node:crypto';
import { fixtures, validateOperationOutput } from '@elcode-org/contracts';
import type {
  ErrorInfo,
  IngestionAnalyseAnswersInput,
  IngestionAnalyseAnswersOutput,
  IngestionClassifySourceInput,
  IngestionClassifySourceOutput,
  IngestionDescribePhotoInput,
  IngestionDescribePhotoOutput,
  IngestionDetectConflictsInput,
  IngestionDetectConflictsOutput,
  IngestionEmbedTextsInput,
  IngestionEmbedTextsOutput,
  IngestionEmbedTextsResult,
  IngestionExtractEvidenceInput,
  IngestionExtractEvidenceOutput,
  IngestionGenerateQuestionsInput,
  IngestionGenerateQuestionsOutput,
  IngestionParseDocumentInput,
  IngestionParseDocumentOutput,
  IngestionScreenPassagesInput,
  IngestionScreenPassagesOutput,
  IngestionSuggestAnswersInput,
  IngestionSuggestAnswersOutput,
  OperationType,
  SchemaName,
} from '@elcode-org/contracts';

// Pure builders from an ingestion operation's input to its output. Every ID, label and quote in an
// output comes from the input, so results pass the API's semantic checks; fields the input doesn't
// decide come from the contract's valid output fixture (D-27).

export type IngestionOperationType = Extract<OperationType, `ingestion.${string}`>;

const EMBEDDING_DIMENSIONS = 1024;
const MAX_QUESTIONS = 3;
// A deliberately obvious marker so tests can exercise instruction-like screening.
const INSTRUCTION_LIKE = /ignore (?:all )?(?:previous|prior) instructions/i;
const FILE_ERRORS = {
  file_unreadable: 'The file is corrupt, encrypted or cannot be opened',
  no_text_layer: 'The PDF has no text layer',
  unsupported_file_type: 'The file is outside the supported formats',
  file_too_large: 'The file exceeds the size or page limit',
} as const;

/** The operation's happy-path output fixture, checked against its schema. */
function loadTemplate(type: IngestionOperationType, name: SchemaName): unknown {
  const fixture = fixtures[name]?.valid['happy-path'];
  if (fixture === undefined || !validateOperationOutput(type, fixture).valid) {
    throw new Error(`Missing or invalid ${name} happy-path fixture`);
  }
  return fixture;
}

// Checked once when the mock starts, so a bad contracts package fails at startup.
const templates = {
  parseDocument: loadTemplate(
    'ingestion.parse_document',
    'ingestion-parse-document-output',
  ) as IngestionParseDocumentOutput,
  classifySource: loadTemplate(
    'ingestion.classify_source',
    'ingestion-classify-source-output',
  ) as IngestionClassifySourceOutput,
  extractEvidence: loadTemplate(
    'ingestion.extract_evidence',
    'ingestion-extract-evidence-output',
  ) as IngestionExtractEvidenceOutput,
  describePhoto: loadTemplate(
    'ingestion.describe_photo',
    'ingestion-describe-photo-output',
  ) as IngestionDescribePhotoOutput,
};

/** The first sentence of a text, an exact substring of it; null when the text is blank. */
function firstSentence(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const end = /[.!?](?=\s|$)/.exec(trimmed);
  return end ? trimmed.slice(0, end.index + 1) : trimmed;
}

function instructionLikeQuote(text: string): string | null {
  return INSTRUCTION_LIKE.exec(text)?.[0] ?? null;
}

function parseDocument(input: IngestionParseDocumentInput): IngestionParseDocumentOutput {
  // The mock never fetches files: a signed file gets the fixture's passages.
  if (!('text' in input)) {
    return structuredClone(templates.parseDocument);
  }
  const paragraphs = input.text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
  return {
    passages: paragraphs.map((text, index) => ({
      ordinal: index + 1,
      text,
      language: 'en',
      locator: { page: null, page_end: null, heading_path: [], paragraph: index + 1, table: null },
    })),
    language: 'en',
    parser: 'mock',
    page_count: null,
    text_coverage: 1,
  };
}

function screenPassages(input: IngestionScreenPassagesInput): IngestionScreenPassagesOutput {
  return {
    results: input.passages.map((passage) => {
      const quote = instructionLikeQuote(passage.text);
      return { passage: passage.label, instruction_like: quote !== null, quote, confidence: 0.97 };
    }),
  };
}

function classifySource(input: IngestionClassifySourceInput): IngestionClassifySourceOutput {
  return {
    ...structuredClone(templates.classifySource),
    contains_instruction_like_text: input.passages.some(
      (passage) => instructionLikeQuote(passage.text) !== null,
    ),
  };
}

function extractEvidence(input: IngestionExtractEvidenceInput): IngestionExtractEvidenceOutput {
  const [item] = templates.extractEvidence.items;
  if (!item) throw new Error('The extract-evidence fixture has no item');
  // Only the kind of evidence comes from the fixture; nothing names an entity or field it didn't see.
  const { type, support_level, sensitivity, confidence } = item;
  const items = input.passages.flatMap((passage) => {
    const quote = firstSentence(passage.text);
    if (quote === null) return [];
    return [
      {
        passage: passage.label,
        text: quote,
        quote,
        type,
        support_level,
        entities: [],
        field_hints: [],
        sensitivity,
        confidence,
      },
    ];
  });
  return { items, dropped_items: input.passages.length - items.length };
}

function describePhoto(input: IngestionDescribePhotoInput): IngestionDescribePhotoOutput {
  const output = structuredClone(templates.describePhoto);
  const pillar = input.pillar_names?.[0];
  const [use] = output.suggested_uses;
  return {
    ...output,
    suggested_uses: pillar !== undefined && use ? [{ ...use, pillar }] : [],
  };
}

function embeddingText(fields: IngestionEmbedTextsInput['items'][number]['fields']): string {
  return Object.values(fields)
    .map((value) => (Array.isArray(value) ? value.join(', ') : value))
    .join('\n');
}

/** A unit-length vector derived only from the text, so the same text always embeds the same way. */
function embedding(text: string): number[] {
  const values: number[] = [];
  for (let block = 0; values.length < EMBEDDING_DIMENSIONS; block += 1) {
    const digest = createHash('sha256')
      .update(`${String(block)}\u0000${text}`)
      .digest();
    for (let offset = 0; offset < digest.length; offset += 2) {
      values.push(digest.readUInt16BE(offset) / 32767.5 - 1);
    }
  }
  const norm = Math.hypot(...values) || 1;
  return values.map((value) => value / norm);
}

function embedTexts(input: IngestionEmbedTextsInput): IngestionEmbedTextsOutput {
  return {
    dimensions: EMBEDDING_DIMENSIONS,
    results: input.items.map((item) => {
      const text = embeddingText(item.fields);
      // The generated type is a 1024-tuple; embedding() always returns exactly that many.
      const vector = embedding(text) as IngestionEmbedTextsResult['vector'];
      return { item_id: item.item_id, text, vector };
    }),
  };
}

function detectConflicts(input: IngestionDetectConflictsInput): IngestionDetectConflictsOutput {
  return {
    results: input.clusters.map((cluster) => {
      const [first, second, ...rest] = cluster.statements;
      if (first.text === second.text) {
        return {
          cluster_id: cluster.cluster_id,
          conflicts: [],
          consistent: cluster.statements.map((statement) => statement.id),
        };
      }
      return {
        cluster_id: cluster.cluster_id,
        conflicts: [
          {
            ids: [first.id, second.id],
            topic: 'Mock conflict',
            explanation: 'The first two statements in the cluster differ.',
            severity: 'material',
            suggested_question: `Which is correct: "${first.text}" or "${second.text}"?`,
          },
        ],
        consistent: rest.map((statement) => statement.id),
      };
    }),
  };
}

function generateQuestions(
  input: IngestionGenerateQuestionsInput,
): IngestionGenerateQuestionsOutput {
  const asked = new Set(input.already_asked ?? []);
  return {
    questions: [...input.gaps]
      .sort((a, b) => a.rank - b.rank)
      .map((gap) => ({
        field_keys: [gap.field_key],
        text: `What should we know about ${gap.field_key}?`,
        answer_type: 'long' as const,
        options: [],
        needed_for: gap.why_it_matters,
        skippable: true,
      }))
      .filter((question) => !asked.has(question.text))
      .slice(0, MAX_QUESTIONS) as IngestionGenerateQuestionsOutput['questions'],
  };
}

function analyseAnswers(input: IngestionAnalyseAnswersInput): IngestionAnalyseAnswersOutput {
  const output: IngestionAnalyseAnswersOutput = {
    statements: [],
    claims: [],
    gaps: [],
    dropped_items: 0,
  };
  for (const answer of input.answers) {
    const quote = firstSentence(answer.answer_text);
    if (quote === null) {
      output.dropped_items += 1;
      continue;
    }
    output.statements.push({ answer_id: answer.answer_id, text: quote, quote });
    if (/\d/.test(quote)) {
      output.claims.push({
        answer_id: answer.answer_id,
        text: quote,
        quote,
        kind: 'number',
        needs_evidence: false,
      });
    }
    if (answer.answer_text.trim().split(/\s+/).length < 5) {
      output.gaps.push({
        answer_id: answer.answer_id,
        field_key: answer.field_key,
        reason: 'vague',
        detail: 'The answer is too short to act on.',
      });
    }
  }
  return output;
}

function suggestAnswers(input: IngestionSuggestAnswersInput): IngestionSuggestAnswersOutput {
  const [question, ...others] = input.questions;
  const [evidence] = input.evidence;
  const choice =
    question.answer_type === 'choice'
      ? question.options?.find((option) => option.length > 0)
      : undefined;
  return {
    suggestions: [
      {
        field_key: question.field_key,
        answer: choice ?? evidence.text,
        confidence: 0.9,
        supporting_ids: [evidence.id],
        rationale: `Based on ${evidence.source}.`,
      },
    ],
    unanswerable: others.map((other) => other.field_key),
    dropped_suggestions: 0,
  };
}

// The generic validation has already checked each input against its operation's schema.
const builders: Record<IngestionOperationType, (input: never) => object> = {
  'ingestion.parse_document': parseDocument,
  'ingestion.screen_passages': screenPassages,
  'ingestion.classify_source': classifySource,
  'ingestion.extract_evidence': extractEvidence,
  'ingestion.describe_photo': describePhoto,
  'ingestion.embed_texts': embedTexts,
  'ingestion.detect_conflicts': detectConflicts,
  'ingestion.generate_questions': generateQuestions,
  'ingestion.analyse_answers': analyseAnswers,
  'ingestion.suggest_answers': suggestAnswers,
};

export function isIngestionOperation(type: OperationType): type is IngestionOperationType {
  return Object.hasOwn(builders, type);
}

export function buildIngestionOutput(type: IngestionOperationType, input: object): object {
  return builders[type](input as never);
}

/**
 * The file error a file operation fails with when its file name starts with `mock-<code>`,
 * for example `mock-no_text_layer.pdf`.
 */
export function ingestionFileError(type: OperationType, input: object): ErrorInfo | null {
  if (type !== 'ingestion.parse_document' && type !== 'ingestion.describe_photo') return null;
  if (!('file_url' in input) || !('file_name' in input) || typeof input.file_name !== 'string') {
    return null;
  }
  const fileName = input.file_name;
  for (const [code, message] of Object.entries(FILE_ERRORS)) {
    if (fileName.startsWith(`mock-${code}`)) return { code, message, retryable: false };
  }
  return null;
}
