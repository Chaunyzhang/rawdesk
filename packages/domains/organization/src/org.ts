import { createHash } from 'node:crypto';
import { canonicalJson, type ExecutionScope } from '@rawdesk/contracts/base';
import type {
  ApplyHelperStep,
  ApplyLinkStep,
  ApplyNodeStep,
  ApplyOrgStep,
  ApplyRef,
  ApplyRoleStep,
  ApplyScopeRef,
  Org,
  OrganizationApplyParams,
  OrganizationApplyResult,
  OrganizationObject,
  OrganizationRelation,
  OrganizationSubject,
  PluginSource,
  RoleSettings,
  WorkspaceRoots,
} from '@rawdesk/contracts/organization';
import {
  ORG_INDEX_DOMAIN,
  organizationObject,
  organizationRef,
  organizationValue,
  orgIndexRef,
  type OrganizationReader,
  type OrganizationRow,
} from './relations.js';
import {
  BUILTIN_RAW_ROLE_ID,
  buildNodeStorageRow,
  buildRoleStorageRow,
  canNodeCarryExecutionScope,
  isRowArchived,
  optionalString,
  organizationError,
  parsePermissionTags,
  readNodeScopeCapabilities,
  requireNonEmptyString,
  type WorldRowWrite,
} from './world.js';

export { ORG_INDEX_DOMAIN, orgIndexRef } from './relations.js';
export const APPLY_RECEIPT_DOMAIN = 'organization.applyReceipt';

export function applyReceiptRef(requestId: string) {
  return { domain: APPLY_RECEIPT_DOMAIN, id: requestId };
}

export function stableOrgEntityId(worldId: string, requestId: string, localKey: string): string {
  return createHash('sha256').update(JSON.stringify(['organization.org', worldId, requestId, localKey])).digest('hex');
}

export function stableOrgObjectId(
  worldId: string,
  orgId: string,
  kind: 'node' | 'role' | 'relation',
  localKey: string,
  requestId?: string,
): string {
  const parts = requestId === undefined
    ? ['organization.' + kind, worldId, orgId, localKey]
    : ['organization.' + kind, worldId, orgId, requestId, localKey];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function toOrgRecord(version: number, value: Record<string, unknown>): Org {
  const organization = value.organization as { archived?: boolean; values?: { displayName?: string } } | undefined;
  const rawPlugin = value.plugin as Partial<PluginSource> | undefined;
  const plugin = rawPlugin && typeof rawPlugin.id === 'string' && typeof rawPlugin.version === 'string'
    ? { id: rawPlugin.id, version: rawPlugin.version }
    : undefined;
  const id = String(value.id ?? '');
  return {
    id,
    displayName: organization?.values?.displayName ?? id,
    ...(plugin !== undefined && { plugin }),
    revision: version,
    archived: organization?.archived === true,
  };
}

export function readOrg(tx: OrganizationReader, orgId: string): Org | undefined {
  const row = tx.readRow(organizationRef({ kind: 'org', id: orgId }));
  return row ? toOrgRecord(row.version, row.value) : undefined;
}

export function hasActiveOrg(tx: OrganizationReader): boolean {
  const row = tx.readRow(orgIndexRef(tx.world.worldId));
  const ids = row?.value.activeOrgIds;
  return Array.isArray(ids) && ids.length > 0;
}

export function orgIndexChange(
  tx: OrganizationReader,
  addOrgIds: readonly string[],
  removeOrgIds: readonly string[] = [],
): WorldRowWrite | undefined {
  if (addOrgIds.length === 0 && removeOrgIds.length === 0) return undefined;
  const ref = orgIndexRef(tx.world.worldId);
  const existing = tx.readRow(ref);
  const current = new Set<string>(
    Array.isArray(existing?.value.activeOrgIds) ? existing.value.activeOrgIds.map(String) : [],
  );
  for (const id of addOrgIds) current.add(id);
  for (const id of removeOrgIds) current.delete(id);
  return {
    ref,
    expectedVersion: existing?.version ?? 0,
    next: { version: (existing?.version ?? 0) + 1, value: { activeOrgIds: [...current].sort() } },
  };
}

function parseApplyRef(ref: ApplyRef, location: string): { key: string } | { id: string } {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    throw organizationError('INVALID_ARGUMENT', location, 'Expected Ref object');
  }
  const hasKey = 'key' in ref && ref.key !== undefined;
  const hasId = 'id' in ref && ref.id !== undefined;
  if (hasKey === hasId) {
    throw organizationError('INVALID_ARGUMENT', location, 'Ref must provide exactly one of key or id');
  }
  if (hasKey) return { key: requireNonEmptyString(ref.key, location + '.key') };
  return { id: requireNonEmptyString(ref.id, location + '.id') };
}

