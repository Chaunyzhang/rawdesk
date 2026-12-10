import { describe, expect, it } from 'vitest';
import type { CreateWorldRequest, InstanceAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import { applyOrganizationSteps, stableOrgObjectId } from '../../../src/org.js';
import { organizationObject, type OrganizationReader, type OrganizationRow } from '../../../src/relations.js';
import { BUILTIN_RAW_ROLE_ID, createEmptyWorld } from '../../../src/world.js';

const validateObj = getValidator('#/definitions/OrganizationObject');

const instance: InstanceAddress = { deviceId: 'dev-h04', instanceId: 'inst-h04' };
const caller = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };

function memoryReader(worldId: string, rows: Map<string, OrganizationRow>): OrganizationReader {
  return {
    world: { ...instance, worldId },
    readRow(ref) {
      return rows.get(`${ref.domain}\0${ref.id}`);
    },
  };
}

function applyChanges(rows: Map<string, OrganizationRow>, writes: readonly { ref: { domain: string; id: string }; next: OrganizationRow }[]) {
  for (const write of writes) {
    rows.set(`${write.ref.domain}\0${write.ref.id}`, write.next);
  }
}

function initEmptyWorld() {
  const req: CreateWorldRequest = {
    protocolMajor: 1,
    commandId: 'cmd-w-h04',
    method: 'organization.create',
    target: instance,
    params: { workspace: office },
  };
  const created = createEmptyWorld(req, caller);
  const rows = new Map<string, OrganizationRow>();
  applyChanges(rows, created.changes.rows);
  const worldId = created.result.world.worldId;
  return { worldId, rows, tx: memoryReader(worldId, rows) };
}

