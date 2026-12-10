import { expect, expectTypeOf, it } from 'vitest';
import {
  canonicalJson, macOSLayout, operations, readExecutionScope,
  type CommandEnvelope, type CreateWorldRequest, type CreateMemberRequest, type WorkspaceRef,
} from '@rawdesk/contracts/base';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as original } from '@rawdesk/contracts/original/validate';
import { getValidator as round } from '@rawdesk/contracts/round/validate';
import type { LedgerBalance, RoundPermit } from '@rawdesk/contracts/round';
import type { OperationTypes as BudgetOperations } from '@rawdesk/contracts/round/operations';
import { operations as organization } from '@rawdesk/contracts/organization/operations';
import { getValidator as validateOrganization } from '@rawdesk/contracts/organization/validate';

const instance = { deviceId: 'mac', instanceId: 'dev' };
const world = { ...instance, worldId: '甲 / 乙' };
const role = { ...world, roleId: 'editor' };
const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
const ownership = { scope: 'world', worldId: world.worldId } as const;

it('uses the explicit union scope shape directly across wire types and operations', () => {
  expectTypeOf<RoundPermit['binding']['scopeId']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<BudgetOperations['budget.read']['result']['node']>().toEqualTypeOf<LedgerBalance | undefined>();
  expectTypeOf<CommandEnvelope<'conversation.send'>['params']['workspace']>().toEqualTypeOf<WorkspaceRef | undefined>();
  const mail: CommandEnvelope<'conversation.send'> = { protocolMajor: 1, commandId: 'mail',
    method: 'conversation.send', target: world,
    params: { ...ownership, body: '原话', messageId: 'm', conversationId: 'c', recipients: [role] } };
  expect(base()(mail)).toBe(true);
});

it('exposes one create tool, with distinct target/argument pairs and receipts', () => {
  const create: CreateWorldRequest = { method: 'organization.create', protocolMajor: 1, commandId: 'create-world',
    target: instance, params: { workspace } };
  const add: CreateMemberRequest = { method: 'organization.create', protocolMajor: 1, commandId: 'create-role',
    target: world, expectedVersion: 0, params: { kind: 'role', id: 'editor', displayName: '编辑', executionScope: ownership } };
  const node: CreateMemberRequest = { ...add, params: { ...add.params, kind: 'node', carriesBudget: true, carriesCredentials: true } };
  const requests: CommandEnvelope<'organization.create'>[] = [create, add, node];
  for (const request of requests) expect(base()(request)).toBe(true);
  for (const request of [
    { ...create, target: world },
    { ...create, params: { presetId: 'default', workspace } },
    { ...add, target: instance },
    { ...add, expectedVersion: 3 },
  ]) {
    expect(base()(request)).toBe(false);
  }
  const tool = operations['organization.create'];
  expect(Object.values({ ...operations, ...organization }).filter(entry => entry.mcp === tool.mcp)).toHaveLength(1);
  expect(tool.cli).toEqual(['organization', 'create']);
  expect(base(tool.result)({ world, roles: [], workspace, version: 1 })).toBe(true);
  expect(base(tool.result)({ kind: 'role', id: role.roleId, version: 1 })).toBe(true);
  expect(base(tool.result)({ version: 1 })).toBe(false);
});

it('binds a restore to the observed version and keeps the selected Skill version in its settings', () => {
  const subject = { kind: 'role', id: role.roleId };
  const cmd = { method: 'organization.reviseSettings', protocolMajor: 1, commandId: 'restore', target: world };
  const params = { subject, restoreVersion: 1 };
  const validate = validateOrganization();
  for (const method of ['organization.update', 'organization.reviseSettings']) {
    expect(validate({ ...cmd, method, params, expectedVersion: 2 })).toBe(true);
    expect(validate({ ...cmd, method, params })).toBe(false);
  }
  const skills = [{ packageId: 'proofreading', version: '1.2' }];
  expect(validate({ ...cmd, expectedVersion: 2, params: { subject, settings: { skills } } })).toBe(true);
  expect(validate({ ...cmd, expectedVersion: 2, params: { ...params, settings: { skills } } })).toBe(false);
  expect(Object.keys(organization).sort()).toEqual([
    'extensions.installSkill', 'extensions.shareSkill', 'extensions.updateSkill', 'organization.apply', 'organization.archive',
    'organization.readAvatar', 'organization.reviseSettings', 'organization.update', 'plugins.install', 'plugins.list',
    'plugins.restore', 'plugins.uninstall', 'revisions.list', 'revisions.read', 'tools.call', 'tools.list',
  ]);
});

it('reads explicit world and node scopes and rejects missing, mixed or legacy shapes', () => {
  const record = { recordId: 'm', holder: instance, sourceId: 'mail', kind: 'message', role,
    author: { ...world, kind: 'role', subjectId: role.roleId }, commandId: 'send', occurredAtMs: 7, body: '原话\n' };
  const node = { scope: 'node', worldId: world.worldId, scopeId: 'node-project' } as const;
  for (const fields of [ownership, node]) {
    const value = Object.freeze({ ...record, ...fields });
    expect(original('#/definitions/OriginalRecord')(value)).toBe(true);
    expect(readExecutionScope(world.worldId, fields)).toEqual(fields);
    expect(round('#/definitions/ReadBudgetParams')(fields)).toBe(true);
  }
  expect(round('#/definitions/ReadBudgetParams')({})).toBe(true);
  for (const invalid of [{ scope: 'world' }, { ...ownership, scopeId: 'node-project' },
    { scope: 'node', worldId: world.worldId }, { ...node, scopeId: '' }, { businessId: 'old-project' },
    { scope: 'business', worldId: world.worldId, businessId: 'old-project' }]) {
    expect(original('#/definitions/OriginalRecord')({ ...record, ...invalid })).toBe(false);
    expect(round('#/definitions/ReadBudgetParams')(invalid)).toBe(false);
  }
  expect(original('#/definitions/OriginalRecord')(record)).toBe(false);
  expect(() => readExecutionScope('another world', ownership)).toThrow();
});

it('preserves the signed challenge bytes and the selected database path', () => {
  const challenge = { target: world, operation: '测试', params: { '2': [null, '\n'], '10': '值', unused: undefined } };
  expect(canonicalJson(challenge)).toBe('{"operation":"测试","params":{"10":"值","2":[null,"\\n"]},"target":{"deviceId":"mac","instanceId":"dev","worldId":"甲 / 乙"}}');
  const path = 'worlds/world-%E7%94%B2%20%2F%20%E4%B9%99/world.sqlite';
  expect(macOSLayout.worldDatabase(world.worldId)).toBe(path);
  expect(macOSLayout.worldDatabase('/instance root', world.worldId)).toBe('/instance root/' + path);
});