export type ApplyOrganizationOutcome = {
  replay: boolean;
  result: OrganizationApplyResult;
  rows: WorldRowWrite[];
  touchedSubjects: OrganizationSubject[];
};

export function applyOrganizationSteps(
  tx: OrganizationReader,
  params: OrganizationApplyParams,
  options: { plugin?: PluginSource } = {},
): ApplyOrganizationOutcome {
  const requestId = requireNonEmptyString(params.requestId, 'params.requestId');
  if (!Array.isArray(params.steps) || params.steps.length === 0) {
    throw organizationError('INVALID_ARGUMENT', 'params.steps', 'steps must be a non-empty array');
  }
  const plugin = options.plugin
    ? {
        id: requireNonEmptyString(options.plugin.id, 'plugin.id'),
        version: requireNonEmptyString(options.plugin.version, 'plugin.version'),
      }
    : undefined;

  const digest = canonicalJson({ steps: params.steps, ...(plugin && { plugin }) });
  const receiptRef = applyReceiptRef(requestId);
  const prior = tx.readRow(receiptRef);
  if (prior) {
    if (prior.value.digest === digest) {
      return {
        replay: true,
        result: prior.value.result as OrganizationApplyResult,
        rows: [],
        touchedSubjects: [],
      };
    }
    throw organizationError('WRITE_CONFLICT', 'params.requestId', 'requestId was already committed with different arguments');
  }

  const worldId = tx.world.worldId;
  const definedOrgs = new Map<string, { step: ApplyOrgStep; index: number; orgId: string }>();
  const definedNodes = new Map<string, {
    step: ApplyNodeStep;
    index: number;
    nodeId: string;
    orgId: string;
    isNewOrg: boolean;
    parentId?: string;
  }>();
  const definedRoles = new Map<string, {
    step: ApplyRoleStep;
    index: number;
    roleId: string;
    orgId: string;
    isNewOrg: boolean;
    nodeId?: string;
  }>();
  const allDefinedKeys = new Set<string>();
  const links: { step: ApplyLinkStep; index: number }[] = [];
  const helperSteps: { step: ApplyHelperStep; index: number }[] = [];

  for (let i = 0; i < params.steps.length; i++) {
    const step = params.steps[i]!;
    const loc = `params.steps[${i}]`;
    if (!step || typeof step !== 'object' || !('op' in step)) {
      throw organizationError('INVALID_ARGUMENT', loc, 'Expected step object');
    }
    if (step.op === 'org') {
      const orgStep = step as ApplyOrgStep;
      const key = requireNonEmptyString(orgStep.key, `${loc}.key`);
      const displayName = requireNonEmptyString(orgStep.displayName, `${loc}.displayName`);
      if (allDefinedKeys.has(key)) throw organizationError('INVALID_ARGUMENT', `${loc}.key`, `Duplicate local key ${key}`);
      allDefinedKeys.add(key);
      const orgId = stableOrgEntityId(worldId, requestId, key);
      if (tx.readRow(organizationRef({ kind: 'org', id: orgId }))) {
        throw organizationError('WRITE_CONFLICT', `${loc}.key`, `Organization ${orgId} already exists`);
      }
      definedOrgs.set(key, { step: { ...orgStep, key, displayName }, index: i, orgId });
    } else if (step.op === 'node') {
      const nodeStep = step as ApplyNodeStep;
      const key = requireNonEmptyString(nodeStep.key, `${loc}.key`);
      if (allDefinedKeys.has(key)) throw organizationError('INVALID_ARGUMENT', `${loc}.key`, `Duplicate local key ${key}`);
      allDefinedKeys.add(key);
      requireNonEmptyString(nodeStep.displayName, `${loc}.displayName`);
      requireNonEmptyString(nodeStep.kind, `${loc}.kind`);
      if (typeof nodeStep.carriesBudget !== 'boolean') {
        throw organizationError('INVALID_ARGUMENT', `${loc}.carriesBudget`, 'Expected boolean carriesBudget');
      }
      if (typeof nodeStep.carriesCredentials !== 'boolean') {
        throw organizationError('INVALID_ARGUMENT', `${loc}.carriesCredentials`, 'Expected boolean carriesCredentials');
      }
      if (nodeStep.rules !== undefined && typeof nodeStep.rules !== 'string') {
        throw organizationError('INVALID_ARGUMENT', `${loc}.rules`, 'Expected string rules');
      }
      optionalString(nodeStep.responsibility, `${loc}.responsibility`);
      definedNodes.set(key, { step: nodeStep, index: i, nodeId: '', orgId: '', isNewOrg: false });
    } else if (step.op === 'role') {
      const roleStep = step as ApplyRoleStep;
      const key = requireNonEmptyString(roleStep.key, `${loc}.key`);
      if (allDefinedKeys.has(key)) throw organizationError('INVALID_ARGUMENT', `${loc}.key`, `Duplicate local key ${key}`);
      allDefinedKeys.add(key);
      requireNonEmptyString(roleStep.displayName, `${loc}.displayName`);
      if (roleStep.kind !== undefined) requireNonEmptyString(roleStep.kind, `${loc}.kind`);
      if (roleStep.terminal !== undefined && typeof roleStep.terminal !== 'boolean') {
        throw organizationError('INVALID_ARGUMENT', `${loc}.terminal`, 'Expected boolean terminal');
      }
      if (typeof roleStep.responsibility !== 'string') {
        throw organizationError('INVALID_ARGUMENT', `${loc}.responsibility`, 'Expected string responsibility');
      }
      if (typeof roleStep.prompt !== 'string') {
        throw organizationError('INVALID_ARGUMENT', `${loc}.prompt`, 'Expected string prompt');
      }
      optionalString(roleStep.soul, `${loc}.soul`);
      if (roleStep.permissionTags !== undefined) parsePermissionTags(roleStep.permissionTags, `${loc}.permissionTags`);
      if (roleStep.executionScope === undefined) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.executionScope`, 'Expected executionScope');
      }
      definedRoles.set(key, { step: roleStep, index: i, roleId: '', orgId: '', isNewOrg: false });
    } else if (step.op === 'link') {
      const linkStep = step as ApplyLinkStep;
      requireNonEmptyString(linkStep.kind, `${loc}.kind`);
      if (linkStep.responsibility !== undefined && typeof linkStep.responsibility !== 'string') {
        throw organizationError('INVALID_ARGUMENT', `${loc}.responsibility`, 'Expected string responsibility');
      }
      links.push({ step: linkStep, index: i });
    } else if (step.op === 'helper') {
      const helperStep = step as ApplyHelperStep;
      helperSteps.push({ step: helperStep, index: i });
    } else {
      throw organizationError('INVALID_ARGUMENT', `${loc}.op`, `Unsupported apply step op: ${String((step as { op?: unknown }).op)}`);
    }
  }

  function resolveOrgRef(ref: ApplyRef, location: string): { orgId: string; isNew: boolean } {
    const parsed = parseApplyRef(ref, location);
    if ('key' in parsed) {
      const pending = definedOrgs.get(parsed.key);
      if (!pending) throw organizationError('INVALID_ARGUMENT', location + '.key', `Unknown local org key: ${parsed.key}`);
      return { orgId: pending.orgId, isNew: true };
    }
    const existing = tx.readRow(organizationRef({ kind: 'org', id: parsed.id }));
    if (!existing || isRowArchived(existing.value)) {
      throw organizationError('INVALID_ARGUMENT', location + '.id', `Unknown or archived organization: ${parsed.id}`);
    }
    return { orgId: parsed.id, isNew: false };
  }

  const keys: Record<string, string> = {};
  for (const [key, entry] of definedOrgs) {
    keys[key] = entry.orgId;
  }

  for (const [key, entry] of definedNodes) {
    const loc = `params.steps[${entry.index}]`;
    const { orgId, isNew } = resolveOrgRef(entry.step.org, `${loc}.org`);
    const nodeId = stableOrgObjectId(worldId, orgId, 'node', key, isNew ? undefined : requestId);
    if (nodeId === 'world' || tx.readRow(organizationRef({ kind: 'node', id: nodeId }))) {
      throw organizationError('WRITE_CONFLICT', `${loc}.key`, `Node ${nodeId} already exists`);
    }
    entry.orgId = orgId;
    entry.isNewOrg = isNew;
    entry.nodeId = nodeId;
    keys[key] = nodeId;
  }

  const pendingNodeById = new Map<string, (typeof definedNodes extends Map<string, infer V> ? V : never)>();
  for (const entry of definedNodes.values()) {
    pendingNodeById.set(entry.nodeId, entry);
  }

  for (const entry of definedNodes.values()) {
    if (entry.step.parent === undefined) continue;
    const loc = `params.steps[${entry.index}].parent`;
    const parsed = parseApplyRef(entry.step.parent, loc);
    if ('key' in parsed) {
      const pending = definedNodes.get(parsed.key);
      if (!pending) throw organizationError('INVALID_ARGUMENT', `${loc}.key`, `Unknown local parent node key: ${parsed.key}`);
      if (pending.orgId !== entry.orgId) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.key`, 'Parent node belongs to a different organization');
      }
      entry.parentId = pending.nodeId;
    } else {
      const existing = organizationObject(tx, { kind: 'node', id: parsed.id });
      if (!existing || existing.archived) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.id`, `Unknown or archived parent node: ${parsed.id}`);
      }
      if (existing.orgId !== entry.orgId) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.id`, 'Parent node belongs to a different organization');
      }
      entry.parentId = parsed.id;
    }
  }

  for (const entry of definedNodes.values()) {
    if (entry.parentId === undefined) continue;
    const visited = new Set<string>([entry.nodeId]);
    let cursor: string | undefined = entry.parentId;
    while (cursor !== undefined) {
      if (visited.has(cursor)) {
        throw organizationError('INVALID_ARGUMENT', `params.steps[${entry.index}].parent`, 'Node parent cycle detected');
      }
      visited.add(cursor);
      const pending = pendingNodeById.get(cursor);
      cursor = pending ? pending.parentId : organizationObject(tx, { kind: 'node', id: cursor })?.parentId;
    }
  }

  for (const [key, entry] of definedRoles) {
    const loc = `params.steps[${entry.index}]`;
    const { orgId, isNew } = resolveOrgRef(entry.step.org, `${loc}.org`);
    const roleId = stableOrgObjectId(worldId, orgId, 'role', key, isNew ? undefined : requestId);
    if (roleId === BUILTIN_RAW_ROLE_ID || tx.readRow(organizationRef({ kind: 'role', id: roleId }))) {
      throw organizationError('WRITE_CONFLICT', `${loc}.key`, `Role ${roleId} already exists`);
    }
    entry.orgId = orgId;
    entry.isNewOrg = isNew;
    entry.roleId = roleId;
    if (entry.step.node !== undefined) {
      const parsed = parseApplyRef(entry.step.node, `${loc}.node`);
      if ('key' in parsed) {
        const pending = definedNodes.get(parsed.key);
        if (!pending) throw organizationError('INVALID_ARGUMENT', `${loc}.node.key`, `Unknown local node key: ${parsed.key}`);
        if (pending.orgId !== orgId) {
          throw organizationError('INVALID_ARGUMENT', `${loc}.node.key`, 'Role node belongs to a different organization');
        }
        entry.nodeId = pending.nodeId;
      } else {
        const existing = organizationObject(tx, { kind: 'node', id: parsed.id });
        if (!existing || existing.archived) {
          throw organizationError('INVALID_ARGUMENT', `${loc}.node.id`, `Unknown or archived node: ${parsed.id}`);
        }
        if (existing.orgId !== orgId) {
          throw organizationError('INVALID_ARGUMENT', `${loc}.node.id`, 'Role node belongs to a different organization');
        }
        entry.nodeId = parsed.id;
      }
    }
    keys[key] = roleId;
  }

  function assertNodeCarriesScope(nodeId: string, location: string): void {
    const pending = [...definedNodes.values()].find(item => item.nodeId === nodeId);
    if (pending) {
      if (!canNodeCarryExecutionScope(pending.step.carriesBudget, pending.step.carriesCredentials)) {
        throw organizationError('INVALID_ARGUMENT', location, 'Target node cannot carry execution scope');
      }
      return;
    }
    const caps = readNodeScopeCapabilities(tx, nodeId);
    if (!caps || caps.archived) {
      throw organizationError('INVALID_ARGUMENT', location, `Unknown or archived execution scope node: ${nodeId}`);
    }
    if (!caps.canCarryExecutionScope) {
      throw organizationError('INVALID_ARGUMENT', location, 'Target node cannot carry execution scope');
    }
  }

  function resolveScopeRef(scopeRef: ApplyScopeRef, location: string): ExecutionScope {
    if (scopeRef === 'world') return { scope: 'world', worldId };
    const parsed = parseApplyRef(scopeRef, location);
    if ('key' in parsed) {
      const pending = definedNodes.get(parsed.key);
      if (!pending) {
        throw organizationError('INVALID_ARGUMENT', location + '.key', `Unknown local scope node key: ${parsed.key}`);
      }
      assertNodeCarriesScope(pending.nodeId, location + '.key');
      return { scope: 'node', worldId, scopeId: pending.nodeId };
    }
    assertNodeCarriesScope(parsed.id, location + '.id');
    return { scope: 'node', worldId, scopeId: parsed.id };
  }

  function resolveHelperRoleRef(ref: ApplyRef, location: string): string {
    const parsed = parseApplyRef(ref, location);
    if ('key' in parsed) {
      const pending = definedRoles.get(parsed.key);
      if (!pending) {
        throw organizationError('INVALID_ARGUMENT', location + '.key', `Unknown local helper role key: ${parsed.key}`);
      }
      return pending.roleId;
    }
    if (parsed.id === BUILTIN_RAW_ROLE_ID) {
      throw organizationError('INVALID_ARGUMENT', location + '.id', 'Built-in RAW cannot be defaultHelperRole');
    }
    const existing = organizationObject(tx, { kind: 'role', id: parsed.id });
    if (!existing || existing.archived) {
      throw organizationError('INVALID_ARGUMENT', location + '.id', `Unknown or archived helper role: ${parsed.id}`);
    }
    return parsed.id;
  }

  function resolveEndpoint(ref: ApplyRef, location: string): OrganizationSubject {
    const parsed = parseApplyRef(ref, location);
    if ('key' in parsed) {
      const pendingRole = definedRoles.get(parsed.key);
      if (pendingRole) return { kind: 'role', id: pendingRole.roleId };
      const pendingNode = definedNodes.get(parsed.key);
      if (pendingNode) return { kind: 'node', id: pendingNode.nodeId };
      const pendingOrg = definedOrgs.get(parsed.key);
      if (pendingOrg) return { kind: 'org', id: pendingOrg.orgId };
      throw organizationError('INVALID_ARGUMENT', location + '.key', `Unknown local endpoint key: ${parsed.key}`);
    }
    if (parsed.id === worldId) {
      const w = tx.readRow(organizationRef({ kind: 'world', id: worldId }));
      if (w) return { kind: 'world', id: worldId };
    }
    for (const kind of ['role', 'node', 'org'] as const) {
      const row = tx.readRow(organizationRef({ kind, id: parsed.id }));
      if (row && !isRowArchived(row.value)) return { kind, id: parsed.id };
    }
    throw organizationError('INVALID_ARGUMENT', location + '.id', `Unknown or archived endpoint id: ${parsed.id}`);
  }

  const worldOffice = organizationObject(tx, { kind: 'world', id: worldId })?.values.office;
  const nodeWrites: WorldRowWrite[] = [];
  const roleWrites: WorldRowWrite[] = [];
  const touchedSubjects: OrganizationSubject[] = [];

  for (const [, entry] of definedNodes) {
    const loc = `params.steps[${entry.index}]`;
    const carriesScope = canNodeCarryExecutionScope(entry.step.carriesBudget, entry.step.carriesCredentials);
    const executionScope: ExecutionScope = entry.step.executionScope !== undefined
      ? resolveScopeRef(entry.step.executionScope, `${loc}.executionScope`)
      : carriesScope
        ? { scope: 'node', worldId, scopeId: entry.nodeId }
        : { scope: 'world', worldId };
    const defaultRoots: WorkspaceRoots | undefined = carriesScope && worldOffice
      ? { preferredRoot: worldOffice, roots: [{ kind: 'folder', workspace: worldOffice }] }
      : undefined;

    const built = buildNodeStorageRow(tx.world, entry.nodeId, entry.step.displayName, executionScope, {
      orgId: entry.orgId,
      kind: entry.step.kind,
      carriesBudget: entry.step.carriesBudget,
      carriesCredentials: entry.step.carriesCredentials,
    }, {
      ...(entry.step.responsibility !== undefined && { responsibility: entry.step.responsibility }),
      ...(defaultRoots !== undefined && { roots: defaultRoots }),
      ...(entry.step.rules !== undefined && { rules: entry.step.rules }),
    });
    if (entry.parentId !== undefined) {
      (built.row.next.value.organization as Record<string, unknown>).parentId = entry.parentId;
    }
    nodeWrites.push(built.row);
    touchedSubjects.push(built.subject);
  }

  const pendingRoleRowById = new Map<string, WorldRowWrite>();
  for (const [, entry] of definedRoles) {
    const loc = `params.steps[${entry.index}]`;
    const executionScope = resolveScopeRef(entry.step.executionScope, `${loc}.executionScope`);
    const permissionTags = entry.step.permissionTags
      ? parsePermissionTags(entry.step.permissionTags, `${loc}.permissionTags`)
      : undefined;
    const defaultHelperRoleId = entry.step.defaultHelperRole
      ? resolveHelperRoleRef(entry.step.defaultHelperRole, `${loc}.defaultHelperRole`)
      : undefined;
    const roleSettings: RoleSettings = {
      prompt: entry.step.prompt,
      ...(entry.step.soul !== undefined && { soul: entry.step.soul }),
      ...(defaultHelperRoleId !== undefined && { defaultHelperRoleId }),
      ...(entry.step.terminal !== undefined && { terminal: entry.step.terminal }),
    };
    const built = buildRoleStorageRow(tx.world, entry.roleId, entry.step.displayName, executionScope, {
      orgId: entry.orgId,
      responsibility: entry.step.responsibility,
      ...(permissionTags !== undefined && { permissionTags }),
      settings: roleSettings,
    });
    const orgObj = built.row.next.value.organization as Record<string, unknown>;
    if (entry.step.kind !== undefined) orgObj.kind = entry.step.kind;
    if (entry.nodeId !== undefined) orgObj.nodeId = entry.nodeId;
    roleWrites.push(built.row);
    pendingRoleRowById.set(entry.roleId, built.row);
    touchedSubjects.push(built.subject);
  }

  const linksByOrg = new Map<string, OrganizationRelation[]>();
  const linkTupleCount = new Map<string, number>();
  const relationWrites: WorldRowWrite[] = [];

  for (const { step, index } of links) {
    const loc = `params.steps[${index}]`;
    const { orgId, isNew } = resolveOrgRef(step.org, `${loc}.org`);
    const from = resolveEndpoint(step.from, `${loc}.from`);
    const to = resolveEndpoint(step.to, `${loc}.to`);
    const tupleKey = JSON.stringify([orgId, step.kind, from, to]);
    const ordinal = linkTupleCount.get(tupleKey) ?? 0;
    linkTupleCount.set(tupleKey, ordinal + 1);
    const relationId = stableOrgObjectId(
      worldId,
      orgId,
      'relation',
      JSON.stringify([step.kind, from, to, ordinal]),
      isNew ? undefined : requestId,
    );
    if (tx.readRow({ domain: 'organization.relation', id: relationId })) {
      throw organizationError('WRITE_CONFLICT', loc, `Relation ${relationId} already exists`);
    }
    const relation: OrganizationRelation = {
      relationId,
      orgId,
      kind: step.kind,
      from,
      to,
      ...(step.responsibility !== undefined && { responsibility: step.responsibility }),
    };
    relationWrites.push({
      ref: { domain: 'organization.relation', id: relationId },
      expectedVersion: 0,
      next: { version: 1, value: relation },
    });
    const list = linksByOrg.get(orgId) ?? [];
    list.push(relation);
    linksByOrg.set(orgId, list);
  }

  const orgWrites: WorldRowWrite[] = [];
  const newOrgIds: string[] = [];
  let maxRevision = 0;

  const updatedExistingRoles = new Map<string, { row: OrganizationRow; obj: OrganizationObject; helperRoleId: string }>();
  for (const { step, index } of helperSteps) {
    const loc = `params.steps[${index}]`;
    const parsedHelper = parseApplyRef(step.helper, `${loc}.helper`);
    let helperRoleId: string;
    let helperOrgId: string | undefined;
    if ('key' in parsedHelper) {
      const pending = definedRoles.get(parsedHelper.key);
      if (!pending) throw organizationError('INVALID_ARGUMENT', `${loc}.helper.key`, `Unknown local helper role key: ${parsedHelper.key}`);
      helperRoleId = pending.roleId;
      helperOrgId = pending.orgId;
    } else {
      if (parsedHelper.id === BUILTIN_RAW_ROLE_ID) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.helper.id`, 'Built-in RAW cannot be defaultHelperRole');
      }
      const existing = organizationObject(tx, { kind: 'role', id: parsedHelper.id });
      if (!existing || existing.archived) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.helper.id`, `Unknown or archived helper role: ${parsedHelper.id}`);
      }
      helperRoleId = parsedHelper.id;
      helperOrgId = existing.orgId;
    }

    const parsedRole = parseApplyRef(step.role, `${loc}.role`);
    if ('key' in parsedRole) {
      const pending = definedRoles.get(parsedRole.key);
      if (!pending) throw organizationError('INVALID_ARGUMENT', `${loc}.role.key`, `Unknown local role key: ${parsedRole.key}`);
      if (helperOrgId !== undefined && pending.orgId !== helperOrgId) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.helper`, 'Helper role must belong to the same organization');
      }
      const orgObj = pendingRoleRowById.get(pending.roleId)!.next.value.organization as { settings: RoleSettings };
      orgObj.settings = { ...orgObj.settings, defaultHelperRoleId: helperRoleId };
    } else {
      const ref = organizationRef({ kind: 'role', id: parsedRole.id });
      const row = tx.readRow(ref);
      const prevObj = organizationObject(tx, { kind: 'role', id: parsedRole.id });
      if (!row || !prevObj || prevObj.archived) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.role.id`, `Unknown or archived role: ${parsedRole.id}`);
      }
      if (!prevObj.orgId || prevObj.orgId !== helperOrgId) {
        throw organizationError('INVALID_ARGUMENT', `${loc}.helper`, 'Helper role must belong to the same organization');
      }
      updatedExistingRoles.set(parsedRole.id, { row, obj: prevObj, helperRoleId });
    }
  }

  for (const [roleId, entry] of updatedExistingRoles) {
    const nextVersion = entry.row.version + 1;
    const nextState: OrganizationObject = {
      ...entry.obj,
      version: nextVersion,
      settingsVersion: nextVersion,
      settings: { ...entry.obj.settings, defaultHelperRoleId: entry.helperRoleId },
    };
    roleWrites.push({
      ref: organizationRef({ kind: 'role', id: roleId }),
      expectedVersion: entry.row.version,
      next: {
        version: nextVersion,
        value: organizationValue(tx, nextState),
      },
    });
    touchedSubjects.push({ kind: 'role', id: roleId });
    if (nextVersion > maxRevision) maxRevision = nextVersion;
  }

  for (const [, entry] of definedOrgs) {
    const orgLinks = linksByOrg.get(entry.orgId) ?? [];
    const orgValues = {
      displayName: entry.step.displayName,
      ...(orgLinks.length > 0 && { relations: orgLinks }),
    };
    const orgObj = {
      archived: false,
      values: orgValues,
    };
    orgWrites.push({
      ref: organizationRef({ kind: 'org', id: entry.orgId }),
      expectedVersion: 0,
      next: {
        version: 1,
        value: {
          id: entry.orgId,
          ...(plugin !== undefined && { plugin }),
          organization: orgObj,
        },
      },
    });
    newOrgIds.push(entry.orgId);
    touchedSubjects.unshift({ kind: 'org', id: entry.orgId });
    if (1 > maxRevision) maxRevision = 1;
  }

  // Handle links attached to pre-existing orgs not created in this batch.
  for (const [orgId, orgLinks] of linksByOrg) {
    if (newOrgIds.includes(orgId)) continue;
    const ref = organizationRef({ kind: 'org', id: orgId });
    const row = tx.readRow(ref)!;
    const prevObj = organizationObject(tx, { kind: 'org', id: orgId })!;
    const mergedRelations = [...(prevObj.values.relations ?? []), ...orgLinks];
    const nextVersion = row.version + 1;
    const nextOrgObj = {
      archived: prevObj.archived,
      values: { ...prevObj.values, relations: mergedRelations },
    };
    orgWrites.push({
      ref,
      expectedVersion: row.version,
      next: {
        version: nextVersion,
        value: { ...row.value, organization: nextOrgObj },
      },
    });
    touchedSubjects.push({ kind: 'org', id: orgId });
    if (nextVersion > maxRevision) maxRevision = nextVersion;
  }

  if (maxRevision === 0) {
    // Steps added only nodes/roles to existing org(s); report max revision among referenced orgs.
    const refOrgIds = new Set<string>([
      ...[...definedNodes.values()].map(n => n.orgId),
      ...[...definedRoles.values()].map(r => r.orgId),
    ]);
    for (const orgId of refOrgIds) {
      const rev = tx.readRow(organizationRef({ kind: 'org', id: orgId }))?.version ?? 1;
      if (rev > maxRevision) maxRevision = rev;
    }
    if (maxRevision === 0) maxRevision = 1;
  }

  const indexWrite = orgIndexChange(tx, newOrgIds);
  const result: OrganizationApplyResult = { keys, revision: maxRevision };
  const rows: WorldRowWrite[] = [
    ...orgWrites,
    ...nodeWrites,
    ...roleWrites,
    ...relationWrites,
    ...(indexWrite ? [indexWrite] : []),
    {
      ref: receiptRef,
      expectedVersion: 0,
      next: { version: 1, value: { digest, result } },
    },
  ];
  return { replay: false, result, rows, touchedSubjects };
}
