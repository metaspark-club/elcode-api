import { z } from 'zod';

const url = (protocols: string[]) =>
  z.url().refine((value) => URL.canParse(value) && protocols.includes(new URL(value).protocol));
const nonempty = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0);

const configSchema = z.object({
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    )
    .pipe(
      z.array(
        z
          .string()
          .refine(
            (item) =>
              URL.canParse(item) &&
              ['http:', 'https:'].includes(new URL(item).protocol) &&
              new URL(item).origin === item,
          ),
      ),
    )
    .readonly(),
  DATABASE_URL: url(['postgres:', 'postgresql:']),
  REDIS_URL: url(['redis:', 'rediss:']),
  QUEUE_PREFIX: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
    .default('elcode'),
  OPERATION_LEASE_MS: z.coerce.number().int().min(1000).default(60_000),
  REAPER_INTERVAL_MS: z.coerce.number().int().min(100).default(15_000),
  OPERATION_DEADLINE_MS: z.coerce.number().int().min(1000).default(600_000),
  S3_ENDPOINT: url(['http:', 'https:']),
  S3_BUCKET: z
    .string()
    .min(3)
    .max(63)
    .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/),
  AWS_ACCESS_KEY_ID: nonempty,
  AWS_SECRET_ACCESS_KEY: nonempty,
  AWS_REGION: nonempty,
  AI_SERVICE_URL: url(['http:', 'https:']),
  AI_SHARED_SECRET: nonempty,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export type AppConfig = Readonly<z.infer<typeof configSchema>>;
export const APP_CONFIG = Symbol('APP_CONFIG');

export function parseConfig(env: NodeJS.ProcessEnv): AppConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))].sort();
    throw new Error(`Invalid configuration: ${names.join(', ')}`);
  }
  return Object.freeze(result.data);
}
