import type { FailedReceipt } from '@rawdesk/contracts/base';
import type { ExecutionScope, OrganizationObject, OrganizationRelation, OrganizationSubject, Org } from '@rawdesk/contracts/organization';
import type { ConstraintCheckOutcome } from '@rawdesk/extensions/host';
import type {
  ConstraintOp,
  ConstraintQuery,
  OrgExecutionScope,
  OrgNodeSnapshot,
  OrgRelationSnapshot,
  OrgRoleSnapshot,
  OrgSnapshot,
} from '@rawdesk/extensions/plugin-api';
import { readOrg } from '@rawdesk/organization/org';
import { organizationObject, type OrganizationReader } from '@rawdesk/organization/relations';
import type { AuthenticatedCaller, TransactionReader } from './ports.js';

export type { ConstraintCheckOutcome, ConstraintOp, ConstraintQuery, OrgSnapshot };

export interface ConstraintPort {
  check(tx: TransactionReader, query: ConstraintQuery): ConstraintCheckOutcome;
}

function toOrgExecutionScope(scope: ExecutionScope): OrgExecutionScope {
  return scope.scope === 'node'
    ? { scope: 'node', worldId: scope.worldId, scopeId: scope.scopeId! }
    : { scope: 'world', worldId: scope.worldId };
}

export function orgSnapshotFromState(
  org: Org,
  objects: readonly OrganizationObject[],
  extraRelations: readonly OrganizationRelation[] = [],
): OrgSnapshot {
  const nodes: OrgNodeSnapshot[] = [];
  const roles: OrgRoleSnapshot[] = [];
  const relById = new Map<string, OrgRelationSnapshot>();

  const recordRelations = (rels: readonly OrganizationRelation[] | undefined, fallbackOrgId?: string) => {
    for (const rel of rels ?? []) {
      const effectiveOrgId = rel.orgId ?? fallbackOrgId;
      if (effectiveOrgId !== undefined && effectiveOrgId !== org.id) continue;
      if (rel.from.kind === 'org' || rel.to.kind === 'org') continue;
      if (relById.has(rel.relationId)) continue;
      relById.set(rel.relationId, {
        relationId: rel.relationId,
        kind: rel.kind,
        from: rel.from as OrgRelationSnapshot['from'],
        to: rel.to as OrgRelationSnapshot['to'],
        ...(rel.responsibility !== undefined && { responsibility: rel.responsibility }),
        ...(effectiveOrgId !== undefined && { orgId: effectiveOrgId }),
      });
    }
  };

  for (const rel of extraRelations) {
    recordRelations([rel]);
  }

  for (const obj of objects) {
    if (obj.subject.kind === 'org' && obj.subject.id === org.id) {
      recordRelations(obj.values.relations, org.id);
      continue;
    }
    if (obj.orgId !== org.id) continue;
    recordRelations(obj.values.relations, obj.orgId);

    if (obj.subject.kind === 'node') {
      nodes.push({
        id: obj.subject.id,
        displayName: obj.values.displayName ?? obj.subject.id,
        ...(obj.orgId !== undefined && { orgId: obj.orgId }),
        ...(obj.parentId !== undefined && { parentId: obj.parentId }),
        kind: obj.kind ?? 'node',
        carriesBudget: obj.carriesBudget === true,
        carriesCredentials: obj.carriesCredentials === true,
        ...(obj.values.responsibility !== undefined && { responsibility: obj.values.responsibility }),
        ...(obj.settings?.rules !== undefined && { rules: obj.settings.rules }),
        ...(obj.values.executionScope !== undefined && { executionScope: toOrgExecutionScope(obj.values.executionScope) }),
        archived: obj.archived,
      });
    } else if (obj.subject.kind === 'role') {
      roles.push({
        id: obj.subject.id,
        displayName: obj.values.displayName ?? obj.subject.id,
        ...(obj.orgId !== undefined && { orgId: obj.orgId }),
        ...(obj.kind !== undefined && { kind: obj.kind }),
        ...(obj.nodeId !== undefined && { nodeId: obj.nodeId }),
        ...(obj.values.executionScope !== undefined && { executionScope: toOrgExecutionScope(obj.values.executionScope) }),
        ...(obj.values.responsibility !== undefined && { responsibility: obj.values.responsibility }),
        ...(obj.values.permissionTags !== undefined && { permissionTags: obj.values.permissionTags }),
        ...(obj.settings?.defaultHelperRoleId !== undefined && { defaultHelperRoleId: obj.settings.defaultHelperRoleId }),
        ...(obj.settings?.terminal !== undefined && { terminal: obj.settings.terminal }),
        archived: obj.archived,
      });
    }
  }

  return {
    org: {
      id: org.id,
      displayName: org.displayName,
      ...(org.plugin !== undefined && { plugin: org.plugin }),
      archived: org.archived,
    },
    nodes,
    roles,
    relations: [...relById.values()],
  };
}

