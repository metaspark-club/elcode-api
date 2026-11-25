import { readFileSync } from 'node:fs';
import { schemaNames, schemas } from '@elcode-org/contracts';
import type { SchemaName } from '@elcode-org/contracts';

/** Response schemas of the public HTTP API, owned by this repository (D-28). */
export const apiSchemaNames = [
  'api-brand',
  'api-brand-list',
  'api-error',
  'api-fact',
  'api-fact-list',
  'api-health-live',
  'api-health-ready',
  'api-operation',
  'api-operation-created',
  'api-strategy-answer',
  'api-strategy-answers',
  'api-strategy-field',
  'api-strategy-questions',
  'api-strategy-package',
  'api-strategy-section-review',
  'api-strategy-version',
  'api-strategy-version-list',
] as const;

export type ApiSchemaName = (typeof apiSchemaNames)[number];

export type JsonSchema = Record<string, unknown>;

/** Directory of the committed description: `openapi/` at the repository root (from `src/` and `dist/`). */
export const openApiDirectory = new URL('../../openapi/', import.meta.url);

/** The committed description, read by the drift test and by the web app (D-28). */
export const descriptionFile = new URL('elcode-api.openapi.json', openApiDirectory);

const loaded = new Map<ApiSchemaName, JsonSchema>();

function isApiSchemaName(name: string): name is ApiSchemaName {
  return (apiSchemaNames as readonly string[]).includes(name);
}

function isContractSchemaName(name: string): name is SchemaName {
  return (schemaNames as readonly string[]).includes(name);
}

/** One of this repository's `openapi/schemas/api-*.json` files, parsed. */
export function apiSchema(name: ApiSchemaName): JsonSchema {
  let schema = loaded.get(name);
  if (!schema) {
    schema = JSON.parse(
      readFileSync(new URL(`schemas/${name}.json`, openApiDirectory), 'utf8'),
    ) as JsonSchema;
    loaded.set(name, schema);
  }
  return schema;
}

/**
 * A schema referenced by file name: the API's own `api-*` schemas, or an AI schema from the
 * installed contracts package (its deprecated `api-*` copies are never used).
 */
export function referencedSchema(name: string): JsonSchema {
  if (isApiSchemaName(name)) return apiSchema(name);
  if (name.startsWith('api-') || !isContractSchemaName(name)) {
    throw new Error(`Unknown schema reference: ${name}.json`);
  }
  return schemas[name];
}

/** A copy without `$id` and `$schema`, for embedding under `components.schemas`. */
export function withoutIdentity(schema: JsonSchema): JsonSchema {
  const copy = { ...schema };
  delete copy.$id;
  delete copy.$schema;
  return copy;
}
