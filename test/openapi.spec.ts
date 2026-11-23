import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { schemas } from '@elcode-org/contracts';
import { createBody } from '../src/ai-integration/operations.schemas.js';
import { createBrandBody } from '../src/brands/brands.schemas.js';
import { operationStates, proposalStates } from '../src/ai-integration/state-machines.js';
import { buildOpenApi } from '../src/openapi/build-openapi.js';
import { routes } from '../src/openapi/routes.js';

const require = createRequire(import.meta.url);

it('shares the exact create-brand schema with the controller', () => {
  const route = routes.find((entry) => entry.operationId === 'createBrand');
  expect(route?.body).toBe(createBrandBody);
});

it('matches the description shipped in the installed contracts package', () => {
  const path = require.resolve('@elcode-org/contracts/openapi/elcode-api.openapi.json');
  expect(buildOpenApi()).toEqual(JSON.parse(readFileSync(path, 'utf8')));
});

it('shares the exact create schema with the controller', () => {
  const route = routes.find((entry) => entry.operationId === 'createOperation');
  expect(route?.body).toBe(createBody);
});

it('references contract responses and the echo input without copying their shapes', () => {
  const document = buildOpenApi();
  for (const path of Object.values(document.paths)) {
    for (const operation of Object.values(path)) {
      for (const response of Object.values(operation.responses)) {
        const schema = response.content['application/json'].schema;
        expect(Object.keys(schema)).toEqual(['$ref']);
        expect(schema.$ref).toMatch(/^\.\.\/schemas\/api-[a-z-]+\.json$/);
      }
    }
  }
  const body = document.paths['/brands/{brandId}/operations']?.post?.requestBody;
  expect(body?.content['application/json'].schema.properties?.input).toEqual({
    $ref: '../schemas/system-echo-input.json',
  });
  expect(buildOpenApi()).toEqual(document);
});

it('keeps API operation and proposal states aligned with the installed schemas', () => {
  expect(schemas['operation-state'].enum).toEqual(operationStates);
  // Read through JSON at the package boundary: 0.1.0 intentionally has no api-operation.
  const path = require.resolve('@elcode-org/contracts/schemas/api-operation.json');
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
    .parse(JSON.parse(readFileSync(path, 'utf8')));
  expect(operation.properties.proposal.anyOf[0]?.properties?.state.enum).toEqual(proposalStates);
});
