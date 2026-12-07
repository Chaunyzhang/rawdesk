import { randomUUID } from 'node:crypto';
import type { RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { SpawnWorkerParams, Worker } from '@rawdesk/contracts/work';
import { organizationObject, organizationValue, organizationWorker, type OrganizationReader } from './relations.js';
import { BUILTIN_RAW_ROLE_ID, readInstalledPresets, stablePresetObjectId } from './world-preset.js';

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
  if (!seat || seat.value.archived === true) return false;
  const saved = seat.value.organization as { archived?: boolean } | undefined;
  return saved?.archived !== true && organizationWorker(tx, role.roleId)?.archived !== true;
}

export function roleBusiness(tx: OrganizationReader, role: RoleAddress, executionBusiness?: string) {
  const seat = roleRow(tx, role);
  if (!seat) throw invalid('target.roleId');
  const savedScope = (seat.value.organization as { values?: { executionScope?: { businessId?: string } } } | undefined)?.values?.executionScope;
  const businessId = executionBusiness ?? savedScope?.businessId ?? seat.value.businessId;
  if (typeof businessId !== 'string') throw invalid('organization.business');
  return businessId;
}

export function businessWorkspace(tx: OrganizationReader, businessId: string): WorkspaceRef {
  const preferred = organizationObject(tx, { kind: 'node', id: businessId })?.values.roots?.preferredRoot;
  if (preferred) return preferred;
  const business = tx.readRow({ domain: 'organization.business', id: businessId });
  if (!business?.value.workspace) throw invalid('organization.business');
  return business.value.workspace as WorkspaceRef;
}

function resolveTemplateRoleId(tx: OrganizationReader, presetRoleKey: string, businessId: string): string | undefined {
  if (!presetRoleKey || presetRoleKey === BUILTIN_RAW_ROLE_ID) return undefined;
  const direct = tx.readRow({ domain: 'organization.role', id: presetRoleKey });
  if (direct) return direct.value.builtin === true ? undefined : presetRoleKey;
  const installed = readInstalledPresets(tx);
  const businessPresetId = tx.readRow({ domain: 'organization.business', id: businessId })?.value.presetId;
  const ordered = typeof businessPresetId === 'string'
    ? [...installed].sort((a, b) => Number(b.presetId === businessPresetId) - Number(a.presetId === businessPresetId))
    : installed;
  for (const entry of ordered) {
    if (!entry.manifest.roles.some(role => role.key === presetRoleKey)) continue;
    const candidateId = stablePresetObjectId(tx.world.worldId, entry.presetId, 'role', presetRoleKey);
    const candidate = tx.readRow({ domain: 'organization.role', id: candidateId });
    if (candidate && candidate.value.builtin !== true) return candidateId;
  }
  return undefined;
}

export function spawnWorker(tx: OrganizationReader, parent: RoleAddress, params: SpawnWorkerParams, businessId: string) {
  if (!canAppointRole(tx, parent)) throw invalid('target.roleId');
  const templateId = resolveTemplateRoleId(tx, params.presetRoleKey, businessId);
  const template = templateId ? organizationObject(tx, { kind: 'role', id: templateId }) : undefined;
  if (!templateId || !template || !canAppointRole(tx, { ...tx.world, roleId: templateId })) {
    throw invalid('params.presetRoleKey');
  }
  const templateRow = roleRow(tx, { ...tx.world, roleId: templateId })!;
  const role: RoleAddress = { ...tx.world, roleId: randomUUID() };
  const result: Worker = { role, parent, businessId, presetRoleKey: params.presetRoleKey, archived: false, version: 1 };
  const { defaultRoot: _defaultRoot, relations: _relations, ...values } = template.values;
  const workerValue = organizationValue(tx, {
    subject: { kind: 'role', id: role.roleId },
    version: 1,
    archived: false,
    values: {
      ...values,
      displayName: params.displayName,
      executionScope: { scope: 'business', worldId: tx.world.worldId, businessId },
    },
    ...(template.settings && { settings: template.settings, settingsVersion: 1 }),
  });
  const provenance: Record<string, unknown> = templateRow.value.origin === 'preset'
    ? {
        origin: 'preset',
        presetId: templateRow.value.presetId,
        presetVersion: templateRow.value.presetVersion,
        key: templateRow.value.key,
      }
    : templateRow.value.origin === 'custom' && templateRow.value.source
      ? { origin: 'custom', source: templateRow.value.source }
      : {};
  const rows = [
    initial('organization.role', role.roleId, { ...workerValue, ...provenance }),
    initial('organization.worker', role.roleId, result),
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
