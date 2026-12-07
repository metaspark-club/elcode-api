import { updateSettingsBody } from '../src/settings/settings.schemas.js';
import { customerActions, workspaceTimeZones } from '../src/settings/workspace-settings.rules.js';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { schemas } from '@elcode-org/contracts';
import { apiSchema, descriptionFile, withoutIdentity } from '../src/openapi/api-schemas.js';
import { COMPONENT_REF } from '../src/openapi/build-openapi.js';
import { createBody } from '../src/ai-integration/operations.schemas.js';
import { createBrandBody } from '../src/brands/brands.schemas.js';
import { saveDesignDraftBody } from '../src/designs/designs.schemas.js';
import {
  confirmEvidenceBody,
  evidenceDecisionBody,
  evidencePath,
  evidenceQuery,
} from '../src/knowledge/evidence-review.schemas.js';
import {
  createFactBody,
  factActionBody,
  factPath,
  factsPath,
  factsQuery,
  updateFactBody,
} from '../src/knowledge/facts.schemas.js';
import { operationStates, proposalStates } from '../src/ai-integration/state-machines.js';
import { buildOpenApi } from '../src/openapi/build-openapi.js';
import { routes } from '../src/openapi/routes.js';
import {
  createNoteBody,
  createSourceBody,
  listSourcesQuery,
  putSourceUsageBody,
  replaceSourceBody,
  replacementTextBody,
  sourceFilePath,
  sourceRevisionPath,
  sourcesPath,
} from '../src/sources/sources.schemas.js';
import {
  answerPath,
  answersPath,
  saveAnswerBody,
  publishBody,
  reviewBody,
  sectionPath,
  versionPath,
} from '../src/strategy/strategy.schemas.js';

it('shares the exact create-brand schema with the controller', () => {
  const route = routes.find((entry) => entry.operationId === 'createBrand');
  expect(route?.body).toBe(createBrandBody);
});

it('matches the committed description (run pnpm openapi:generate after a route change)', () => {
  expect(buildOpenApi()).toEqual(JSON.parse(readFileSync(descriptionFile, 'utf8')));
});

it('shares the exact create schema with the controller', () => {
  const route = routes.find((entry) => entry.operationId === 'createOperation');
  expect(route?.body).toBe(createBody);
});

function references(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(references);
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === '$ref' && typeof value === 'string' ? [value] : references(value),
  );
}

it('is self-contained: every reference points at a bundled component', () => {
  const document = buildOpenApi();
  const refs = references(document);
  expect(refs.length).toBeGreaterThan(0);
  for (const ref of refs) {
    expect(ref.startsWith(COMPONENT_REF)).toBe(true);
    // A ref may point inside a component (`name/$defs/x`); the component is the first segment.
    const [name = ''] = ref.slice(COMPONENT_REF.length).split('/');
    expect(document.components.schemas).toHaveProperty([name]);
  }
  for (const schema of Object.values(document.components.schemas)) {
    expect(schema).not.toHaveProperty('$id');
    expect(schema).not.toHaveProperty('$schema');
  }
});

