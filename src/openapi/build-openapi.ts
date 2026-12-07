import { STATUS_CODES } from 'node:http';
import { z } from 'zod';
import { createBody } from '../ai-integration/operations.schemas.js';
import { saveDesignDraftBody } from '../designs/designs.schemas.js';
import { REQUEST_ID_PATTERN } from '../logging/request-id.js';
import { referencedSchema, withoutIdentity } from './api-schemas.js';
import type { JsonSchema } from './api-schemas.js';
import { routes } from './routes.js';

/** Prefix of every schema reference in the bundled description. */
export const COMPONENT_REF = '#/components/schemas/';

// Schema files reference each other by file name, e.g. `uuid.json` or `api-brand.json#/x`.
const FILE_REF = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.json(?:#(\/.*))?$/;

function requestSchema(schema: z.ZodType) {
  const result = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io: 'input',
    // The controller validates this object through validateOperationInput after zod.
    // Replace that deliberately free-form zod node with the actual contract it uses.
    override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema === createBody.shape.input) {
        jsonSchema.$ref = 'system-echo-input.json';
      }
      if (zodSchema === saveDesignDraftBody.shape.document) {
        delete jsonSchema.type;
        delete jsonSchema.properties;
        delete jsonSchema.additionalProperties;
        jsonSchema.$ref = 'design-document.json';
      }
    },
  });
  delete result.$schema;
  return result;
}

/**
 * Rewrites every file reference under `node` to a component reference, and copies each
 * referenced schema (and what it references) into `components`. The result has no external
 * reference, so the web app can generate its types from this one file (D-28).
 */
function bundle(node: unknown, components: Map<string, JsonSchema>): unknown {
  if (Array.isArray(node)) return node.map((item) => bundle(item, components));
  if (node === null || typeof node !== 'object') return node;
  const result: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref') {
      if (typeof value !== 'string') throw new Error('A $ref must be a string');
      if (value.startsWith(COMPONENT_REF)) {
        result[key] = value;
        continue;
      }
      const match = FILE_REF.exec(value);
      if (!match?.[1]) throw new Error(`Unsupported schema reference: ${value}`);
      const name = match[1];
      if (!components.has(name)) {
        // Reserve the name first: schemas may reference themselves or each other.
        components.set(name, {});
        components.set(
          name,
          bundle(withoutIdentity(referencedSchema(name)), components) as JsonSchema,
        );
      }
      result[key] = `${COMPONENT_REF}${name}${match[2] ?? ''}`;
    } else {
      result[key] = bundle(value, components);
    }
  }
  return result;
}

const requestIdSchema = { type: 'string', pattern: REQUEST_ID_PATTERN } as const;
const requestIdDescription =
  'Correlation ID: 1–128 ASCII letters, digits, underscores or hyphens. Invalid or absent request headers are replaced with a UUID. Every response echoes the accepted or generated ID.';

const pathParameterDescriptions: Readonly<Record<string, string>> = {
  brandId: 'Brand workspace UUID.',
  evidenceId: 'Evidence item UUID.',
  conflictId: 'Fact conflict UUID.',
  factId: 'Fact UUID.',
  postId: 'Post UUID.',
  fileId: 'Source file UUID.',
  followUpId: 'Follow-up question UUID.',
  number: 'Frozen design version number, starting at 1.',
  operationId: 'Operation UUID.',
  questionId: 'Strategy question ID from the catalog, for example `B1` or `4.3`.',
  revision: 'Source file revision number, starting at 1.',
  rewriteId: 'Caption rewrite UUID.',
  sectionId: 'Strategy section ID, `s1` to `s7`.',
  suggestionId: 'Strategy suggestion UUID.',
  versionNumber: 'Published package version number, starting at 1.',
};

interface DocumentOperation {
  operationId: string;
  summary: string;
  description?: string;
  tags: string[];
  parameters: {
    name: string;
    in: 'path' | 'query' | 'header';
    required: boolean;
    description: string;
    schema: z.core.JSONSchema.BaseSchema;
  }[];
  requestBody?: {
    required: boolean;
    content: { 'application/json': { schema: z.core.JSONSchema.BaseSchema } };
  };
  responses: Record<
    string,
    {
      description: string;
      headers: Record<
        string,
        { description: string; schema: { type: 'string'; pattern?: string; const?: string } }
      >;
      content:
        | { 'application/json': { schema: { $ref: string } } }
        | { 'text/markdown': { schema: { type: 'string' } } };
    }
  >;
}

