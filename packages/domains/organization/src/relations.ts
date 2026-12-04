import { isDeepStrictEqual } from 'node:util';
import type { CompanyAddress, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type {
  OrganizationChanges, OrganizationObject, OrganizationRelation, OrganizationSubject, WorkspaceRoots,
} from '@rawdesk/contracts/organization';
import type { Worker } from '@rawdesk/contracts/work';
import { presetSettings } from './settings.js';

export type OrganizationRow = { version: number; value: Record<string, unknown> };
export type OrganizationReader = {
  roleRelationNodes?(roleId: string): string[];
  relationRoles?(relationId: string): string[];
  company: CompanyAddress;
  readRow(ref: { domain: string; id: string }): OrganizationRow | undefined;
};

export function organizationRef(subject: OrganizationSubject) {
  return { domain: 'organization.' + (subject.kind === 'node' ? 'business' : subject.kind), id: subject.id };
}

export function legacyRoots(workspace: WorkspaceRef): WorkspaceRoots {
  return { preferredRoot: workspace, roots: [{ kind: 'folder', workspace }] };
}

export function sameWorkspace(a: WorkspaceRef, b: WorkspaceRef): boolean {
  return a.ownerDeviceId === b.ownerDeviceId && a.rootId === b.rootId && a.relativePath === b.relativePath;
}

export function organizationWorker(tx: OrganizationReader, roleId: string) {
  return tx.readRow({ domain: 'organization.worker', id: roleId })?.value as Worker | undefined;
}

export function supervision(from: string, to: string): OrganizationRelation {
  return { relationId: JSON.stringify(['supervises', from, to]), kind: 'supervises',
    from: { kind: 'role', id: from }, to: { kind: 'role', id: to } };
}

function legacyRelations(tx: OrganizationReader, roleIds: string[]): OrganizationRelation[] {
  const relations: OrganizationRelation[] = [];
  for (const from of roleIds) {
    for (const to of roleIds) {
      const relation = supervision(from, to);
      if (tx.readRow({ domain: 'organization.relation', id: relation.relationId })) relations.push(relation);
    }
  }
  return relations;
}

export function organizationObject(tx: OrganizationReader, subject: OrganizationSubject,
  { includeWorkerClosure = true } = {}): OrganizationObject | undefined {
  if (subject.kind === 'company' && subject.id !== tx.company.companyId) return undefined;
  const row = tx.readRow(organizationRef(subject));
  if (!row) return undefined;
  const { value, version } = row;
  const worker = subject.kind === 'role' ? organizationWorker(tx, subject.id) : undefined;
  const closed = includeWorkerClosure && worker?.archived === true;
  const saved = value.organization as Omit<OrganizationObject, 'version' | 'subject'> | undefined;
  if (saved) return { ...saved, subject, version, archived: saved.archived || closed };

  let values: OrganizationChanges;
  const companyId = tx.company.companyId;
  if (subject.kind === 'company') {
    const business = tx.readRow(organizationRef({ kind: 'node', id: String(value.businessId) }));
    const office = (value.office ?? business?.value.workspace) as WorkspaceRef | undefined;
    values = { executionScope: { scope: 'company', companyId }, ...(office && { office }),
      relations: legacyRelations(tx, (value.roleIds ?? []) as string[]) };
  } else if (subject.kind === 'node') {
    const workspace = value.workspace as WorkspaceRef;
    values = { executionScope: { scope: 'business', companyId, businessId: subject.id },
      roots: (value.roots as WorkspaceRoots | undefined) ?? legacyRoots(workspace) };
  } else {
    const businessId = value.businessId as string | undefined;
    const parent: RoleAddress | undefined = worker?.parent;
    const relation = parent && supervision(parent.roleId, subject.id);
    values = { executionScope: businessId === undefined ? { scope: 'company', companyId } :
      { scope: 'business', companyId, businessId }, displayName: value.displayName as string,
      ...(typeof value.responsibility === 'string' && { responsibility: value.responsibility }),
      ...(Array.isArray(value.permissionTags) && { permissionTags: value.permissionTags as string[] }),
      ...(relation && tx.readRow({ domain: 'organization.relation', id: relation.relationId }) && { relations: [relation] }) };
  }
  const settings = subject.kind === 'role' ? presetSettings(value) : undefined;
  return { subject, version, archived: value.archived === true || closed, values,
    ...(settings && { settings, settingsVersion: version }) };
}

export function roleRelations(relations: readonly OrganizationRelation[], roleId: string): OrganizationRelation[] {
  return relations.filter(({ from, to }) =>
    (from.kind === 'role' && from.id === roleId) || (to.kind === 'role' && to.id === roleId));
}

export function validateOrganizationValues(tx: OrganizationReader, subject: OrganizationSubject, values: OrganizationChanges) {
  const { executionScope, office, roots, defaultRoot, relations } = values;
  if (executionScope) {
    const { companyId, scope, businessId } = executionScope;
    if (companyId !== tx.company.companyId || (subject.kind === 'company' && scope !== 'company') ||
        (scope === 'company' ? businessId !== undefined : !businessId)) return 'executionScope';
    if (businessId !== undefined && !(subject.kind === 'node' && subject.id === businessId) &&
        !tx.readRow(organizationRef({ kind: 'node', id: businessId }))) return 'executionScope.businessId';
  }
  if (office && subject.kind !== 'company') return 'office';
  if (roots && subject.kind !== 'node') return 'roots';
  if (defaultRoot && subject.kind !== 'role') return 'defaultRoot';
  if (roots && !roots.roots.some(root => sameWorkspace(root.workspace, roots.preferredRoot))) return 'roots.preferredRoot';
  if (relations && new Set(relations.map(edge => edge.relationId)).size !== relations.length) return 'relations.relationId';
  for (const { from, to } of relations ?? []) {
    if ([from, to].some(endpoint => !isDeepStrictEqual(endpoint, subject) &&
        ((endpoint.kind === 'company' && endpoint.id !== tx.company.companyId) || !tx.readRow(organizationRef(endpoint))))) {
      return 'relations';
    }
  }
}

export function organizationValue(tx: OrganizationReader, state: OrganizationObject): Record<string, unknown> {
  const { subject, version: _version, ...organization } = state;
  const { displayName, executionScope, responsibility, permissionTags, office, roots } = state.values;
  const prior = tx.readRow(organizationRef(subject))?.value;
  if (subject.kind === 'company') {
    const { office: _office, ...company } = prior ?? {};
    return { ...company, organization, ...(office && { office }) };
  }
  if (subject.kind === 'node') {
    const { roots: _roots, workspace: _workspace, ...node } = prior ?? {};
    return { ...node, organization, company: tx.company, ...(roots && { roots, workspace: roots.preferredRoot }) };
  }
  const { businessId: _businessId, responsibility: _responsibility, permissionTags: _permissionTags, ...role } = prior ?? {};
  return { ...role, address: { ...tx.company, roleId: subject.id }, organization, archived: state.archived,
    displayName, ...(responsibility !== undefined && { responsibility }), ...(permissionTags && { permissionTags }),
    // Stage-1 distinguishes the preset scopes department and worker in their original rows.
    scope: executionScope?.scope === 'business' && (prior?.scope === 'department' || prior?.scope === 'worker')
      ? prior.scope : executionScope?.scope,
    ...(executionScope?.businessId !== undefined && { businessId: executionScope.businessId }) };
}


export type GroupSelection = { groupId?: string; relationId?: string };

export function groupFields({ groupId, relationId }: GroupSelection): GroupSelection {
  return { ...(groupId && { groupId }), ...(relationId && { relationId }) };
}

// Relations can belong to the company, business, group node or role. Only nodes
// in the selected execution scope can supply this round's group responsibility.
export function roleAssignmentRelations(tx: OrganizationReader, role: RoleAddress,
  scope: NonNullable<OrganizationChanges['executionScope']>, selection: GroupSelection, mode: 'assignment' | 'mail' = 'assignment'):
    GroupSelection & { relations: OrganizationRelation[]; unresolved?: boolean } {
  const { groupId, relationId } = selection;
  const roleSubject = { kind: 'role' as const, id: role.roleId };
  const company = { kind: 'company' as const, id: tx.company.companyId };
  const business = scope.businessId && { kind: 'node' as const, id: scope.businessId };
  const subjects = [company, roleSubject, ...(business ? [business] : [])];
  const includeGroups = !!(groupId || relationId) || mode === 'assignment';
  const nodes = groupId ? [groupId] : includeGroups ? tx.roleRelationNodes?.(role.roleId) ?? [] : [];
  for (const id of nodes) {
    if (id !== scope.businessId) subjects.push({ kind: 'node', id });
  }
  const edges = new Map<string, OrganizationRelation>();
  const groups = new Set<string>();
  for (const subject of subjects) {
    const state = organizationObject(tx, subject);
    if (subject.kind === 'node' && (!state || state.archived || !isDeepStrictEqual(state.values.executionScope, scope))) continue;
    for (const edge of roleRelations(state?.values.relations ?? [], role.roleId)) {
      if (relationId && relationId !== edge.relationId) continue;
      const node = [edge.from, edge.to].find(end => end.kind === 'node') ??
        (subject.kind === 'node' && subject.id !== scope.businessId ? subject : undefined);
      if (groupId && node?.id !== groupId) continue;
      if (node && node.id !== scope.businessId) {
        if (!includeGroups) continue;
        const group = organizationObject(tx, node);
        if (!group || group.archived || !isDeepStrictEqual(group.values.executionScope, scope)) continue;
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
    if (!roles.some(roleId => roleAssignmentRelations(tx, { ...tx.company, roleId }, scope, selection, 'mail').relations.length))
      throw Object.assign(new Error('Unknown relation'), { code: 'INVALID_ARGUMENT', location: 'params.relationId', retry: 'correctInput' });
  }
}
