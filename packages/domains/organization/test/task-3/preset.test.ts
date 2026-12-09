import { expect, it } from 'vitest';
import type { CreateWorldRequest } from '@rawdesk/contracts/base';
import { applyOrganizationSteps } from '../../src/org.js';
import type { OrganizationReader, OrganizationRow } from '../../src/relations.js';
import { createEmptyWorld } from '../../src/world.js';
import { companyLikeApplySteps, companyLikeIds } from '../fixtures/company-like.js';

it('creates an empty RAW-only world and applies company-like roles and relations with stable IDs', () => {
  const target = { deviceId: 'installed-mac', instanceId: 'dev' };
  const workspace = { ownerDeviceId: target.deviceId, rootId: 'selected-root', relativePath: '.' };
  const command: CreateWorldRequest = {
    commandId: 'create',
    method: 'organization.create',
    protocolMajor: 1,
    target,
    params: { workspace },
  };
  const owner = { source: target, principal: 'owner' as const, subjectId: 'boss', sourceGeneration: 1 };
  const empty = createEmptyWorld(command, owner);
  expect(empty.result.world).toMatchObject(target);
  expect(empty.result.world.worldId).not.toBe(target.deviceId);
  expect(empty.result.roles.map(role => role.displayName)).toEqual(['RAW']);
  expect(empty.changes.rows.map(row => row.ref.domain)).toEqual(['organization.world', 'organization.role']);

  const rowMap = new Map<string, OrganizationRow>();
  for (const row of empty.changes.rows) {
    rowMap.set(`${row.ref.domain}\0${row.ref.id}`, { version: row.next.version, value: row.next.value });
  }
  const reader: OrganizationReader = {
    world: empty.result.world,
    readRow: ref => rowMap.get(`${ref.domain}\0${ref.id}`),
  };

  const applyRequestId = 'apply-company';
  const applied = applyOrganizationSteps(reader, { requestId: applyRequestId, steps: companyLikeApplySteps() });
  const ids = companyLikeIds(empty.result.world.worldId, applyRequestId);

  const nodeWrite = applied.rows.find(row => row.ref.domain === 'organization.node')!;
  expect(nodeWrite.ref.id).toBe(ids.nodeId);
  expect(nodeWrite.next.value).toMatchObject({
    orgId: ids.orgId,
    carriesBudget: true,
    carriesCredentials: true,
  });
  expect([applied.result.keys.executor, applied.result.keys.coordinator, applied.result.keys.lead]).toEqual([
    ids.executorId,
    ids.coordinatorId,
    ids.leadId,
  ]);
  expect(applied.rows.filter(row => row.ref.domain === 'organization.relation').map(row => row.next)).toEqual([
    {
      version: 1,
      value: {
        relationId: expect.any(String),
        orgId: ids.orgId,
        kind: 'link',
        from: { kind: 'role', id: ids.leadId },
        to: { kind: 'role', id: ids.coordinatorId },
        responsibility: expect.any(String),
      },
    },
    {
      version: 1,
      value: {
        relationId: expect.any(String),
        orgId: ids.orgId,
        kind: 'link',
        from: { kind: 'role', id: ids.coordinatorId },
        to: { kind: 'role', id: ids.executorId },
        responsibility: expect.any(String),
      },
    },
  ]);

  // Applying a second org copy with the same template keys yields distinct deterministic IDs.
  const second = applyOrganizationSteps(reader, {
    requestId: 'apply-company-2',
    steps: companyLikeApplySteps({ orgDisplayName: '二号组织' }),
  });
  const ids2 = companyLikeIds(empty.result.world.worldId, 'apply-company-2');
  expect(ids2.orgId).not.toBe(ids.orgId);
  expect(ids2.leadId).not.toBe(ids.leadId);
  expect([second.result.keys.executor, second.result.keys.coordinator, second.result.keys.lead]).toEqual([
    ids2.executorId,
    ids2.coordinatorId,
    ids2.leadId,
  ]);
});
