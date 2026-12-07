import { z } from 'zod';
export const operationTypes = [
  'system.echo',
  'content.generate_captions',
  'content.generate_visual_draft',
  'content.interpret_feedback',
  'content.regenerate_background',
  'content.rewrite_caption_field',
  'ingestion.parse_document',
  'ingestion.screen_passages',
  'ingestion.classify_source',
  'ingestion.extract_evidence',
  'ingestion.describe_photo',
  'ingestion.embed_texts',
  'ingestion.detect_conflicts',
  'ingestion.generate_questions',
  'ingestion.analyse_answers',
  'ingestion.suggest_answers',
  // Retain compatibility with records written using the originally registered names.
  'parse_document',
  'screen_passages',
  'classify_source',
  'extract_evidence',
  'describe_photo',
  'embed_texts',
  'detect_conflicts',
  'generate_questions',
  'suggest_answers',
  'generate_captions',
  'generate_visual',
  'revise_visual',
] as const;
export const operationTypeSchema = z.enum(operationTypes);
export type OperationType = z.infer<typeof operationTypeSchema>;
