import { z } from 'zod';
// Architecture section 7; the final contract list will be agreed with the AI team.
export const operationTypes = [
  'system.echo',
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
