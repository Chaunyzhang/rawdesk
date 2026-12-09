import { randomUUID } from 'node:crypto';
import { readExecutionScope, type ExecutionScope, type MessageAuthor, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { OrganizationObject, OrganizationRevision } from '@rawdesk/contracts/organization';
import type { SpawnWorkerParams, Worker } from '@rawdesk/contracts/work';
import { organizationObject, organizationValue, organizationWorker, type OrganizationReader } from './relations.js';
import { BUILTIN_RAW_ROLE_ID, readInstalledPresets, stablePresetObjectId, toContractProvenance } from './world-preset.js';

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

// A temporary Worker that was closed (or archived, which closes it too) no longer takes mail or a group seat.
export function isClosedWorker(tx: OrganizationReader, role: RoleAddress) {
  return !!roleRow(tx, role) && !!organizationWorker(tx, role.roleId) && !canAppointRole(tx, role);
}

export function canAppointRole(tx: OrganizationReader, role: RoleAddress) {
  const seat = roleRow(tx, role);
  if (!seat || seat.value.archived === true) return false;
  const saved = seat.value.organization as { archived?: boolean } | undefined;
  return saved?.archived !== true && organizationWorker(tx, role.roleId)?.archived !== true;
}

export function roleScope(tx: OrganizationReader, role: RoleAddress, inheritedScope?: ExecutionScope): ExecutionScope {
  const seat = roleRow(tx, role);
  if (!seat) throw invalid('target.roleId');
  const savedScope = (seat.value.organization as { values?: { executionScope?: Partial<ExecutionScope> } } | undefined)?.values?.executionScope;
  const appointed = savedScope && (savedScope.scope === 'world' || savedScope.scope === 'node')
    ? readExecutionScope(tx.world.worldId, savedScope)
    : seat.value.scope === 'world' || seat.value.scope === 'node'
      ? readExecutionScope(tx.world.worldId, seat.value as Partial<ExecutionScope>)
      : undefined;
  if (inheritedScope) {
    if (inheritedScope.worldId !== tx.world.worldId) throw invalid('organization.scope');
    return readExecutionScope(tx.world.worldId, inheritedScope);
  }
  if (appointed) return appointed;
  throw invalid('organization.scope');
}

export function nodeWorkspace(tx: OrganizationReader, scopeId: string): WorkspaceRef {
  const preferred = organizationObject(tx, { kind: 'node', id: scopeId })?.values.roots?.preferredRoot;
  if (!preferred) throw invalid('organization.node');
  return preferred;
}

export function scopeWorkspace(tx: OrganizationReader, scope: ExecutionScope): WorkspaceRef {
  if (scope.scope === 'node') return nodeWorkspace(tx, scope.scopeId);
  const workspace = organizationObject(tx, { kind: 'world', id: scope.worldId })?.values.office;
  if (!workspace) throw invalid('organization.world');
  return workspace;
}

function resolveTemplateRoleId(tx: OrganizationReader, presetRoleKey: string, scope: ExecutionScope): string | undefined {
  if (!presetRoleKey || presetRoleKey === BUILTIN_RAW_ROLE_ID) return undefined;
  const direct = tx.readRow({ domain: 'organization.role', id: presetRoleKey });
  if (direct) return direct.value.builtin === true ? undefined : presetRoleKey;
  const installed = readInstalledPresets(tx);
  const nodePresetId = scope.scope === 'node'
    ? tx.readRow({ domain: 'organization.business', id: scope.scopeId })?.value.presetId
    : undefined;
  const ordered = typeof nodePresetId === 'string'
    ? [...installed].sort((a, b) => Number(b.presetId === nodePresetId) - Number(a.presetId === nodePresetId))
    : installed;
  for (const entry of ordered) {
    if (!entry.manifest.roles.some(role => role.key === presetRoleKey)) continue;
    const candidateId = stablePresetObjectId(tx.world.worldId, entry.presetId, 'role', presetRoleKey);
    const candidate = tx.readRow({ domain: 'organization.role', id: candidateId });
    if (candidate && candidate.value.builtin !== true) return candidateId;
  }
  return undefined;
}

export function spawnWorker(
  tx: OrganizationReader,
  initiatorRole: RoleAddress,
  params: SpawnWorkerParams,
  scope: ExecutionScope,
  origin?: { commandId?: string; author?: MessageAuthor },
) {
  if (!canAppointRole(tx, initiatorRole)) throw invalid('target.roleId');
  const normalizedScope = readExecutionScope(tx.world.worldId, scope);
  if (normalizedScope.worldId !== tx.world.worldId) throw invalid('organization.scope');
  const templateId = resolveTemplateRoleId(tx, params.presetRoleKey, normalizedScope);
  const template = templateId ? organizationObject(tx, { kind: 'role', id: templateId }) : undefined;
  if (!templateId || !template || !canAppointRole(tx, { ...tx.world, roleId: templateId })) {
    throw invalid('params.presetRoleKey');
  }
  const templateRow = roleRow(tx, { ...tx.world, roleId: templateId })!;
  const role: RoleAddress = { ...tx.world, roleId: randomUUID() };
  const commandId = origin?.commandId ?? role.roleId;
  const result: Worker = {
    role,
    initiatorRole,
    commandId,
    ...normalizedScope,
    presetRoleKey: params.presetRoleKey,
    archived: false,
    version: 1,
  };
  const { defaultRoot: _defaultRoot, relations: _relations, ...values } = template.values;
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
  const customSource = provenance.source as { presetId?: unknown; presetVersion?: unknown } | undefined;
  const contractProvenance = provenance.origin === 'preset' &&
    typeof provenance.presetId === 'string' &&
    typeof provenance.presetVersion === 'number' &&
    typeof provenance.key === 'string'
    ? toContractProvenance({
        kind: 'role',
        roleId: role.roleId,
        origin: 'preset',
        presetId: provenance.presetId,
        presetVersion: provenance.presetVersion,
        roleKey: provenance.key,
      })
    : provenance.origin === 'custom' &&
      customSource &&
      typeof customSource.presetId === 'string' &&
      typeof customSource.presetVersion === 'number'
      ? toContractProvenance({
          kind: 'role',
          roleId: role.roleId,
          origin: 'custom',
          presetId: customSource.presetId,
          presetVersion: customSource.presetVersion,
        })
      : undefined;
  const roleState: OrganizationObject = {
    subject: { kind: 'role', id: role.roleId },
    version: 1,
    archived: false,
    values: {
      ...values,
      displayName: params.displayName,
      executionScope: normalizedScope,
    },
    ...(template.settings && { settings: template.settings, settingsVersion: 1 }),
    ...(contractProvenance && { provenance: contractProvenance }),
  };
  const workerValue = organizationValue(tx, {
    subject: roleState.subject,
    version: 1,
    archived: false,
    values: roleState.values,
    ...(template.settings && { settings: template.settings, settingsVersion: 1 }),
  });
  const author: MessageAuthor = origin?.author ?? {
    ...initiatorRole,
    kind: 'role',
    subjectId: initiatorRole.roleId,
  };
  const revision: OrganizationRevision = {
    state: roleState,
    summary: {
      subject: roleState.subject,
      version: 1,
      author,
      itemId: JSON.stringify(['organization.spawnWorker', commandId]),
      changedFields: [],
    },
  };
  const rows = [
    initial('organization.role', role.roleId, { ...workerValue, ...provenance }),
    initial('organization.worker', role.roleId, result),
    initial('organization.revision', JSON.stringify(['role', role.roleId, 1]), revision),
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