it('references the API response schemas and the echo input without copying their shapes', () => {
  const document = buildOpenApi();
  for (const path of Object.values(document.paths)) {
    for (const operation of Object.values(path)) {
      for (const response of Object.values(operation.responses)) {
        if (!('application/json' in response.content)) continue;
        const schema = response.content['application/json'].schema;
        expect(Object.keys(schema)).toEqual(['$ref']);
        expect(schema.$ref).toMatch(/^#\/components\/schemas\/api-[a-z-]+$/);
      }
    }
  }
  const body = document.paths['/brands/{brandId}/operations']?.post?.requestBody;
  expect(body?.content['application/json'].schema.properties?.input).toEqual({
    $ref: `${COMPONENT_REF}system-echo-input`,
  });
  // AI schemas come from the installed contracts package, unchanged apart from their ids.
  expect(document.components.schemas.uuid).toEqual(withoutIdentity(schemas.uuid));
  expect(buildOpenApi()).toEqual(document);
});

it('shares the draft transport schema and references the format 2 document contract', () => {
  expect(routes.find((entry) => entry.operationId === 'saveDesignDraft')?.body).toBe(
    saveDesignDraftBody,
  );
  const document = buildOpenApi();
  const draft = document.paths['/brands/{brandId}/posts/{postId}/design/draft']?.put;
  expect(draft?.requestBody?.content['application/json'].schema).toMatchObject({
    required: ['expected_revision', 'document'],
    properties: { document: { $ref: `${COMPONENT_REF}design-document` } },
  });
  expect(document.components.schemas['design-document']).toMatchObject({
    properties: { schema_version: { const: 2 } },
  });
});

it('keeps API operation and proposal states aligned with the installed schemas', () => {
  expect(schemas['operation-state'].enum).toEqual(operationStates);
  const operation = z
    .object({
      properties: z.object({
        proposal: z.object({
          anyOf: z.array(
            z
              .object({
                properties: z
                  .object({
                    state: z.object({ enum: z.array(z.string()) }),
                  })
                  .optional(),
              })
              .loose(),
          ),
        }),
      }),
    })
    .parse(apiSchema('api-operation'));
  expect(operation.properties.proposal.anyOf[0]?.properties?.state.enum).toEqual(proposalStates);
});

it('shares the exact strategy schemas with the controller', () => {
  const review = routes.find((entry) => entry.operationId === 'reviewStrategySection');
  expect(review?.params).toBe(sectionPath);
  expect(review?.body).toBe(reviewBody);
  const publish = routes.find((entry) => entry.operationId === 'publishStrategyVersion');
  expect(publish?.params).toBe(answersPath);
  expect(publish?.body).toBe(publishBody);
  expect(routes.find((entry) => entry.operationId === 'getStrategyVersion')?.params).toBe(
    versionPath,
  );
  for (const operationId of ['getStrategyPackage', 'listStrategyVersions', 'exportBrandStrategy']) {
    expect(routes.find((entry) => entry.operationId === operationId)?.params).toBe(answersPath);
  }
  const save = routes.find((entry) => entry.operationId === 'saveStrategyAnswer');
  expect(save?.body).toBe(saveAnswerBody);
  expect(save?.params).toBe(answerPath);
  expect(routes.find((entry) => entry.operationId === 'listStrategyAnswers')?.params).toBe(
    answersPath,
  );
});

it('describes the Markdown attachment and its JSON error responses', () => {
  const route = buildOpenApi().paths['/brands/{brandId}/strategy/export.md']?.get;
  expect(route?.responses[200]).toMatchObject({
    content: { 'text/markdown': { schema: { type: 'string' } } },
    headers: {
      'Content-Disposition': {
        schema: { type: 'string', const: 'attachment; filename="brand-strategy.md"' },
      },
    },
  });
  for (const status of [404, 409]) {
    expect(route?.responses[status]).toMatchObject({
      content: { 'application/json': { schema: { $ref: `${COMPONENT_REF}api-error` } } },
    });
  }
});

it('describes every path parameter', () => {
  const parameters = Object.values(buildOpenApi().paths).flatMap((path) =>
    Object.values(path).flatMap((operation) =>
      operation.parameters.filter((parameter) => parameter.in === 'path'),
    ),
  );
  const names = new Set(parameters.map((parameter) => parameter.name));
  expect([...names].sort()).toEqual([
    'brandId',
    'conflictId',
    'evidenceId',
    'factId',
    'fileId',
    'followUpId',
    'number',
    'operationId',
    'postId',
    'questionId',
    'revision',
    'rewriteId',
    'sectionId',
    'suggestionId',
    'versionNumber',
  ]);
  for (const parameter of parameters) expect(parameter.description.trim()).not.toBe('');
});

it('describes the optional facts query filters from the controller schema', () => {
  expect(routes.find((entry) => entry.operationId === 'listFacts')?.query).toBe(factsQuery);
  const parameters = buildOpenApi().paths['/brands/{brandId}/facts']?.get?.parameters.filter(
    (parameter) => parameter.in === 'query',
  );
  expect(parameters).toMatchObject([
    { name: 'status', required: false, schema: { enum: ['unconfirmed', 'confirmed', 'retired'] } },
    { name: 'eligible', required: false, schema: { const: 'true' } },
  ]);
});

it('shares the source transport schemas and documents the archive filter', () => {
  const operations = new Map(routes.map((route) => [route.operationId, route]));
  expect(operations.get('createSourceFile')?.params).toBe(sourcesPath);
  expect(operations.get('createSourceFile')?.body).toBe(createSourceBody);
  expect(operations.get('createSourceRevision')?.params).toBe(sourceFilePath);
  expect(operations.get('createSourceRevision')?.body).toBe(replaceSourceBody);
  expect(operations.get('createSourceNote')?.params).toBe(sourcesPath);
  expect(operations.get('createSourceNote')?.body).toBe(createNoteBody);
  expect(operations.get('completeSourceRevision')?.params).toBe(sourceRevisionPath);
  expect(operations.get('getSourceDownload')?.params).toBe(sourceRevisionPath);
  expect(operations.get('listSourceProcessing')?.params).toBe(sourcesPath);
  expect(operations.get('listSourcePassages')?.params).toBe(sourceRevisionPath);
  expect(operations.get('listSourceEvidence')?.params).toBe(sourceRevisionPath);
  expect(operations.get('getPhotoDescription')?.params).toBe(sourceRevisionPath);
  expect(operations.get('replaceSourceText')?.params).toBe(sourceRevisionPath);
  expect(operations.get('replaceSourceText')?.body).toBe(replacementTextBody);
  expect(operations.get('retrySourceProcessing')?.params).toBe(sourceRevisionPath);
  expect(operations.get('listSourceFiles')?.query).toBe(listSourcesQuery);
  const filter = buildOpenApi().paths['/brands/{brandId}/files']?.get?.parameters.find(
    (parameter) => parameter.name === 'archived',
  );
  expect(filter).toMatchObject({
    in: 'query',
    required: false,
    schema: { enum: ['true', 'false'] },
  });
});

it('shares the usage decision and file review queue transport schemas', () => {
  const operations = new Map(routes.map((route) => [route.operationId, route]));
  expect(operations.get('getSourceUsage')?.params).toBe(sourceRevisionPath);
  expect(operations.get('putSourceUsage')?.params).toBe(sourceRevisionPath);
  expect(operations.get('putSourceUsage')?.body).toBe(putSourceUsageBody);
  expect(operations.get('listSourceReviewQueue')?.params).toBe(sourcesPath);
});

it('shares evidence review schemas with the controller', () => {
  const operations = new Map(routes.map((route) => [route.operationId, route]));
  expect(operations.get('listBrandEvidence')?.query).toBe(evidenceQuery);
  expect(operations.get('confirmEvidence')?.params).toBe(evidencePath);
  expect(operations.get('confirmEvidence')?.body).toBe(confirmEvidenceBody);
  expect(operations.get('rejectEvidence')?.body).toBe(evidenceDecisionBody);
  expect(operations.get('reopenEvidence')?.body).toBe(evidenceDecisionBody);
});

it('shares the exact fact schemas with the controller', () => {
  expect(routes.find((r) => r.operationId === 'listFacts')?.params).toBe(factsPath);
  const create = routes.find((r) => r.operationId === 'createFact');
  expect(create?.params).toBe(factsPath);
  expect(create?.body).toBe(createFactBody);
  const update = routes.find((r) => r.operationId === 'updateFact');
  expect(update?.params).toBe(factPath);
  expect(update?.body).toBe(updateFactBody);
  for (const operationId of ['confirmFact', 'retireFact', 'restoreFact']) {
    const route = routes.find((r) => r.operationId === operationId);
    expect(route?.params).toBe(factPath);
    expect(route?.body).toBe(factActionBody);
  }
});

it('shares the exact settings schema with the controller', () => {
  expect(routes.find((r) => r.operationId === 'updateSettings')?.body).toBe(updateSettingsBody);
});

it('lists exactly the timezones and customer actions the API accepts', () => {
  const settings = z
    .object({
      properties: z.object({
        timezone: z.object({ enum: z.array(z.string()) }),
        default_customer_action: z.object({ enum: z.array(z.string()) }),
      }),
    })
    .parse(apiSchema('api-workspace-settings'));
  expect(settings.properties.timezone.enum).toEqual([...workspaceTimeZones]);
  expect(settings.properties.default_customer_action.enum).toEqual([...customerActions]);
});
