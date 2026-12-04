import type {
  CommandEnvelope, CommandError, CompanyAddress, ExecutionScope, RequestEnvelope, RoleAddress, WorkspaceRef,
} from '@rawdesk/contracts/base';
import type {
  InstalledSkillVersion, OrganizationRelation, OrganizationRevision, OrganizationSubject, RoleSettings,
  SkillRef, WorkspaceRoots,
} from '@rawdesk/contracts/organization';
import type { OperationTypes } from '@rawdesk/contracts/organization/operations';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { AuthenticatedCaller, TransactionReader } from './ports.js';

type VersionedMethod = 'organization.update' | 'organization.archive' | 'organization.reviseSettings';
type OrganizationMethod = 'organization.create' | keyof OperationTypes;
export type OrganizationRequest<M extends OrganizationMethod = OrganizationMethod> =
  M extends 'organization.create' ? CommandEnvelope<M> :
    M extends keyof OperationTypes ? RequestEnvelope<M, OperationTypes[M]['target'], OperationTypes[M]['params']>
      & (M extends VersionedMethod ? { expectedVersion: number } : unknown) : never;

// The receiver supplies the authenticated connection or session, never a caller from params.
export function checkOrganizationCreate(
  command: OrganizationRequest<'organization.create'>, caller: AuthenticatedCaller & { session?: SessionToken<'wire'> },
): CommandError | undefined {
  const { target, params, commandId } = command;
  if ('executionScope' in params && params.executionScope.companyId !== target.companyId) {
    return { code: 'INVALID_ARGUMENT', location: 'params.executionScope.companyId', correlationId: commandId, retry: 'correctInput' };
  }
  const role = caller.session?.role;
  const allowed = caller.principal === 'owner'
    ? caller.source.deviceId === target.deviceId && caller.source.instanceId === target.instanceId
    : role !== undefined && target.companyId !== undefined && role.companyId === target.companyId
      && role.deviceId === target.deviceId && role.instanceId === target.instanceId && role.roleId === caller.subjectId;
  if (!allowed) return { code: 'ACCESS_DENIED', location: 'organization.create.caller', correlationId: commandId, retry: 'none' };
}

export type AtVersion<T> = { version: number; value: T };

export interface OrganizationReadPort {
  relations(tx: TransactionReader, subject: OrganizationSubject, version?: number): AtVersion<OrganizationRelation[]> | undefined;
  office(tx: TransactionReader, version?: number): AtVersion<WorkspaceRef> | undefined;
  roots(tx: TransactionReader, scope: ExecutionScope, version?: number): AtVersion<WorkspaceRoots> | undefined;
  settings(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope, relationId?: string, version?: number): AtVersion<RoleSettings> | undefined;
}

export interface SkillVersionReadPort {
  read(tx: TransactionReader, skill: SkillRef): InstalledSkillVersion | undefined;
}

export function revisionRef(subject: OrganizationSubject, version: number) {
  return { domain: 'organization.revision', id: JSON.stringify([subject.kind, subject.id, version]) };
}

export function skillVersionRef(skill: SkillRef) {
  return { domain: 'extensions.skillVersion', id: JSON.stringify([skill.packageId, skill.version]) };
}

export interface OrganizationRows {
  // Preserve these Stage-1 projections when the organization transaction changes the preferred root or roster.
  'organization.company': {
    company: CompanyAddress; presetId: string; presetVersion: number; businessId: string; roleIds: string[]; office?: WorkspaceRef;
  };
  'organization.business': { company: CompanyAddress; workspace: WorkspaceRef; roots?: WorkspaceRoots };
  'organization.revision': OrganizationRevision;
  'extensions.skillVersion': InstalledSkillVersion;
}

// In a pre-006 business the registered workspace is its only root. The organization
// writer keeps workspace available to earlier readers after introducing more roots.
export function businessWorkspaceRoots(business: OrganizationRows['organization.business']): WorkspaceRoots {
  return business.roots ?? { preferredRoot: business.workspace, roots: [{ kind: 'folder', workspace: business.workspace }] };
}
