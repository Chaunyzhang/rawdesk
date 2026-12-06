import { expect, expectTypeOf, it } from 'vitest';
import {
  canonicalJson, macOSLayout, operations, readExecutionScope,
  type CommandEnvelope, type CreateCompanyRequest, type CreateMemberRequest, type WorkspaceRef,
} from '@rawdesk/contracts/base';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as original } from '@rawdesk/contracts/original/validate';
import { getValidator as round } from '@rawdesk/contracts/round/validate';
import type { LedgerBalance, RoundPermit } from '@rawdesk/contracts/round';
import type { OperationTypes as BudgetOperations } from '@rawdesk/contracts/round/operations';
import { operations as organization } from '@rawdesk/contracts/organization/operations';
import { getValidator as validateOrganization } from '@rawdesk/contracts/organization/validate';

const instance = { deviceId: 'mac', instanceId: 'dev' };
const company = { ...instance, companyId: '甲 / 乙' };
const role = { ...company, roleId: 'editor' };
const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
const ownership = { scope: 'company', companyId: company.companyId } as const;

it('preserves business-only callers and carries the complete wire view through nested types and operations', () => {
  expectTypeOf<RoundPermit['binding']['businessId']>().toEqualTypeOf<string>();
  expectTypeOf<RoundPermit<'wire'>['binding']['businessId']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<BudgetOperations['budget.read']['result']['business']>().toEqualTypeOf<LedgerBalance>();
  expectTypeOf<BudgetOperations<'wire'>['budget.read']['result']['business']>().toEqualTypeOf<LedgerBalance | undefined>();
  expectTypeOf<CommandEnvelope<'conversation.send'>['params']['workspace']>().toEqualTypeOf<WorkspaceRef>();
  const mail: CommandEnvelope<'conversation.send', 'wire'> = { protocolMajor: 1, commandId: 'mail',
    method: 'conversation.send', target: company,
    params: { ...ownership, body: '原话', messageId: 'm', conversationId: 'c', recipients: [role] } };
  expect(base()(mail)).toBe(true);
});

it('exposes one create tool, with distinct target/argument pairs and receipts', () => {
  const create: CreateCompanyRequest = { method: 'organization.create', protocolMajor: 1, commandId: 'create-company',
    target: instance, params: { presetId: 'default', workspace } };
  const add: CreateMemberRequest = { method: 'organization.create', protocolMajor: 1, commandId: 'create-role',
    target: company, expectedVersion: 0, params: { kind: 'role', id: 'editor', displayName: '编辑', executionScope: ownership } };
  const node: CreateMemberRequest = { ...add, params: { ...add.params, kind: 'node' } };
  const requests: CommandEnvelope<'organization.create'>[] = [create, add, node];
  for (const request of requests) expect(base()(request)).toBe(true);
  for (const request of [{ ...create, target: company }, { ...add, target: instance }, { ...add, expectedVersion: 3 }]) {
    expect(base()(request)).toBe(false);
  }
  const tool = operations['organization.create'];
  expect(Object.values({ ...operations, ...organization }).filter(entry => entry.mcp === tool.mcp)).toHaveLength(1);
  expect(tool.cli).toEqual(['organization', 'create']);
  expect(base(tool.result)({ company, roles: [], workspace, version: 1 })).toBe(true);
  expect(base(tool.result)({ kind: 'role', id: role.roleId, version: 1 })).toBe(true);
  expect(base(tool.result)({ version: 1 })).toBe(false);
});

it('binds a restore to the observed version and keeps the selected Skill version in its settings', () => {
  const subject = { kind: 'role', id: role.roleId };
  const cmd = { method: 'organization.reviseSettings', protocolMajor: 1, commandId: 'restore', target: company };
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
    'extensions.installSkill', 'extensions.shareSkill', 'extensions.updateSkill', 'organization.archive',
    'organization.readAvatar', 'organization.reviseSettings', 'organization.update', 'revisions.list', 'revisions.read',
  ]);
});

it('reads company originals and legacy business originals without changing the stored evidence', () => {
  const record = { recordId: 'm', holder: instance, sourceId: 'mail', kind: 'message', role,
    author: { ...company, kind: 'role', subjectId: role.roleId }, commandId: 'send', occurredAtMs: 7, body: '原话\n' };
  const legacy = { businessId: 'old-project' };
  const business = { scope: 'business', companyId: company.companyId, ...legacy } as const;
  for (const fields of [ownership, business, legacy]) {
    const value = Object.freeze({ ...record, ...fields });
    expect(original('#/definitions/OriginalRecord')(value)).toBe(true);
    expect(readExecutionScope(company.companyId, fields)).toEqual(fields === legacy ? business : fields);
    expect(round('#/definitions/ReadBudgetParams')(fields)).toBe(true);
  }
  for (const invalid of [{}, { scope: 'company' }, { ...ownership, ...legacy },
    { scope: 'business', companyId: company.companyId }, { ...business, businessId: '' }]) {
    expect(original('#/definitions/OriginalRecord')({ ...record, ...invalid })).toBe(false);
    expect(round('#/definitions/ReadBudgetParams')(invalid)).toBe(false);
  }
  expect(() => readExecutionScope('another company', ownership)).toThrow();
});

it('preserves the signed challenge bytes and the selected database path', () => {
  const challenge = { target: company, operation: '测试', params: { '2': [null, '\n'], '10': '值', unused: undefined } };
  expect(canonicalJson(challenge)).toBe('{"operation":"测试","params":{"10":"值","2":[null,"\\n"]},"target":{"companyId":"甲 / 乙","deviceId":"mac","instanceId":"dev"}}');
  const path = 'companies/company-%E7%94%B2%20%2F%20%E4%B9%99/company.sqlite';
  expect(macOSLayout.companyDatabase(company.companyId)).toBe(path);
  expect(macOSLayout.companyDatabase('/instance root', company.companyId)).toBe('/instance root/' + path);
});
