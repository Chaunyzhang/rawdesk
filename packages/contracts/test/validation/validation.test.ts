import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { expect, test, vi } from 'vitest';
import { getValidator } from '@rawdesk/contracts/base/validate';
import base from '@rawdesk/contracts/schema/base.json' with { type: 'json' };
import driver from '@rawdesk/contracts/schema/driver.json' with { type: 'json' };
import organization from '@rawdesk/contracts/schema/organization.json' with { type: 'json' };
import original from '@rawdesk/contracts/schema/original.json' with { type: 'json' };
import round from '@rawdesk/contracts/schema/round.json' with { type: 'json' };
import tree from '@rawdesk/contracts/schema/tree.json' with { type: 'json' };

test('defers compilation and matches eager Ajv for requests, branches and references', () => {
  const workspace = { ownerDeviceId: 'device', rootId: 'office', relativePath: '.' };
  const invalidWorkspace = { ...workspace, relativePath: '../outside' };
  const target = { deviceId: 'device', instanceId: 'fixture' };
  const create = { protocolMajor: 1, commandId: 'create', target, method: 'organization.create',
    params: { workspace } };
  const invalidCreate = { ...create, params: { ...create.params, workspace: invalidWorkspace } };
  const world = { ...target, worldId: 'world' };
  const member = { kind: 'role', id: 'ceo', displayName: 'CEO', executionScope: { scope: 'world', worldId: world.worldId } };
  const createMember = { ...create, target: world, params: member, expectedVersion: 0 };
  const workspaceRef = '#/definitions/WorkspaceRef';

  const lookup = vi.spyOn(Ajv.prototype, 'getSchema');
  try {
    expect(getValidator().schema).toEqual(base);
    expect(getValidator(base.$id)).toBe(getValidator());
    const check = getValidator(workspaceRef);
    expect(check.schema).toEqual(base.definitions.WorkspaceRef);
    expect(check.errors).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect(check(invalidWorkspace)).toBe(false);
    expect(check(workspace)).toBe(true);
    expect(lookup.mock.calls.filter(([ref]) => ref === base.$id + workspaceRef)).toHaveLength(1);
  } finally {
    lookup.mockRestore();
  }

  const eager = new Ajv({
    schemas: [base, driver, organization, original, round, tree],
    keywords: ['x-error', 'x-kind', 'x-owner', 'x-callers', 'x-result'],
    strictTypes: false,
  });
  const compare = (ref: string, accepted: unknown[], rejected: unknown[]) => {
    const expected = eager.getSchema(ref.startsWith('#') ? base.$id + ref : ref)!;
    const actual = getValidator(ref);
    expect(actual.schema).toEqual(expected.schema);
    for (const [valid, inputs] of [[false, rejected], [true, accepted]] as const) {
      for (const input of inputs) {
        expect(expected(input)).toBe(valid);
        expect(actual(input)).toBe(valid);
        expect(actual.errors).toEqual(expected.errors);
      }
    }
  };
  compare('#', [create, createMember], [invalidCreate, { ...create, protocolMajor: 2 }, { ...createMember, expectedVersion: 1 }]);
  compare(workspaceRef, [workspace], [invalidWorkspace, { rootId: 'office', relativePath: '.' }]);
  compare('organization.json#/definitions/CreateMemberParams', [member, { ...member, selection: { accountRef: 'agent' } }],
    [{ ...member, executionScope: {} }, { ...member, selection: {} }]);
  compare('#/definitions/Kind', ['owner'], ['unknown']);
  expect(() => getValidator('#/definitions/Missing')).toThrow('Expected a synchronous schema at base.json#/definitions/Missing');
});

test('validates all contract schemas against Ajv meta-schema', () => {
  const schemaDir = fileURLToPath(new URL('../../schema', import.meta.url));
  const files = readdirSync(schemaDir).filter(file => file.endsWith('.json')).sort();
  expect(files.length).toBeGreaterThanOrEqual(15);
  const schemas = files.map(file => JSON.parse(readFileSync(join(schemaDir, file), 'utf8')) as Record<string, unknown>);
  const metaCheck = new Ajv({
    schemas,
    keywords: ['x-error', 'x-kind', 'x-owner', 'x-callers', 'x-result'],
    strictTypes: false,
  });
  for (const [index, schema] of schemas.entries()) {
    expect(metaCheck.validateSchema(schema), files[index]).toBe(true);
    expect(metaCheck.errors, files[index]).toBeNull();
  }
});
