import { readdirSync, readFileSync } from 'node:fs';
import { apiSchemaNames, openApiDirectory } from '../src/openapi/api-schemas.js';
import { apiSchemaErrors } from './api-schema-validator.js';

const schemasDirectory = new URL('schemas/', openApiDirectory);
const fixturesDirectory = new URL('fixtures/', openApiDirectory);

function fixtures(name: string, kind: 'valid' | 'invalid') {
  const directory = new URL(`${name}/${kind}/`, fixturesDirectory);
  return readdirSync(directory)
    .filter((file) => file.endsWith('.json'))
    .map((file) => ({
      file: `${name}/${kind}/${file}`,
      data: JSON.parse(readFileSync(new URL(file, directory), 'utf8')) as unknown,
    }));
}

it('registers exactly the schema files in openapi/schemas', () => {
  const files = readdirSync(schemasDirectory)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .sort();
  expect(files).toEqual([...apiSchemaNames].sort());
});

it('has fixtures for exactly the registered schemas', () => {
  expect(readdirSync(fixturesDirectory).sort()).toEqual([...apiSchemaNames].sort());
});

describe.each(apiSchemaNames)('%s', (name) => {
  it('accepts every valid fixture', () => {
    const valid = fixtures(name, 'valid');
    expect(valid.length).toBeGreaterThan(0);
    for (const { file, data } of valid)
      expect({ file, errors: apiSchemaErrors(name, data) }).toEqual({ file, errors: [] });
  });

  it('rejects every invalid fixture', () => {
    const invalid = fixtures(name, 'invalid');
    expect(invalid.length).toBeGreaterThan(0);
    for (const { file, data } of invalid) {
      expect({ file, rejected: apiSchemaErrors(name, data).length > 0 }).toEqual({
        file,
        rejected: true,
      });
    }
  });
});
it.each(['2026-02-30', '2026-2-01', 'not-a-date'])(
  'rejects an invalid fact date %s',
  (valid_from) => {
    const fact: unknown = JSON.parse(
      readFileSync(new URL('api-fact/valid/internal-unconfirmed.json', fixturesDirectory), 'utf8'),
    );
    if (typeof fact !== 'object' || fact === null) throw new Error('Invalid fixture');
    expect(apiSchemaErrors('api-fact', { ...fact, valid_from }).length).toBeGreaterThan(0);
  },
);
