import { expect, it } from 'vitest';
import type { CreateCompanyRequest, CreateMemberRequest } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { checkOrganizationCreate } from '@rawdesk/command-runtime/organization-ports';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';

const instance = { deviceId: 'host', instanceId: 'dev' };
const company = { ...instance, companyId: 'studio' };
const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const session: SessionToken = { role: { ...company, roleId: 'editor' }, execution: instance, businessId: 'project',
  tokenDigest: 'a'.repeat(64), sessionId: 'chat', tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 },
  occupancyGeneration: 1, revoked: false };
const create: CreateCompanyRequest = { protocolMajor: 1, method: 'organization.create', commandId: 'company', target: instance,
  params: { presetId: 'default', workspace: { ownerDeviceId: 'host', rootId: 'office', relativePath: '.' } } };
const add: CreateMemberRequest = { protocolMajor: 1, method: 'organization.create', commandId: 'role', target: company,
  expectedVersion: 0, params: { kind: 'role', id: 'author', displayName: '作者', executionScope: { scope: 'company', companyId: company.companyId } } };

it('checks the authenticated company independently of the create method and target claimed on the wire', () => {
  const caller = sessionCaller(session);
  expect(checkOrganizationCreate(create, owner)).toBeUndefined();
  expect(checkOrganizationCreate(add, owner)).toBeUndefined();
  expect(checkOrganizationCreate(add, caller)).toBeUndefined();
  expect(checkOrganizationCreate(create, caller)?.code).toBe('ACCESS_DENIED');
  const foreignCaller = sessionCaller({ ...session, role: { ...session.role, companyId: 'other' } });
  expect(checkOrganizationCreate(add, foreignCaller)?.code).toBe('ACCESS_DENIED');
  expect(checkOrganizationCreate(add, { ...owner, principal: 'role' })?.code).toBe('ACCESS_DENIED');
  expect(checkOrganizationCreate(create, { ...owner, source: { ...instance, instanceId: 'other' } })?.code).toBe('ACCESS_DENIED');
  const wrongScope: CreateMemberRequest = { ...add, params: { ...add.params,
    executionScope: { scope: 'company', companyId: 'other' } } };
  expect(checkOrganizationCreate(wrongScope, owner)?.code).toBe('INVALID_ARGUMENT');
});