/**
 * Version of the public HTTP API (semver), independent of the package version.
 * Bump it whenever a route, request or referenced response schema changes.
 */
export const PUBLIC_API_VERSION = '0.15.0';

/** Pure, deterministic description of the public HTTP app, independent of Nest startup. */
export function buildOpenApi() {
  const paths: Record<string, Record<string, DocumentOperation>> = {};
  for (const route of routes) {
    const parameters: DocumentOperation['parameters'] = [];
    for (const [name, schema] of Object.entries(route.params?.shape ?? {})) {
      const description = pathParameterDescriptions[name];
      if (description === undefined) throw new Error(`No description for path parameter ${name}`);
      parameters.push({
        name,
        in: 'path',
        required: true,
        description,
        schema: requestSchema(schema),
      });
    }
    for (const [name, schema] of Object.entries(route.query?.shape ?? {})) {
      const { description, ...parameterSchema } = requestSchema(schema);
      if (!description) throw new Error(`No description for query parameter ${name}`);
      parameters.push({
        name,
        in: 'query',
        required: !schema.safeParse(undefined).success,
        description,
        schema: parameterSchema,
      });
    }
    parameters.push({
      name: 'X-Request-Id',
      in: 'header',
      required: false,
      description: requestIdDescription,
      schema: requestIdSchema,
    });
    const responses: DocumentOperation['responses'] = Object.fromEntries(
      Object.entries(route.responses).map(([status, response]) => [
        status,
        {
          description: STATUS_CODES[Number(status)] ?? status,
          headers: {
            'X-Request-Id': { description: requestIdDescription, schema: requestIdSchema },
            ...(typeof response === 'string'
              ? {}
              : {
                  'Content-Disposition': {
                    description: 'Downloads the UTF-8 Markdown as a file.',
                    schema: { type: 'string', const: response.disposition },
                  },
                }),
          },
          content:
            typeof response === 'string'
              ? { 'application/json': { schema: { $ref: `${response}.json` } } }
              : { [response.mediaType]: { schema: { type: 'string' } } },
        },
      ]),
    );
    const path = (paths[route.path] ??= {});
    path[route.method] = {
      operationId: route.operationId,
      summary: route.summary,
      ...(route.description ? { description: route.description } : {}),
      tags: [route.tag],
      parameters,
      ...(route.body
        ? {
            requestBody: {
              required: route.bodyRequired ?? true,
              content: { 'application/json': { schema: requestSchema(route.body) } },
            },
          }
        : {}),
      responses,
    };
  }
  const components = new Map<string, JsonSchema>();
  const bundledPaths = bundle(paths, components) as typeof paths;
  return {
    openapi: '3.1.0',
    info: {
      title: 'ELCODE Marketing Intelligence public API',
      version: PUBLIC_API_VERSION,
      description:
        'Public HTTP API called by the web app. Generated by elcode-api with pnpm openapi:generate; never edit this file by hand. Response schemas are the API’s own (openapi/schemas); the AI schemas they use come from the installed contracts package (D-28). Release 1 has no end-user authentication (D-04).',
    },
    tags: [
      { name: 'Brands', description: 'Brand workspaces: list and create (D-25).' },
      {
        name: 'Settings',
        description: 'Workspace settings: timezone and default customer action (D-32).',
      },
      { name: 'Strategy', description: 'Strategy questions and answers (D-26).' },
      {
        name: 'Facts',
        description: 'Brand facts, evidence review, public-use rules (D-13), and conflict review.',
      },
      { name: 'Follow-ups', description: 'Follow-up questions about strategy gaps.' },
      { name: 'Dashboard', description: 'The next action for the brand workspace.' },
      { name: 'Posts', description: 'Posts, briefs, captions and designs.' },
      {
        name: 'Sources',
        description: 'Source files, revisions, usage decisions and the file review queue (D-13).',
      },
      { name: 'Operations', description: 'Public background operations and proposals.' },
      { name: 'Health', description: 'Process liveness and dependency readiness.' },
    ],
    servers: [{ url: '/', description: 'API on the current origin (including local development)' }],
    paths: bundledPaths,
    components: {
      schemas: Object.fromEntries([...components].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    },
  };
}
