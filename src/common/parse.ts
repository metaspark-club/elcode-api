import type { z } from 'zod';
import { ApiError } from './errors/api.error.js';

/**
 * Parses transport input (path, query or body) with its schema, or throws the endpoint's error.
 * Each endpoint keeps its own status, code and message.
 */
export function parse<T>(schema: z.ZodType<T>, input: unknown, error: () => ApiError): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw error();
  return parsed.data;
}

/** A 404 with the given message, as a factory for `parse`. */
export const notFound = (message: string) => () => new ApiError(404, 'NOT_FOUND', message);

/** A 400 with the given message, as a factory for `parse`. */
export const badRequest = (message: string) => () => new ApiError(400, 'BAD_REQUEST', message);

/** The one "brand not found" error, for an invalid brand ID and for a brand that doesn't exist. */
export const brandNotFound = notFound('Brand not found');
