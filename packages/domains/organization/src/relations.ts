import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope } from '@rawdesk/contracts/base';
import type { WorldAddress, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type {
  OrganizationChanges, OrganizationObject, OrganizationRelation, OrganizationSubject, WorkspaceRoots,
} from '@rawdesk/contracts/organization';
import type { Worker } from '@rawdesk/contracts/work';

export type OrganizationRow = { version: number; value: Record<string, unknown> };
export type OrganizationReader = {
  roleRelationNodes?(roleId: string): string[];
  relationRoles?(relationId: string): string[];
  world: WorldAddress;
  readRow(ref: { domain: string; id: string }): OrganizationRow | undefined;
};

export const ORG_INDEX_DOMAIN = 'organization.orgIndex';

export function orgIndexRef(worldId: string) {
  return { domain: ORG_INDEX_DOMAIN, id: worldId };
}

export function organizationRef(subject: OrganizationSubject) {
  return { domain: 'organization.' + subject.kind, id: subject.id };
}

export function sameWorkspace(a: WorkspaceRef, b: WorkspaceRef): boolean {
  return a.ownerDeviceId === b.ownerDeviceId && a.rootId === b.rootId && a.relativePath === b.relativePath;
}

export function organizationWorker(tx: OrganizationReader, roleId: string) {
  return tx.readRow({ domain: 'organization.worker', id: roleId })?.value as Worker | undefined;
}

export function organizationObject(tx: OrganizationReader, subject: OrganizationSubject,
  { includeWorkerClosure = true } = {}): OrganizationObject | undefined {
  if (subject.kind === 'world' && subject.id !== tx.world.worldId) return undefined;
  const row = tx.readRow(organizationRef(subject));
  if (!row) return undefined;
  const { value, version } = row;
  const worker = subject.kind === 'role' ? organizationWorker(tx, subject.id) : undefined;
  const closed = includeWorkerClosure && worker?.archived === true;
  const saved = value.organization as Omit<OrganizationObject, 'version' | 'subject'> | undefined;
  if (saved) return { ...saved, subject, version, archived: saved.archived || closed };

  const worldId = tx.world.worldId;
  if (subject.kind === 'world') return;
  let values: OrganizationChanges;
  if (subject.kind === 'node') {
    values = { executionScope: { scope: 'node', worldId, scopeId: subject.id },
      ...(value.roots ? { roots: value.roots as WorkspaceRoots } : {}) };
  } else {
    const scopeId = typeof value.scopeId === 'string' ? value.scopeId : undefined;
    values = { executionScope: scopeId === undefined ? { scope: 'world', worldId } :
      { scope: 'node', worldId, scopeId },
      ...(typeof value.displayName === 'string' && { displayName: value.displayName }),
      ...(typeof value.responsibility === 'string' && { responsibility: value.responsibility }),
      ...(Array.isArray(value.permissionTags) && { permissionTags: value.permissionTags as string[] }) };
  }
  return { subject, version, archived: value.archived === true || closed, values };
}

export function roleRelations(relations: readonly OrganizationRelation[], roleId: string): OrganizationRelation[] {
  return relations.filter(({ from, to }) =>
    (from.kind === 'role' && from.id === roleId) || (to.kind === 'role' && to.id === roleId));
}

export function validateOrganizationValues(tx: OrganizationReader, subject: OrganizationSubject, values: OrganizationChanges) {
  const { executionScope, office, roots, defaultRoot, relations, responsibility, permissionTags } = values;
  if (subject.kind === 'org') {
    if (executionScope) return 'executionScope';
    if (office) return 'office';
    if (roots) return 'roots';
    if (defaultRoot) return 'defaultRoot';
    if (responsibility !== undefined) return 'responsibility';
    if (permissionTags !== undefined) return 'permissionTags';
  }
  if (executionScope) {
    const { worldId, scope } = executionScope;
    const scopeId = executionScope.scope === 'node' ? executionScope.scopeId : undefined;
    if (worldId !== tx.world.worldId || (subject.kind === 'world' && scope !== 'world') ||
        (scope === 'world' ? 'scopeId' in executionScope && executionScope.scopeId !== undefined : !scopeId)) return 'executionScope';
    if (scopeId !== undefined && !(subject.kind === 'node' && subject.id === scopeId)) {
      const target = organizationObject(tx, { kind: 'node', id: scopeId });
      if (!target || target.archived) return 'executionScope.scopeId';
    }
  }
  if (office && subject.kind !== 'world') return 'office';
  if (roots && subject.kind !== 'node') return 'roots';
  if (defaultRoot && subject.kind !== 'role') return 'defaultRoot';
  if (roots && !roots.roots.some(root => sameWorkspace(root.workspace, roots.preferredRoot))) return 'roots.preferredRoot';
  if (relations && new Set(relations.map(edge => edge.relationId)).size !== relations.length) return 'relations.relationId';
  for (const { from, to, orgId } of relations ?? []) {
    if (orgId !== undefined) {
      const org = organizationObject(tx, { kind: 'org', id: orgId });
      if (!org || org.archived) return 'relations.orgId';
    }
    if ([from, to].some(endpoint => !isDeepStrictEqual(endpoint, subject) &&
        ((endpoint.kind === 'world' && endpoint.id !== tx.world.worldId) || !tx.readRow(organizationRef(endpoint))))) {
      return 'relations';
    }
  }
}

export function organizationValue(tx: OrganizationReader, state: OrganizationObject): Record<string, unknown> {
  const { subject, version: _version, ...organization } = state;
  const { displayName, executionScope, responsibility, permissionTags, office, roots } = state.values;
  const prior = tx.readRow(organizationRef(subject))?.value;
  if (subject.kind === 'world') {
    const { office: _office, ...world } = prior ?? {};
    return { ...world, organization, ...(office && { office }) };
  }
  if (subject.kind === 'org') {
    const orgPrior = prior ?? {};
    return {
      ...orgPrior,
      id: subject.id,
      organization,
    };
  }
  if (subject.kind === 'node') {
    const { roots: _roots, workspace: _workspace, ...node } = prior ?? {};
    return {
      ...node,
      organization,
      world: tx.world,
      ...(roots && { roots, workspace: roots.preferredRoot }),
    };
  }
  const { scope: _scope, worldId: _worldId, scopeId: _scopeId, responsibility: _responsibility, permissionTags: _permissionTags, ...role } = prior ?? {};
  return { ...role, address: { ...tx.world, roleId: subject.id }, organization, archived: state.archived,
    displayName, ...(responsibility !== undefined && { responsibility }), ...(permissionTags && { permissionTags }),
    ...(executionScope && { scope: executionScope.scope, worldId: executionScope.worldId }),
    ...(executionScope?.scope === 'node' && { scopeId: executionScope.scopeId }) };
}


export type GroupSelection = { groupId?: string; relationId?: string };

export function groupFields({ groupId, relationId }: GroupSelection): GroupSelection {
  return { ...(groupId && { groupId }), ...(relationId && { relationId }) };
}

// Relations can belong to the world, business, group node or role. Only nodes
// in the selected execution scope can supply this round's group responsibility.
export function roleAssignmentRelations(tx: OrganizationReader, role: RoleAddress,
  scope: NonNullable<OrganizationChanges['executionScope']>, selection: GroupSelection, mode: 'assignment' | 'mail' = 'assignment'):
    GroupSelection & { relations: OrganizationRelation[]; unresolved?: boolean } {
  const { groupId, relationId } = selection;
  const roleSubject = { kind: 'role' as const, id: role.roleId };
  const world = { kind: 'world' as const, id: tx.world.worldId };
  const normalizedScope = readExecutionScope(tx.world.worldId, scope);
  const scopeNodeId = normalizedScope.scope === 'node' ? normalizedScope.scopeId : undefined;
  const scopeNode = scopeNodeId ? { kind: 'node' as const, id: scopeNodeId } : undefined;
  const roleOrgId = organizationObject(tx, roleSubject)?.orgId;
  const scopeOrgId = scopeNode ? organizationObject(tx, scopeNode)?.orgId : undefined;
  const activeOrgIds = roleOrgId === undefined
    ? ((tx.readRow(orgIndexRef(tx.world.worldId))?.value.activeOrgIds as string[] | undefined) ?? [])
    : [];
  const orgSubjects: OrganizationSubject[] = [...new Set([roleOrgId, scopeOrgId, ...activeOrgIds].filter((id): id is string => typeof id === 'string'))]
    .map(id => ({ kind: 'org' as const, id }));
  const subjects: OrganizationSubject[] = [world, ...orgSubjects, roleSubject, ...(scopeNode ? [scopeNode] : [])];
  const includeGroups = !!(groupId || relationId) || mode === 'assignment';
  const nodes = groupId ? [groupId] : includeGroups ? tx.roleRelationNodes?.(role.roleId) ?? [] : [];
  for (const id of nodes) {
    if (id !== scopeNodeId) subjects.push({ kind: 'node', id });
  }
  const edges = new Map<string, OrganizationRelation>();
  const groups = new Set<string>();
  for (const subject of subjects) {
    const state = organizationObject(tx, subject);
    if (subject.kind === 'org' && (!state || state.archived)) continue;
    if (subject.kind === 'node' && (!state || state.archived || !isDeepStrictEqual(state.values.executionScope, normalizedScope))) continue;
    for (const edge of roleRelations(state?.values.relations ?? [], role.roleId)) {
      if (relationId && relationId !== edge.relationId) continue;
      const node = [edge.from, edge.to].find(end => end.kind === 'node') ??
        (subject.kind === 'node' && subject.id !== scopeNodeId ? subject : undefined);
      if (groupId && node?.id !== groupId) continue;
      if (node && node.id !== scopeNodeId) {
        if (!includeGroups) continue;
        const group = organizationObject(tx, node);
        if (!group || group.archived || !isDeepStrictEqual(group.values.executionScope, normalizedScope)) continue;
        groups.add(node.id);
      }
      edges.set(edge.relationId, edge);
    }
  }
  if ((groupId || relationId) && !edges.size || groups.size > 1) {
    if (mode === 'mail') return { relations: [], unresolved: true };
    const location = relationId ? 'params.relationId' : 'params.groupId';
    throw Object.assign(new Error('Unknown or ambiguous role assignment: ' + location),
      { code: 'INVALID_ARGUMENT', location, retry: 'correctInput' });
  }
  const selected = groupId ?? groups.values().next().value;
  return { ...groupFields({ ...(selected && { groupId: selected }), ...(relationId && { relationId }) }),
    relations: [...edges.values()].sort((a, b) => a.relationId.localeCompare(b.relationId)) };
}

// A group post with no mentions or an open offer names no worker. Check the
// selector itself in that scope without applying it to each silent reader.
export function validateGroupSelection(tx: OrganizationReader, scope: NonNullable<OrganizationChanges['executionScope']>,
  selection: GroupSelection, targets: RoleAddress[]) {
  const { groupId, relationId } = selection;
  if (!groupId && !relationId) return;
  if (targets.length) {
    for (const target of targets) roleAssignmentRelations(tx, target, scope, selection);
    return;
  }
  if (groupId) {
    const group = organizationObject(tx, { kind: 'node', id: groupId });
    if (!group || group.archived || !isDeepStrictEqual(group.values.executionScope, scope))
      throw Object.assign(new Error('Unknown group'), { code: 'INVALID_ARGUMENT', location: 'params.groupId', retry: 'correctInput' });
  }
  if (relationId) {
    const roles = tx.relationRoles?.(relationId) ?? [];
    if (!roles.some(roleId => roleAssignmentRelations(tx, { ...tx.world, roleId }, scope, selection, 'mail').relations.length))
      throw Object.assign(new Error('Unknown relation'), { code: 'INVALID_ARGUMENT', location: 'params.relationId', retry: 'correctInput' });
  }
}
