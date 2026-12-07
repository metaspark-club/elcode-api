import { readFileSync } from 'node:fs';
import { schemaNames, schemas } from '@elcode-org/contracts';
import type { SchemaName } from '@elcode-org/contracts';

/** Response schemas of the public HTTP API, owned by this repository (D-28). */
export const apiSchemaNames = [
  'api-brand',
  'api-brand-list',
  'api-conflict',
  'api-conflict-list',
  'api-conflict-detection',
  'api-dashboard-next-action',
  'api-design-ai-run',
  'api-design-assets',
  'api-design-draft',
  'api-design-generation',
  'api-design-render',
  'api-design-version',
  'api-error',
  'api-evidence-confirmation',
  'api-evidence-item',
  'api-evidence-list',
  'api-fact',
  'api-fact-list',
  'api-final-approval',
  'api-final-approval-download',
  'api-follow-up-question',
  'api-follow-up-questions',
  'api-health-live',
  'api-health-ready',
  'api-library-detail',
  'api-library-item',
  'api-library-list',
  'api-operation',
  'api-operation-created',
  'api-post',
  'api-post-captions',
  'api-post-context',
  'api-post-list',
  'api-processing-file',
  'api-processing-list',
  'api-source-file',
  'api-source-file-detail',
  'api-source-file-list',
  'api-source-photo-description',
  'api-source-passages',
  'api-source-review-queue',
  'api-source-revision',
  'api-source-upload',
  'api-source-download',
  'api-source-evidence',
  'api-source-usage',
  'api-source-usage-decision',
  'api-strategy-analysis',
  'api-strategy-suggestion',
  'api-strategy-suggestions',
  'api-strategy-suggestions-generated',
  'api-strategy-answer',
  'api-strategy-answers',
  'api-strategy-field',
  'api-strategy-questions',
  'api-strategy-package',
  'api-strategy-section-review',
  'api-strategy-version',
  'api-strategy-version-list',
  'api-workspace-settings',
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
