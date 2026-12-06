import { Ajv } from 'ajv';
import { expect, test, vi } from 'vitest';
import { getValidator } from '@rawdesk/contracts/base/validate';
import base from '@rawdesk/contracts/schema/base.json' with { type: 'json' };
import collaboration from '@rawdesk/contracts/schema/collaboration.json' with { type: 'json' };
import devices from '@rawdesk/contracts/schema/devices.json' with { type: 'json' };
import driver from '@rawdesk/contracts/schema/driver.json' with { type: 'json' };
import harness from '@rawdesk/contracts/schema/harness.json' with { type: 'json' };
import intervention from '@rawdesk/contracts/schema/intervention.json' with { type: 'json' };
import organization from '@rawdesk/contracts/schema/organization.json' with { type: 'json' };
import original from '@rawdesk/contracts/schema/original.json' with { type: 'json' };
import owner from '@rawdesk/contracts/schema/owner.json' with { type: 'json' };
import round from '@rawdesk/contracts/schema/round.json' with { type: 'json' };
import tree from '@rawdesk/contracts/schema/tree.json' with { type: 'json' };
import work from '@rawdesk/contracts/schema/work.json' with { type: 'json' };

test('defers compilation and matches eager Ajv for requests, branches and references', () => {
  const workspace = { ownerDeviceId: 'device', rootId: 'office', relativePath: '.' };
  const invalidWorkspace = { ...workspace, relativePath: '../outside' };
  const target = { deviceId: 'device', instanceId: 'fixture' };
  const create = { protocolMajor: 1, commandId: 'create', target, method: 'organization.create',
    params: { presetId: 'default', workspace } };
  const invalidCreate = { ...create, params: { ...create.params, workspace: invalidWorkspace } };
  const company = { ...target, companyId: 'company' };
  const member = { kind: 'role', id: 'ceo', displayName: 'CEO', executionScope: { scope: 'company', companyId: company.companyId } };
  const createMember = { ...create, target: company, params: member, expectedVersion: 0 };
  const branch = '#/allOf/1/oneOf/0';
  const workspaceRef = '#/definitions/WorkspaceRef';

  const lookup = vi.spyOn(Ajv.prototype, 'getSchema');
  try {
    expect(getValidator().schema).toEqual(base);
    expect(getValidator(base.$id)).toBe(getValidator());
    expect(getValidator(branch).schema).toEqual(base.allOf[1]!.oneOf![0]);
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
    schemas: [base, collaboration, devices, driver, harness, intervention, organization, original, owner, round, tree, work],
    keywords: ['x-error', 'x-kind', 'x-owner', 'x-callers', 'x-result', 'x-legacy'],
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
  compare(branch, [create, createMember], [invalidCreate, { ...createMember, expectedVersion: 1 }]);
  compare(workspaceRef, [workspace], [invalidWorkspace, { rootId: 'office', relativePath: '.' }]);
  compare('organization.json#/definitions/CreateMemberParams', [member, { ...member, selection: { accountRef: 'agent' } }],
    [{ ...member, executionScope: {} }, { ...member, selection: {} }]);
  compare('#/definitions/Kind', ['owner'], ['unknown']);
  expect(() => getValidator('#/definitions/Missing')).toThrow('Expected a synchronous schema at base.json#/definitions/Missing');
});
