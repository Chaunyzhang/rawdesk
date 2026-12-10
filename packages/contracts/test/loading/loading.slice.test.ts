import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const probe = fileURLToPath(new URL('load.mjs', import.meta.url));
const reachable = ['base.json', 'driver.json', 'organization.json', 'original.json', 'round.json', 'tree.json'];
function load(entry: string) {
  return JSON.parse(execFileSync(process.execPath, [probe, entry], { encoding: 'utf8' }));
}

it('starts each engine entry with only the schema metadata it actually reads', () => {
  expect(load('server.js')).toMatchObject({ schemas: [], ajv: false });
  expect(load('mcp/server.js')).toMatchObject({ schemas: ['base.json'], ajv: false });
});

it('loads only the requested group, deferring its documents and compiler until needed', () => {
  const result = load('base');
  expect(result.imported).toMatchObject({ schemas: [], ajv: false });
  expect(result.registered).toEqual(result.imported);
  expect(result.metadata).toMatchObject({ schemas: ['base.json'], ajv: false });
  expect(result.validated).toMatchObject({ schemas: reachable, ajv: true });
  expect(result.type).toBe('object');
  expect(result.valid).toBe(true);
});

it('keeps the synchronous ESM export under the default package condition', () => {
  const result = load('portable');
  expect(result.imported.schemas).toEqual(reachable);
  expect(result.validated.schemas).toEqual(reachable);
  expect(result.type).toBe('object');
  expect(result.valid).toBe(true);
});