export function createWorldConstraintPort(
  readOrgSnapshot: (tx: TransactionReader, orgId: string) => OrgSnapshot | undefined,
  checkPlugin: (orgPluginId: string, query: ConstraintQuery, snapshot: OrgSnapshot) => ConstraintCheckOutcome,
): ConstraintPort {
  return {
    check(tx, query) {
      const org = readOrg(tx, query.orgId);
      if (!org?.plugin?.id) return { allow: true };
      const snapshot = readOrgSnapshot(tx, query.orgId);
      if (!snapshot) return { allow: false, code: 'CONSTRAINT_UNAVAILABLE', pluginId: org.plugin.id };
      return checkPlugin(org.plugin.id, query, snapshot);
    },
  };
}

export function subjectOrgId(tx: OrganizationReader, subject: OrganizationSubject): string | undefined {
  if (subject.kind === 'org') return subject.id;
  if (subject.kind === 'world') return undefined;
  return organizationObject(tx, subject)?.orgId;
}

export function enforceConstraints(
  port: ConstraintPort | undefined,
  tx: TransactionReader,
  caller: AuthenticatedCaller,
  commandId: string,
  input: {
    op: ConstraintOp;
    orgIds: readonly (string | undefined)[];
    targetIds: readonly (string | undefined)[];
  },
): FailedReceipt | undefined {
  if (!port) return undefined;
  // Owner-initiated commands bypass organization constraints (absolute owner control).
  if (caller.principal === 'owner') return undefined;

  const orgIds = [...new Set(input.orgIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (orgIds.length === 0) return undefined;

  const targetIds = [...new Set(input.targetIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  for (const orgId of orgIds) {
    let outcome: ConstraintCheckOutcome;
    try {
      outcome = port.check(tx, {
        op: input.op,
        callerRoleId: caller.subjectId,
        targetIds,
        orgId,
      });
    } catch {
      const orgPlugin = readOrg(tx, orgId)?.plugin?.id ?? orgId;
      outcome = { allow: false, code: 'CONSTRAINT_UNAVAILABLE', pluginId: orgPlugin };
    }
    if (outcome.allow) continue;
    if (outcome.code === 'CONSTRAINT_REJECTED') {
      return {
        commandId,
        status: 'failed',
        error: {
          code: 'CONSTRAINT_REJECTED',
          location: outcome.pluginId,
          correlationId: commandId,
          retry: 'correctInput',
        },
        hint: `【待产品定】组织插件 ${outcome.pluginId} 拒绝了当前操作：${outcome.reason}`,
      };
    }
    return {
      commandId,
      status: 'failed',
      error: {
        code: 'CONSTRAINT_UNAVAILABLE',
        location: outcome.pluginId,
        correlationId: commandId,
        retry: 'sameCommand',
      },
      hint: `【待产品定】组织插件 ${outcome.pluginId} 约束检查出错或不可用，当前操作未执行。`,
    };
  }
  return undefined;
}
