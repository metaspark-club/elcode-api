import { z } from 'zod';

const configSchema = z.object({
  AI_SHARED_SECRET: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0),
  MOCK_AI_PORT: z.coerce.number().int().min(1).max(65535).default(8000),
  MOCK_AI_SUCCESS_DELAY_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(300),
  MOCK_AI_SLOW_DELAY_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(600000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type MockAiConfig = Readonly<z.infer<typeof configSchema>>;
export const MOCK_CONFIG = Symbol('MOCK_CONFIG');

export function parseMockAiConfig(env: NodeJS.ProcessEnv): MockAiConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))].sort();
    throw new Error(`Invalid configuration: ${names.join(', ')}`);
  }
  return Object.freeze(result.data);
}
