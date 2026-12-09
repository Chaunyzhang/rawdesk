import { describe, expect, it } from 'vitest';
import type { CreateWorldRequest, OrganizationSubject, WorldAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { organizationObject, type OrganizationReader, type OrganizationRow } from '../../../src/relations.js';
import { applyOrganizationSteps, hasActiveOrg, stableOrgEntityId, stableOrgObjectId } from '../../../src/org.js';
import {
  assertBuiltinRawIntact,
  BUILTIN_RAW_DISPLAY_NAME,
  BUILTIN_RAW_ROLE_ID,
  canCarryBudgetLimit,
  canCarryCredentialGrant,
  canNodeCarryExecutionScope,
  createEmptyWorld,
  isBuiltinRawSubject,
  readNodeScopeCapabilities,
  scopeCarriesBudget,
  scopeCarriesCredentials,
  scopeCarriesExecution,
  stampCreatedMember,
  worldAddressFor,
  type WorldRowWrite,
} from '../../../src/world.js';
import { companyLikeApplySteps, companyLikeIds, seedCompanyLikeWorld } from '../../fixtures/company-like.js';

const instance = { deviceId: 'mac-host', instanceId: 'dev-1' };
const caller = { source: instance, principal: 'owner' as const, subjectId: 'boss', sourceGeneration: 1 };
const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office-root', relativePath: '.' };

function readerFromWrites(world: WorldAddress, writes: readonly WorldRowWrite[]): OrganizationReader {
  const rows = new Map<string, OrganizationRow>();
  for (const write of writes) {
    rows.set(`${write.ref.domain}\0${write.ref.id}`, write.next);
  }
  return {
    world,
    readRow: ref => rows.get(`${ref.domain}\0${ref.id}`),
  };
}

describe('world creation, org application, node capabilities, and RAW invariants', () => {
  it('creates an empty world with RAW only and isolates repeated org applications deterministically', () => {
    const reqA: CreateWorldRequest = {
      protocolMajor: 1,
      commandId: 'cmd-a',
      method: 'organization.create',
      target: instance,
      params: { workspace: office },
    };
    const reqB: CreateWorldRequest = {
      protocolMajor: 1,
      commandId: 'cmd-b',
      method: 'organization.create',
      target: instance,
      params: { workspace: office },
    };
    const worldA = worldAddressFor(reqA, caller);
    const worldB = worldAddressFor(reqB, caller);
    expect(worldA.worldId).not.toBe(worldB.worldId);

    const empty = createEmptyWorld(reqA, caller);
    expect(empty.result.roles.map(role => role.address.roleId)).toEqual([BUILTIN_RAW_ROLE_ID]);
    expect(empty.changes.rows.some(row => row.ref.domain.startsWith('privacy.'))).toBe(false);
    expect(empty.changes.rows.some(row => row.ref.domain.startsWith('conversations.'))).toBe(false);
    expect(hasActiveOrg(readerFromWrites(empty.result.world, empty.changes.rows))).toBe(false);

    // Reject presetId if passed at runtime on world creation.
    expect(() =>
      createEmptyWorld({ ...reqA, params: { workspace: office, presetId: 'default' } } as unknown as CreateWorldRequest, caller),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.presetId' }));

    const seeded = seedCompanyLikeWorld({ source: instance, caller, workspace: office, applyRequestId: 'app-1' });
    const reader = readerFromWrites(seeded.world, seeded.rows);
    expect(hasActiveOrg(reader)).toBe(true);
    expect(seeded.rows.some(row => row.ref.domain === 'organization.org' && row.ref.id === seeded.ids.orgId)).toBe(true);
    expect(seeded.rows.some(row => row.ref.domain === 'organization.node' && row.ref.id === seeded.ids.nodeId)).toBe(true);
    expect(seeded.rows.some(row => row.ref.domain.startsWith('privacy.'))).toBe(false);
    expect(seeded.rows.some(row => row.ref.domain.startsWith('conversations.'))).toBe(false);

    // Same template keys in a second world generate distinct IDs.
    const seededB = seedCompanyLikeWorld({ source: instance, caller, workspace: office, commandId: 'cmd-b', applyRequestId: 'app-1' });
    expect(seededB.ids.orgId).not.toBe(seeded.ids.orgId);
    expect(seededB.ids.leadId).not.toBe(seeded.ids.leadId);
    expect(stableOrgEntityId(seeded.world.worldId, 'app-1', 'company')).toBe(seeded.ids.orgId);
    expect(stableOrgObjectId(seeded.world.worldId, seeded.ids.orgId, 'node', 'main')).toBe(seeded.ids.nodeId);
  });

  it('enforces budget, credential, and executionScope capabilities strictly from node flags', () => {
    const empty = createEmptyWorld(
      { protocolMajor: 1, commandId: 'cap-world', method: 'organization.create', target: instance, params: { workspace: office } },
      caller,
    );
    const reader0 = readerFromWrites(empty.result.world, empty.changes.rows);
    const multi = applyOrganizationSteps(reader0, {
      requestId: 'multi-nodes',
      steps: [
        { op: 'org', key: 'org', displayName: '多节点测试' },
        { op: 'node', key: 'budget-cred', org: { key: 'org' }, kind: 'unit', displayName: '双全能', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'budget-cred' } },
        { op: 'node', key: 'cred-only', org: { key: 'org' }, kind: 'unit', displayName: '仅凭证', carriesBudget: false, carriesCredentials: true, executionScope: { key: 'cred-only' } },
        { op: 'node', key: 'budget-only', org: { key: 'org' }, kind: 'unit', displayName: '仅预算', carriesBudget: true, carriesCredentials: false, executionScope: { key: 'budget-only' } },
        { op: 'node', key: 'dept', org: { key: 'org' }, kind: 'department', displayName: '纯部门', carriesBudget: false, carriesCredentials: false, executionScope: 'world' },
      ],
    });
    const allRows = [...empty.changes.rows, ...multi.rows];
    const reader = readerFromWrites(empty.result.world, allRows);
    const orgId = multi.result.keys.org!;
    const budgetCredId = stableOrgObjectId(empty.result.world.worldId, orgId, 'node', 'budget-cred');
    const credOnlyId = stableOrgObjectId(empty.result.world.worldId, orgId, 'node', 'cred-only');
    const budgetOnlyId = stableOrgObjectId(empty.result.world.worldId, orgId, 'node', 'budget-only');
    const deptId = stableOrgObjectId(empty.result.world.worldId, orgId, 'node', 'dept');

    expect(canNodeCarryExecutionScope(false, false)).toBe(false);
    expect(canNodeCarryExecutionScope(true, false)).toBe(true);
    expect(canNodeCarryExecutionScope(false, true)).toBe(true);

    expect(canCarryBudgetLimit(reader, { kind: 'world' })).toBe(true);
    expect(canCarryCredentialGrant(reader, { kind: 'world' })).toBe(false);

    expect(scopeCarriesBudget(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: budgetCredId })).toBe(true);
    expect(scopeCarriesCredentials(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: budgetCredId })).toBe(true);
    expect(scopeCarriesExecution(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: budgetCredId })).toBe(true);

    expect(scopeCarriesBudget(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: credOnlyId })).toBe(false);
    expect(scopeCarriesCredentials(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: credOnlyId })).toBe(true);

    expect(scopeCarriesBudget(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: budgetOnlyId })).toBe(true);
    expect(scopeCarriesCredentials(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: budgetOnlyId })).toBe(false);

    expect(scopeCarriesBudget(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: deptId })).toBe(false);
    expect(scopeCarriesCredentials(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: deptId })).toBe(false);
    expect(scopeCarriesExecution(reader, { scope: 'node', worldId: empty.result.world.worldId, scopeId: deptId })).toBe(false);
    expect(readNodeScopeCapabilities(reader, 'missing-node')).toBeUndefined();
  });

  it('stamps created members and rejects archived/non-carrier scope nodes, retired fields, and invalid RAW edits', () => {
    const seeded = seedCompanyLikeWorld({ source: instance, caller, workspace: office });
    const reader = readerFromWrites(seeded.world, seeded.rows);

    const created = stampCreatedMember(reader, {
      kind: 'role',
      id: 'advisor',
      orgId: seeded.ids.orgId,
      displayName: '顾问',
      executionScope: seeded.scope,
      defaultHelperRoleId: seeded.ids.executorId,
    });
    expect(created.organization.orgId).toBe(seeded.ids.orgId);
    expect(created.organization.settings?.defaultHelperRoleId).toBe(seeded.ids.executorId);

    // Built-in RAW invariants.
    const rawObj = organizationObject(reader, { kind: 'role', id: BUILTIN_RAW_ROLE_ID })!;
    expect(isBuiltinRawSubject(rawObj.subject as OrganizationSubject)).toBe(true);
    const validRawEdit = {
      ...rawObj,
      version: 2,
      values: { ...rawObj.values, responsibility: '更新后的管家职责' },
      settings: { prompt: '老板修改后的提醒文字' },
      settingsVersion: 2,
    };
    expect(() => assertBuiltinRawIntact(validRawEdit, seeded.world.worldId)).not.toThrow();
    expect(() => assertBuiltinRawIntact({ ...validRawEdit, archived: true }, seeded.world.worldId)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.subject' }),
    );
    expect(() =>
      assertBuiltinRawIntact({ ...validRawEdit, values: { ...validRawEdit.values, displayName: 'Renamed' } }, seeded.world.worldId),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.displayName' }));
    expect(() =>
      assertBuiltinRawIntact(
        {
          ...validRawEdit,
          values: { ...validRawEdit.values, executionScope: { scope: 'node', worldId: seeded.world.worldId, scopeId: seeded.ids.nodeId } },
        },
        seeded.world.worldId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.executionScope' }));
    expect(() =>
      assertBuiltinRawIntact(
        { ...validRawEdit, values: { ...validRawEdit.values, permissionTags: ['owner-private'] } },
        seeded.world.worldId,
      ),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.changes.permissionTags' }));

    // Blank displayName, reserved id, retired fields, and invalid self-scoped non-carrier node reject cleanly.
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'role',
        id: 'blank-name',
        displayName: '   ',
        executionScope: { scope: 'world', worldId: seeded.world.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.displayName' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'node',
        id: 'world',
        displayName: 'Reserved',
        executionScope: { scope: 'world', worldId: seeded.world.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.id' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'role',
        id: BUILTIN_RAW_ROLE_ID,
        displayName: BUILTIN_RAW_DISPLAY_NAME,
        executionScope: { scope: 'world', worldId: seeded.world.worldId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.id' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'node',
        id: 'self-dept',
        displayName: '纯部门节点',
        carriesBudget: false,
        carriesCredentials: false,
        executionScope: { scope: 'node', worldId: seeded.world.worldId, scopeId: 'self-dept' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scopeId' }));
    expect(() =>
      stampCreatedMember(reader, {
        kind: 'role',
        id: 'with-retired-preset',
        displayName: '旧参数',
        executionScope: { scope: 'world', worldId: seeded.world.worldId },
        presetId: 'default',
      } as never),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.presetId' }));

    // Non-carrier existing node rejects member placement.
    const withDept = applyOrganizationSteps(reader, {
      requestId: 'add-dept',
      steps: [
        { op: 'org', key: 'o2', displayName: '部门组织' },
        { op: 'node', key: 'dept', org: { key: 'o2' }, kind: 'department', displayName: '部门', carriesBudget: false, carriesCredentials: false, executionScope: 'world' },
      ],
    });
    const deptReader = readerFromWrites(seeded.world, [...seeded.rows, ...withDept.rows]);
    const deptId = stableOrgObjectId(seeded.world.worldId, withDept.result.keys.o2!, 'node', 'dept');
    expect(() =>
      stampCreatedMember(deptReader, {
        kind: 'role',
        id: 'bad-scope-role',
        displayName: '越权范围岗',
        executionScope: { scope: 'node', worldId: seeded.world.worldId, scopeId: deptId },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.executionScope.scopeId' }));
    expect(companyLikeIds(seeded.world.worldId, 'apply-company-like').orgId).toBe(seeded.ids.orgId);
    expect(companyLikeApplySteps().length).toBeGreaterThanOrEqual(5);
  });
});
