import type { IngestionParseDocumentOutput, ValidationIssue } from '@elcode-org/contracts';

export const parseStep = 'parse_document';
export const screenStep = 'screen_passages';
export const classifyStep = 'classify_source';
export const extractStep = 'extract_evidence';
export const describePhotoStep = 'describe_photo';
export const processingSteps = [
  parseStep,
  screenStep,
  classifyStep,
  extractStep,
  describePhotoStep,
] as const;
export type ProcessingStep = (typeof processingSteps)[number];
export const parseDocument = 'ingestion.parse_document';
export const screenPassages = 'ingestion.screen_passages';
export const classifySource = 'ingestion.classify_source';
export const extractEvidence = 'ingestion.extract_evidence';
export const describePhoto = 'ingestion.describe_photo';
export const SCREEN_BATCH_SIZE = 20;
export const EXTRACT_BATCH_SIZE = 6;

export function isProcessingOperation(type: string) {
  return (
    type === parseDocument ||
    type === screenPassages ||
    type === classifySource ||
    type === extractEvidence ||
    type === describePhoto
  );
}

export function signedFileInputForSchema(input: unknown) {
  if (
    typeof input !== 'object' ||
    input === null ||
    !('file_url' in input) ||
    typeof input.file_url !== 'string'
  )
    return input;
  const url = URL.parse(input.file_url);
  if (
    url?.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !/^[0-9a-f]{64}$/.test(url.searchParams.get('X-Amz-Signature') ?? '')
  )
    return input;
  // Local S3 serves HTTP. The schema check uses HTTPS without changing the signed request.
  return { ...input, file_url: input.file_url.replace(/^http:/i, 'https:') };
}
export const processingStates = [
  'stored',
  'analysing',
  'ready_for_review',
  'needs_english_text',
  'needs_replacement_text',
  'failed',
] as const;
export type ProcessingState = (typeof processingStates)[number];

export interface ProcessingOutcome {
  state: ProcessingState;
  errorReason: string | null;
}

const fileErrors = new Map([
  ['no_text_layer', 'scanned image without text; paste the text'],
  ['file_unreadable', 'The file could not be read. Paste its text to continue.'],
  [
    'unsupported_file_type',
    'The parser cannot open this type of file. Paste its text to continue.',
  ],
]);

function pageLimitReason(maxPages: number) {
  return `too many pages (limit ${String(maxPages)})`;
}

type ParseError = { code: string; maxPages: number };

export function parseFailure(reason: string, aiError?: ParseError): ProcessingOutcome {
  const fileReason =
    aiError?.code === 'file_too_large'
      ? pageLimitReason(aiError.maxPages)
      : aiError && fileErrors.get(aiError.code);
  return fileReason
    ? { state: 'needs_replacement_text', errorReason: fileReason }
    : { state: 'failed', errorReason: reason };
}

export function processingFailure(
  type: string,
  reason: string,
  aiError?: ParseError,
): ProcessingOutcome {
  return type === parseDocument
    ? parseFailure(reason, aiError)
    : { state: 'failed', errorReason: reason };
}

export function parsedState(
  { language, passages, page_count, text_coverage }: IngestionParseDocumentOutput,
  { maxPages, minTextCoverage }: { maxPages: number; minTextCoverage: number },
): ProcessingOutcome & { warning: string | null } {
  if (page_count !== null && page_count > maxPages)
    return {
      state: 'needs_replacement_text',
      errorReason: pageLimitReason(maxPages),
      warning: null,
    };
  if (passages.length === 0)
    return {
      state: 'needs_replacement_text',
      errorReason: 'No readable text was found. Paste the text to continue.',
      warning: null,
    };
  const warning = text_coverage < minTextCoverage ? 'parts of this file have no text layer' : null;
  if (!/^en(?:-|$)/i.test(language))
    return {
      state: 'needs_english_text',
      errorReason: 'The document is not in English. Paste English text to continue.',
      warning,
    };
  return { state: 'analysing', errorReason: null, warning };
}

function issue(path: string, message: string): ValidationIssue {
  return { path, message, keyword: 'semantic' };
}

// PostgreSQL text and JSONB both reject NUL and unpaired surrogates.
export function usableText(value: string) {
  return /\S/u.test(value) && !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
}

export function checkParseOutput(
  output: IngestionParseDocumentOutput,
): ValidationIssue | undefined {
  const { passages, page_count: pages } = output;
  if (!usableText(output.language) || !usableText(output.parser))
    return issue('', 'language and parser must contain usable text');
  if (pages !== null && (!Number.isSafeInteger(pages) || pages < 0))
    return issue('/page_count', 'must be a non-negative page count');

  const labels = new Set<number>();
  for (const [index, passage] of passages.entries()) {
    const path = `/passages/${String(index)}`;
    if (
      !Number.isSafeInteger(passage.ordinal) ||
      passage.ordinal > 2_147_483_647 ||
      labels.has(passage.ordinal)
    )
      return issue(`${path}/ordinal`, 'must identify a unique passage ordinal');
    labels.add(passage.ordinal);
    if (!usableText(passage.text) || !usableText(passage.language))
      return issue(path, 'passage text and language must contain usable text');
    const { page, page_end: end, heading_path: headings, paragraph, table } = passage.locator;
    const positions = [page, end, paragraph, table];
    if (
      positions.some((value) => value != null && (!Number.isSafeInteger(value) || value < 1)) ||
      (end != null && (page == null || end < page)) ||
      (pages != null && [page, end].some((value) => value != null && value > pages)) ||
      headings?.some((heading) => !usableText(heading))
    )
      return issue(
        `${path}/locator`,
        'must contain a valid page range, positions, and heading path',
      );
  }
}