describe('Task-H04 org apply: node.parent, role.kind/node/terminal, op=helper, requestId-derived IDs', () => {
  it('stores node parentId, role kind/nodeId/terminal, updates defaultHelperRoleId via op=helper, and validates contract schemas', () => {
    const { rows, tx } = initEmptyWorld();

    const createOrg = applyOrganizationSteps(tx, {
      requestId: 'req-org-1',
      steps: [{ op: 'org', key: 'org', displayName: '组织甲' }],
    });
    applyChanges(rows, createOrg.rows);
    const orgId = createOrg.result.keys.org!;

    // Add root node + child node + role A (pending) + role B (helper) in one batch, then update existing role A's helper in next batch.
    const addRoot = applyOrganizationSteps(tx, {
      requestId: 'req-node-root',
      steps: [{
        op: 'node',
        key: 'node',
        org: { id: orgId },
        displayName: '顶层单元',
        kind: 'unit',
        carriesBudget: true,
        carriesCredentials: true,
      }],
    });
    applyChanges(rows, addRoot.rows);
    const rootNodeId = addRoot.result.keys.node!;

    const addChildAndRoles = applyOrganizationSteps(tx, {
      requestId: 'req-child-and-roles',
      steps: [
        {
          op: 'node',
          key: 'node',
          org: { id: orgId },
          parent: { id: rootNodeId },
          displayName: '子单元',
          kind: 'sub-unit',
          carriesBudget: false,
          carriesCredentials: false,
          executionScope: { id: rootNodeId },
        },
        {
          op: 'role',
          key: 'role',
          org: { id: orgId },
          kind: 'coordinator',
          node: { key: 'node' },
          displayName: '协调员',
          executionScope: { id: rootNodeId },
          responsibility: '协调事项',
          prompt: '协调子单元事项',
          terminal: false,
        },
      ],
    });
    applyChanges(rows, addChildAndRoles.rows);
    const childNodeId = addChildAndRoles.result.keys.node!;
    const coordRoleId = addChildAndRoles.result.keys.role!;

    const childNodeObj = organizationObject(tx, { kind: 'node', id: childNodeId })!;
    expect(childNodeObj.parentId).toBe(rootNodeId);
    expect(validateObj(childNodeObj)).toBe(true);

    const coordObjV1 = organizationObject(tx, { kind: 'role', id: coordRoleId })!;
    expect(coordObjV1.kind).toBe('coordinator');
    expect(coordObjV1.nodeId).toBe(childNodeId);
    expect(coordObjV1.settings?.terminal).toBe(false);
    expect(coordObjV1.settings?.defaultHelperRoleId).toBeUndefined();
    expect(validateObj(coordObjV1)).toBe(true);

    // Add helper role AND backfill coordinator via { op: 'helper', role, helper } in one transaction.
    const addHelperAndLink = applyOrganizationSteps(tx, {
      requestId: 'req-add-helper',
      steps: [
        {
          op: 'role',
          key: 'role',
          org: { id: orgId },
          kind: 'specialist',
          node: { id: childNodeId },
          displayName: '专员',
          executionScope: { id: rootNodeId },
          responsibility: '执行任务',
          prompt: '执行末端任务',
          terminal: true,
        },
        {
          op: 'helper',
          role: { id: coordRoleId },
          helper: { key: 'role' },
        },
      ],
    });
    applyChanges(rows, addHelperAndLink.rows);
    const helperRoleId = addHelperAndLink.result.keys.role!;

    const coordObjV2 = organizationObject(tx, { kind: 'role', id: coordRoleId })!;
    expect(coordObjV2.version).toBe(2);
    expect(coordObjV2.settingsVersion).toBe(2);
    expect(coordObjV2.settings?.defaultHelperRoleId).toBe(helperRoleId);
    expect(validateObj(coordObjV2)).toBe(true);

    const helperObj = organizationObject(tx, { kind: 'role', id: helperRoleId })!;
    expect(helperObj.settings?.terminal).toBe(true);
    expect(helperObj.kind).toBe('specialist');
    expect(helperObj.nodeId).toBe(childNodeId);
    expect(validateObj(helperObj)).toBe(true);
  });

  it('derives distinct IDs from requestId for fixed keys in the same existing org and handles replays with zero new writes', () => {
    const { worldId, rows, tx } = initEmptyWorld();

    const cOrg = applyOrganizationSteps(tx, {
      requestId: 'req-o',
      steps: [{ op: 'org', key: 'org', displayName: '固定键组织' }],
    });
    applyChanges(rows, cOrg.rows);
    const orgId = cOrg.result.keys.org!;

    const firstRole = applyOrganizationSteps(tx, {
      requestId: 'req-role-1',
      steps: [{
        op: 'role',
        key: 'role',
        org: { id: orgId },
        kind: 'specialist',
        displayName: '专员一',
        executionScope: 'world',
        responsibility: '执行',
        prompt: '做一',
        terminal: true,
      }],
    });
    applyChanges(rows, firstRole.rows);

    const secondRole = applyOrganizationSteps(tx, {
      requestId: 'req-role-2',
      steps: [{
        op: 'role',
        key: 'role',
        org: { id: orgId },
        kind: 'specialist',
        displayName: '专员二',
        executionScope: 'world',
        responsibility: '执行',
        prompt: '做二',
        terminal: true,
      }],
    });
    applyChanges(rows, secondRole.rows);

    expect(firstRole.result.keys.role).not.toBe(secondRole.result.keys.role);
    expect(firstRole.result.keys.role).toBe(stableOrgObjectId(worldId, orgId, 'role', 'role', 'req-role-1'));
    expect(secondRole.result.keys.role).toBe(stableOrgObjectId(worldId, orgId, 'role', 'role', 'req-role-2'));

    // Replaying req-role-2 with identical steps returns cached result and ZERO rows.
    const replay = applyOrganizationSteps(tx, {
      requestId: 'req-role-2',
      steps: [{
        op: 'role',
        key: 'role',
        org: { id: orgId },
        kind: 'specialist',
        displayName: '专员二',
        executionScope: 'world',
        responsibility: '执行',
        prompt: '做二',
        terminal: true,
      }],
    });
    expect(replay).toEqual({
      replay: true,
      result: secondRole.result,
      rows: [],
      touchedSubjects: [],
    });
  });

  it('rejects cross-org node.parent/role.node/helper, node parent cycles, and RAW as helper with zero writes', () => {
    const { rows, tx } = initEmptyWorld();

    const setup = applyOrganizationSteps(tx, {
      requestId: 'req-two-orgs',
      steps: [
        { op: 'org', key: 'orgA', displayName: '组织A' },
        { op: 'org', key: 'orgB', displayName: '组织B' },
        {
          op: 'node',
          key: 'nodeA',
          org: { key: 'orgA' },
          displayName: 'A层',
          kind: 'unit',
          carriesBudget: true,
          carriesCredentials: true,
        },
        {
          op: 'role',
          key: 'roleA',
          org: { key: 'orgA' },
          displayName: 'A岗',
          executionScope: { key: 'nodeA' },
          responsibility: 'A',
          prompt: 'A',
        },
        {
          op: 'role',
          key: 'roleB',
          org: { key: 'orgB' },
          displayName: 'B岗',
          executionScope: 'world',
          responsibility: 'B',
          prompt: 'B',
        },
      ],
    });
    applyChanges(rows, setup.rows);
    const orgA = setup.result.keys.orgA!;
    const orgB = setup.result.keys.orgB!;
    const nodeA = setup.result.keys.nodeA!;
    const roleA = setup.result.keys.roleA!;
    const roleB = setup.result.keys.roleB!;
    const rowCountBefore = rows.size;

    // Cross-org node.parent
    expect(() =>
      applyOrganizationSteps(tx, {
        requestId: 'bad-parent-cross',
        steps: [{
          op: 'node',
          key: 'n',
          org: { id: orgB },
          parent: { id: nodeA },
          displayName: '坏节点',
          kind: 'sub',
          carriesBudget: false,
          carriesCredentials: false,
        }],
      }),
    ).toThrow(/different organization/);

    // Batch parent cycle (n1 -> n2 -> n1)
    expect(() =>
      applyOrganizationSteps(tx, {
        requestId: 'bad-cycle',
        steps: [
          {
            op: 'node',
            key: 'n1',
            org: { id: orgA },
            parent: { key: 'n2' },
            displayName: 'N1',
            kind: 'unit',
            carriesBudget: false,
            carriesCredentials: false,
          },
          {
            op: 'node',
            key: 'n2',
            org: { id: orgA },
            parent: { key: 'n1' },
            displayName: 'N2',
            kind: 'unit',
            carriesBudget: false,
            carriesCredentials: false,
          },
        ],
      }),
    ).toThrow(/cycle/i);

    // Cross-org role.node
    expect(() =>
      applyOrganizationSteps(tx, {
        requestId: 'bad-role-node-cross',
        steps: [{
          op: 'role',
          key: 'r',
          org: { id: orgB },
          node: { id: nodeA },
          displayName: '错放',
          executionScope: 'world',
          responsibility: 'R',
          prompt: 'P',
        }],
      }),
    ).toThrow(/different organization/);

    // Cross-org op=helper
    expect(() =>
      applyOrganizationSteps(tx, {
        requestId: 'bad-helper-cross',
        steps: [{ op: 'helper', role: { id: roleA }, helper: { id: roleB } }],
      }),
    ).toThrow(/same organization/);

    // RAW cannot be helper
    expect(() =>
      applyOrganizationSteps(tx, {
        requestId: 'bad-helper-raw',
        steps: [{ op: 'helper', role: { id: roleA }, helper: { id: BUILTIN_RAW_ROLE_ID } }],
      }),
    ).toThrow(/RAW/);

    expect(rows.size).toBe(rowCountBefore);
  });
});
