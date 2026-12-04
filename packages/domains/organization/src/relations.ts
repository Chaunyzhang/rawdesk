import { isDeepStrictEqual } from 'node:util';
import type { CompanyAddress, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type {
  OrganizationChanges, OrganizationObject, OrganizationRelation, OrganizationSubject, WorkspaceRoots,
} from '@rawdesk/contracts/organization';
import type { Worker } from '@rawdesk/contracts/work';
import { presetSettings } from './settings.js';

export type OrganizationRow = { version: number; value: Record<string, unknown> };
export type OrganizationReader = {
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
      relations: legacyRelations(tx, value.roleIds as string[]) };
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

