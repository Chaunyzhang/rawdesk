import { randomUUID } from 'node:crypto';
import type { RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { SpawnWorkerParams, Worker } from '@rawdesk/contracts/work';
import { organizationObject, organizationValue, organizationWorker, supervision, type OrganizationReader } from './relations.js';

function invalid(location: string) {
  return Object.assign(new Error(location), { code: 'INVALID_ARGUMENT', location, retry: 'correctInput' });
}

function initial(domain: string, id: string, value: Record<string, unknown>) {
  return { ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } };
}

function roleRow(tx: OrganizationReader, role: RoleAddress) {
  const c = tx.world;
  if (c.deviceId === role.deviceId && c.instanceId === role.instanceId && c.worldId === role.worldId) {
    return tx.readRow({ domain: 'organization.role', id: role.roleId });
  }
}

export function hasRole(tx: OrganizationReader, role: RoleAddress) {
  return Boolean(roleRow(tx, role));
}

export function canReceiveOffer(tx: OrganizationReader, role: RoleAddress) {
  return canAppointRole(tx, role);
}

export function canAppointRole(tx: OrganizationReader, role: RoleAddress) {
  const seat = roleRow(tx, role);
  return !!seat && seat.value.archived !== true && organizationWorker(tx, role.roleId)?.archived !== true;
}

export function roleBusiness(tx: OrganizationReader, role: RoleAddress, executionBusiness?: string) {
  const seat = roleRow(tx, role);
  if (!seat) throw invalid('target.roleId');
  const businessId = executionBusiness ?? seat.value.businessId ??
    tx.readRow({ domain: 'organization.world', id: tx.world.worldId })?.value.businessId;
  if (typeof businessId !== 'string') throw invalid('organization.business');
  return businessId;
}

export function businessWorkspace(tx: OrganizationReader, businessId: string): WorkspaceRef {
  const business = tx.readRow({ domain: 'organization.business', id: businessId });
  if (!business?.value.workspace) throw invalid('organization.business');
  return business.value.workspace as WorkspaceRef;
}

export function spawnWorker(tx: OrganizationReader, parent: RoleAddress, params: SpawnWorkerParams, businessId: string) {
  if (!canAppointRole(tx, parent)) throw invalid('target.roleId');
  const world = tx.readRow({ domain: 'organization.world', id: tx.world.worldId });
  const template = organizationObject(tx, { kind: 'role', id: params.presetRoleKey });
  if (!template || !canAppointRole(tx, { ...tx.world, roleId: params.presetRoleKey }) ||
      !(world?.value.roleIds as string[] | undefined)?.includes(params.presetRoleKey)) {
    throw invalid('params.presetRoleKey');
  }
  const role: RoleAddress = { ...tx.world, roleId: randomUUID() };
  const result: Worker = { role, parent, businessId, presetRoleKey: params.presetRoleKey, archived: false, version: 1 };
  const templateRow = roleRow(tx, { ...tx.world, roleId: params.presetRoleKey })!;
  const { defaultRoot: _defaultRoot, relations: _relations, ...values } = template.values;
  const relation = supervision(parent.roleId, role.roleId);
  const templateScope = templateRow.value.scope;
  const scope = templateScope === 'department' || templateScope === 'worker' ? templateScope : 'business';
  const workerValue = organizationValue(tx, { subject: { kind: 'role', id: role.roleId }, version: 1, archived: false,
    values: { ...values, displayName: params.displayName,
      relations: [relation],
      executionScope: { scope: 'business', worldId: tx.world.worldId, businessId } },
    ...(template.settings && { settings: template.settings, settingsVersion: 1 }) });
  const rows = [
    initial('organization.role', role.roleId, { ...templateRow.value, ...workerValue, scope }),
    initial('organization.worker', role.roleId, result),
    initial('organization.relation', relation.relationId, {
      kind: 'supervises', from: parent, to: role, presetVersion: templateRow.value.presetVersion,
    }),
  ];
  return { result, changes: { rows } };
}

export function archiveWorker(tx: OrganizationReader, role: RoleAddress, expectedVersion: number) {
  const ref = { domain: 'organization.worker', id: role.roleId };
  const row = tx.readRow(ref);
  const worker = row?.value as Worker | undefined;
  if (!worker || worker.archived || row?.version !== expectedVersion) {
    throw Object.assign(new Error('organization.worker'), {
      code: 'WRITE_CONFLICT', location: 'organization.worker', retry: 'reconcileFirst',
    });
  }
  const result: Worker = { ...worker, archived: true, version: expectedVersion + 1 };
  return { result, changes: { rows: [{ ref, expectedVersion, next: { version: result.version, value: result } }] } };
}
