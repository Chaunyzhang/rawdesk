import { createHash } from 'node:crypto';
import { readExecutionScope } from '@rawdesk/contracts/base';
import type {
  ActivityEvent,
  CreateWorldRequest,
  CreatedOrganization,
  ExecutionScope,
  InstanceAddress,
  MessageAuthor,
  RoleAddress,
  WorldAddress,
  WorkspaceRef,
} from '@rawdesk/contracts/base';
import type {
  CreateMemberParams,
  NodeSettings,
  OrganizationChanges,
  OrganizationObject,
  OrganizationSubject,
  RoleSettings,
  WorkspaceRoots,
} from '@rawdesk/contracts/organization';
import { organizationObject, organizationRef, type OrganizationReader } from './relations.js';
import { invalidUpfrontTools } from './settings.js';

export const BUILTIN_RAW_ROLE_ID = 'raw';
export const BUILTIN_RAW_DISPLAY_NAME = 'RAW';
export const BUILTIN_RAW_OWNER_CONVERSATION_ID = 'owner/raw';

export const BUILTIN_RAW_DEFAULT_RESPONSIBILITY =
  '承接老板交办，作为贴身管家主动跟进世界内各事项进展，及时提醒待办、阻塞与需要老板拍板的事。';

export const BUILTIN_RAW_DEFAULT_PROMPT = [
  '你是贴身管家 RAW，关注全局目标和各项进展。按需查原文，未核实不编造。',
  '老板授权你定或做法明确时，连续办完再汇报。删除等不可逆操作、对外发送、花钱或付款前说明目的、做法、测试和风险并等批准。无合理默认或缺老板材料时一次问清。用 inbox_ask 列选项和推荐，勿用厂商提问框，答复会唤醒你。',
  '优先用 assignments_delegate 派 Worker，只给目标、约束、材料引用和验收要求。回执提示未连 Agent 时按约定或自行选择 occupancy_select_agent。能并行的先做，若只等交货就结束本轮，来信会唤醒。勿轮询或重派。核对实际交付再验收，闲置临时岗用 occupancy_close 收回。',
  '可在已登记目录建子目录，用 organization_update 设置工作目录。范围外请老板登记。',
  '正式回复只到老板（owner/raw）。岗位传话用 conversation_send，群聊用 kind=post。先说结论、进展和待决事项，说明选择和改法。用短段分点转述，技术细节、路径和编号按需提供。',
].join('\n');

export const BUILTIN_RAW_EMPTY_WORLD_PROMPT =
  '世界里还没有组织时，先告诉老板这个世界现在只有你；老板可以点「＋」选模板建组织，也可以直接告诉你想建什么，你用模板工具来建。';

// Engine-defined upfront MCP tool lists (discovery tools are added at the MCP session layer).
export const BUILTIN_COMMON_UPFRONT_TOOLS = ['conversation_read'] as const;
export const BUILTIN_RAW_UPFRONT_TOOLS = [
  ...BUILTIN_COMMON_UPFRONT_TOOLS, 'organization_read', 'assignments_delegate',
] as const;

// Existing worlds stored the original RAW preset verbatim. Leave edits and explicit empty lists alone.
const originalRawTools = [
  'conversation_send', 'conversation_read', 'inbox_ask', 'assignments_deliver', 'assignments_read', 'memory_graph', 'activity_query', 'organization_read', 'organization_create', 'organization_update', 'occupancy_select_agent', 'occupancy_replace', 'occupancy_reset', 'agents_list', 'budget_read', 'inbox_list', 'inbox_read', 'assignments_dispatch', 'assignments_delegate',
];
export function rawUpfrontTools(names: readonly string[]) {
  return names.length === originalRawTools.length && names.every((name, i) => name === originalRawTools[i])
    ? BUILTIN_RAW_UPFRONT_TOOLS : names;
}

export function resolveRoleUpfrontTools(settings?: Pick<RoleSettings, 'upfrontTools'>): string[] {
  if (settings?.upfrontTools !== undefined) return [...new Set(settings.upfrontTools)];
  return [...BUILTIN_COMMON_UPFRONT_TOOLS];
}

export type WorldRowWrite = {
  ref: { domain: string; id: string };
  expectedVersion: number;
  next: { version: number; value: Record<string, unknown> };
};

export type NodeScopeCapabilities = {
  nodeId: string;
  archived: boolean;
  orgId?: string;
  kind?: string;
  carriesBudget: boolean;
  carriesCredentials: boolean;
  canCarryExecutionScope: boolean;
};

type CreationCaller = {
  source: InstanceAddress;
  principal: MessageAuthor['kind'];
  subjectId: string;
  sourceGeneration: number;
};

export function organizationError(
  code: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'WRITE_CONFLICT',
  location: string,
  message: string,
) {
  return Object.assign(new Error(message), {
    code,
    location,
    retry: code === 'WRITE_CONFLICT' ? 'reconcileFirst' : 'correctInput',
  });
}

export function requireNonEmptyString(value: unknown, location: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw organizationError('INVALID_ARGUMENT', location, `Expected non-empty string at ${location}`);
  }
  return value;
}

export function optionalString(value: unknown, location: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw organizationError('INVALID_ARGUMENT', location, `Expected string at ${location}`);
  }
  return value;
}

export function parsePermissionTags(value: unknown, location: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw organizationError('INVALID_ARGUMENT', location, `Expected array at ${location}`);
  }
  const items: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const item = requireNonEmptyString(value[i], `${location}[${i}]`);
    if (/private/i.test(item)) {
      throw organizationError('INVALID_ARGUMENT', `${location}[${i}]`, 'Cannot grant owner private-data permissions');
    }
    if (seen.has(item)) {
      throw organizationError('INVALID_ARGUMENT', `${location}[${i}]`, `Duplicate entry ${item}`);
    }
    seen.add(item);
    items.push(item);
  }
  return items;
}

// Resolve before opening the world DB. A replay from the same authenticated
// source must reach the same world and hence the same command receipt.
export function worldAddressFor(command: CreateWorldRequest, caller: CreationCaller): WorldAddress {
  const { deviceId, instanceId } = command.target;
  const creationKey = [
    deviceId, instanceId, caller.source.deviceId, caller.principal,
    caller.subjectId, caller.sourceGeneration, command.commandId,
  ];
  const worldId = createHash('sha256').update(JSON.stringify(creationKey)).digest('hex');
  return { deviceId, instanceId, worldId };
}

export function isRowArchived(value: Record<string, unknown>): boolean {
  const org = value.organization as { archived?: boolean } | undefined;
  return org?.archived === true;
}

export function buildNodeStorageRow(
  world: WorldAddress,
  id: string,
  displayName: string,
  executionScope: ExecutionScope,
  capabilities: { orgId?: string; kind: string; carriesBudget: boolean; carriesCredentials: boolean },
  fields: { responsibility?: string; roots?: WorkspaceRoots; rules?: string },
): { subject: OrganizationSubject; organization: OrganizationObject; row: WorldRowWrite } {
  const subject: OrganizationSubject = { kind: 'node', id };
  const values: OrganizationChanges = {
    displayName,
    executionScope,
    ...(fields.responsibility !== undefined && { responsibility: fields.responsibility }),
    ...(fields.roots !== undefined && { roots: fields.roots }),
  };
  const settings: NodeSettings | undefined = fields.rules !== undefined ? { rules: fields.rules } : undefined;
  const organization: OrganizationObject = {
    subject,
    version: 1,
    archived: false,
    ...(capabilities.orgId !== undefined && { orgId: capabilities.orgId }),
    kind: capabilities.kind,
    carriesBudget: capabilities.carriesBudget,
    carriesCredentials: capabilities.carriesCredentials,
    values,
    ...(settings !== undefined && { settings, settingsVersion: 1 }),
  };
  const { subject: _subject, version: _version, ...storedOrg } = organization;
  return {
    subject,
    organization,
    row: {
      ref: organizationRef(subject),
      expectedVersion: 0,
      next: {
        version: 1,
        value: {
          world,
          ...(fields.roots !== undefined && { roots: fields.roots, workspace: fields.roots.preferredRoot }),
          organization: storedOrg,
        },
      },
    },
  };
}

export function buildRoleStorageRow(
  world: WorldAddress,
  id: string,
  displayName: string,
  executionScope: ExecutionScope,
  fields: {
    orgId?: string;
    nodeId?: string;
    responsibility?: string;
    permissionTags?: string[];
    defaultRoot?: WorkspaceRef;
    settings?: RoleSettings;
    builtin?: boolean;
  },
): { subject: OrganizationSubject; address: RoleAddress; organization: OrganizationObject; row: WorldRowWrite } {
  const subject: OrganizationSubject = { kind: 'role', id };
  const address: RoleAddress = { ...world, roleId: id };
  const values: OrganizationChanges = {
    displayName,
    executionScope,
    ...(fields.responsibility !== undefined && { responsibility: fields.responsibility }),
    ...(fields.permissionTags !== undefined && { permissionTags: fields.permissionTags }),
    ...(fields.defaultRoot !== undefined && { defaultRoot: fields.defaultRoot }),
  };
  const organization: OrganizationObject = {
    subject,
    version: 1,
    archived: false,
    ...(fields.orgId !== undefined && { orgId: fields.orgId }),
    ...(fields.nodeId !== undefined && { nodeId: fields.nodeId }),
    values,
    ...(fields.settings !== undefined && { settings: fields.settings, settingsVersion: 1 }),
  };
  const { subject: _subject, version: _version, ...storedOrg } = organization;
  return {
    subject,
    address,
    organization,
    row: {
      ref: organizationRef(subject),
      expectedVersion: 0,
      next: {
        version: 1,
        value: {
          address,
          archived: false,
          ...(fields.builtin && { builtin: true, origin: 'builtin' }),
          displayName,
          scope: executionScope.scope,
          worldId: executionScope.worldId,
          ...(fields.responsibility !== undefined && { responsibility: fields.responsibility }),
          ...(fields.permissionTags !== undefined && { permissionTags: fields.permissionTags }),
          ...(executionScope.scope === 'node' && { scopeId: executionScope.scopeId }),
          organization: storedOrg,
        },
      },
    },
  };
}

export function createEmptyWorld(
  command: CreateWorldRequest,
  caller: CreationCaller,
): {
  result: CreatedOrganization & { workspace: WorkspaceRef };
  changes: { rows: WorldRowWrite[]; events: Omit<ActivityEvent, 'commitSequence'>[] };
} {
  const rawParams = command.params as Record<string, unknown>;
  const allowedKeys = new Set(['workspace']);
  for (const key of Object.keys(rawParams)) {
    if (!allowedKeys.has(key) && rawParams[key] !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.' + key, `Unknown field ${key}`);
    }
  }
  const workspace = command.params.workspace;
  if (!workspace || typeof workspace !== 'object') {
    throw organizationError('INVALID_ARGUMENT', 'params.workspace', 'Expected workspace');
  }
  const world = worldAddressFor(command, caller);
  const worldSubject: OrganizationSubject = { kind: 'world', id: world.worldId };
  const worldOrganization: OrganizationObject = {
    subject: worldSubject,
    version: 1,
    archived: false,
    values: {
      executionScope: { scope: 'world', worldId: world.worldId },
      office: workspace,
      relations: [],
    },
  };
  const { subject: _ws, version: _wv, ...storedWorldOrg } = worldOrganization;
  const worldRow: WorldRowWrite = {
    ref: organizationRef(worldSubject),
    expectedVersion: 0,
    next: {
      version: 1,
      value: {
        world,
        office: workspace,
        builtin: true,
        builtinRawRoleId: BUILTIN_RAW_ROLE_ID,
        organization: storedWorldOrg,
      },
    },
  };

  const rawRole = buildRoleStorageRow(world, BUILTIN_RAW_ROLE_ID, BUILTIN_RAW_DISPLAY_NAME,
    { scope: 'world', worldId: world.worldId }, {
      responsibility: BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
      settings: { prompt: BUILTIN_RAW_DEFAULT_PROMPT, upfrontTools: [...BUILTIN_RAW_UPFRONT_TOOLS] },
      builtin: true,
    });

  const objects: OrganizationObject[] = [worldOrganization, rawRole.organization];
  const roles: CreatedOrganization['roles'] = [
    { address: rawRole.address, displayName: BUILTIN_RAW_DISPLAY_NAME },
  ];
  return {
    result: {
      world,
      version: 1,
      workspace,
      roles,
      structure: { orgs: [], objects },
    },
    changes: {
      rows: [worldRow, rawRole.row],
      events: [{
        eventId: JSON.stringify(['organization.created', world.worldId]),
        kind: 'organization.created',
        target: world,
        commandId: command.commandId,
        data: {},
      }],
    },
  };
}

export function isBuiltinRawSubject(subject: OrganizationSubject): boolean {
  return subject.kind === 'role' && subject.id === BUILTIN_RAW_ROLE_ID;
}

/** Enforce built-in RAW identity invariants across updates, archives, and revision restores. */
export function assertBuiltinRawIntact(state: OrganizationObject, worldId: string): void {
  if (!isBuiltinRawSubject(state.subject)) return;
  if (state.archived) {
    throw organizationError('INVALID_ARGUMENT', 'params.subject', 'Built-in RAW role cannot be archived');
  }
  if (state.values.displayName !== BUILTIN_RAW_DISPLAY_NAME) {
    throw organizationError('INVALID_ARGUMENT', 'params.changes.displayName', 'Built-in RAW displayName cannot be changed');
  }
  const scope = state.values.executionScope;
  if (!scope || scope.scope !== 'world' || scope.worldId !== worldId || ('scopeId' in scope && scope.scopeId !== undefined)) {
    throw organizationError('INVALID_ARGUMENT', 'params.changes.executionScope', 'Built-in RAW executionScope must remain world');
  }
  if (state.values.permissionTags?.some(tag => /private/i.test(tag))) {
    throw organizationError('INVALID_ARGUMENT', 'params.changes.permissionTags', 'Built-in RAW cannot receive private-data permissions');
  }
}

export function canCarryBudgetLimit(
  txOrTarget: OrganizationReader | { kind: 'world' } | { kind: 'node'; carriesBudget: boolean },
  target?: { kind: 'world' } | { kind: 'node'; scopeId: string },
): boolean {
  if ('kind' in txOrTarget) {
    return txOrTarget.kind === 'world' ? true : txOrTarget.carriesBudget === true;
  }
  if (!target || target.kind === 'world') return true;
  return readNodeScopeCapabilities(txOrTarget, target.scopeId)?.carriesBudget === true;
}

export function canCarryCredentialGrant(
  txOrTarget: OrganizationReader | { kind: 'world' } | { kind: 'node'; carriesCredentials: boolean },
  target?: { kind: 'world' } | { kind: 'node'; scopeId: string },
): boolean {
  if ('kind' in txOrTarget) {
    return txOrTarget.kind === 'world' ? false : txOrTarget.carriesCredentials === true;
  }
  if (!target || target.kind === 'world') return false;
  return readNodeScopeCapabilities(txOrTarget, target.scopeId)?.carriesCredentials === true;
}

export function canNodeCarryExecutionScope(carriesBudget: boolean, carriesCredentials: boolean): boolean {
  return carriesBudget || carriesCredentials;
}

export function scopeCarriesBudget(tx: OrganizationReader, scope: ExecutionScope | undefined): boolean {
  if (!scope) return false;
  if (scope.scope === 'world') return true;
  return readNodeScopeCapabilities(tx, scope.scopeId)?.carriesBudget ?? false;
}

export function scopeCarriesCredentials(tx: OrganizationReader, scope: ExecutionScope): boolean {
  if (scope.scope === 'world') return false;
  return readNodeScopeCapabilities(tx, scope.scopeId)?.carriesCredentials ?? false;
}

export function scopeCarriesExecution(tx: OrganizationReader, scope: ExecutionScope): boolean {
  if (scope.scope === 'world') return true;
  return readNodeScopeCapabilities(tx, scope.scopeId)?.canCarryExecutionScope ?? false;
}

export function readNodeScopeCapabilities(tx: OrganizationReader, nodeId: string): NodeScopeCapabilities | undefined {
  const row = tx.readRow(organizationRef({ kind: 'node', id: nodeId }));
  if (!row) return undefined;
  const org = row.value.organization as {
    archived?: unknown; orgId?: unknown; kind?: unknown; carriesBudget?: unknown; carriesCredentials?: unknown;
  } | undefined;
  if (!org) return undefined;
  const carriesBudget = org.carriesBudget === true;
  const carriesCredentials = org.carriesCredentials === true;
  return {
    nodeId,
    archived: org.archived === true,
    ...(typeof org.orgId === 'string' && { orgId: org.orgId }),
    ...(typeof org.kind === 'string' && { kind: org.kind }),
    carriesBudget,
    carriesCredentials,
    canCarryExecutionScope: canNodeCarryExecutionScope(carriesBudget, carriesCredentials),
  };
}

export function validateHelperRoleReference(tx: OrganizationReader, roleId: string, location: string): void {
  requireNonEmptyString(roleId, location);
  if (roleId === BUILTIN_RAW_ROLE_ID) {
    throw organizationError('INVALID_ARGUMENT', location, 'Built-in RAW cannot be used as a helper role template');
  }
  const target = organizationObject(tx, { kind: 'role', id: roleId });
  if (!target || target.archived) {
    throw organizationError('INVALID_ARGUMENT', location, `Unknown or archived helper role ${roleId}`);
  }
}

export type StampedMember = {
  subject: OrganizationSubject;
  organization: OrganizationObject;
  row: WorldRowWrite;
};

export function stampCreatedMember(tx: OrganizationReader, input: CreateMemberParams): StampedMember {
  requireNonEmptyString(input.id, 'params.id');
  requireNonEmptyString(input.displayName, 'params.displayName');
  optionalString(input.responsibility, 'params.responsibility');
  if (input.kind === 'node') {
    if (input.permissionTags !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.permissionTags', 'permissionTags is only allowed for kind="role"');
    }
    if (input.defaultRoot !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.defaultRoot', 'defaultRoot is only allowed for kind="role"');
    }
    if (input.defaultHelperRoleId !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.defaultHelperRoleId', 'defaultHelperRoleId is only allowed for kind="role"');
    }
    if (input.upfrontTools !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.upfrontTools', 'upfrontTools is only allowed for kind="role"');
    }
    if (input.selection !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.selection', 'selection is only allowed for kind="role"');
    }
  } else {
    if (input.nodeType !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.nodeType', 'nodeType is only allowed for kind="node"');
    }
    if (input.carriesBudget !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.carriesBudget', 'carriesBudget is only allowed for kind="node"');
    }
    if (input.carriesCredentials !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.carriesCredentials', 'carriesCredentials is only allowed for kind="node"');
    }
    if (input.rules !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.rules', 'rules is only allowed for kind="node"');
    }
    if (input.roots !== undefined) {
      throw organizationError('INVALID_ARGUMENT', 'params.roots', 'roots is only allowed for kind="node"');
    }
  }

  if (input.kind === 'node' && input.id === 'world') {
    throw organizationError('INVALID_ARGUMENT', 'params.id', 'Node id cannot be "world"');
  }
  if (input.kind === 'role' && input.id === BUILTIN_RAW_ROLE_ID) {
    throw organizationError('INVALID_ARGUMENT', 'params.id', 'Built-in RAW role already exists');
  }

  if (input.nodeId !== undefined) {
    const node = readNodeScopeCapabilities(tx, input.nodeId);
    if (input.kind !== 'role' || !node || node.archived || node.orgId !== input.orgId) {
      throw organizationError('INVALID_ARGUMENT', 'params.nodeId', 'Expected an active node in the same organization');
    }
  }
  if (input.orgId !== undefined) {
    requireNonEmptyString(input.orgId, 'params.orgId');
    const orgRow = tx.readRow(organizationRef({ kind: 'org', id: input.orgId }));
    if (!orgRow || isRowArchived(orgRow.value)) {
      throw organizationError('INVALID_ARGUMENT', 'params.orgId', `Unknown or archived organization ${input.orgId}`);
    }
  }

  const subject: OrganizationSubject = { kind: input.kind, id: input.id };
  if (tx.readRow(organizationRef(subject))) {
    throw organizationError('WRITE_CONFLICT', 'params.id', `Organization object ${input.id} already exists`);
  }

  const executionScope = readExecutionScope(tx.world.worldId, input.executionScope);
  const selfScopedNode = input.kind === 'node' && executionScope.scope === 'node' && executionScope.scopeId === input.id;

  if (input.kind === 'node') {
    const carriesBudget = input.carriesBudget as boolean;
    const carriesCredentials = input.carriesCredentials as boolean;
    const nodeType = input.nodeType !== undefined ? requireNonEmptyString(input.nodeType, 'params.nodeType') : 'node';
    if (input.rules !== undefined) optionalString(input.rules, 'params.rules');
    if (selfScopedNode && !canNodeCarryExecutionScope(carriesBudget, carriesCredentials)) {
      throw organizationError('INVALID_ARGUMENT', 'params.executionScope.scopeId', 'Node cannot carry its own execution scope');
    }
    if (executionScope.scope === 'node' && !selfScopedNode) {
      const caps = readNodeScopeCapabilities(tx, executionScope.scopeId);
      if (!caps || caps.archived || !caps.canCarryExecutionScope) {
        throw organizationError('INVALID_ARGUMENT', 'params.executionScope.scopeId', 'Node cannot carry execution scope');
      }
    }
    const built = buildNodeStorageRow(tx.world, input.id, input.displayName, executionScope, {
      ...(input.orgId !== undefined && { orgId: input.orgId }),
      kind: nodeType,
      carriesBudget,
      carriesCredentials,
    }, {
      ...(input.responsibility !== undefined && { responsibility: input.responsibility }),
      ...(input.roots !== undefined && { roots: input.roots }),
      ...(input.rules !== undefined && { rules: input.rules }),
    });
    return { subject, organization: built.organization, row: built.row };
  }

  if (executionScope.scope === 'node') {
    const caps = readNodeScopeCapabilities(tx, executionScope.scopeId);
    if (!caps || caps.archived || !caps.canCarryExecutionScope) {
      throw organizationError('INVALID_ARGUMENT', 'params.executionScope.scopeId', 'Node cannot carry execution scope');
    }
  }
  const permissionTags = parsePermissionTags(input.permissionTags, 'params.permissionTags');
  if (input.defaultHelperRoleId !== undefined) {
    validateHelperRoleReference(tx, input.defaultHelperRoleId, 'params.defaultHelperRoleId');
  }
  if (input.upfrontTools !== undefined) {
    const reason = invalidUpfrontTools(input.upfrontTools);
    if (reason) throw organizationError('INVALID_ARGUMENT', 'params.upfrontTools', reason);
  }
  const settings: RoleSettings | undefined = (input.defaultHelperRoleId !== undefined || input.upfrontTools !== undefined)
    ? {
        ...(input.defaultHelperRoleId !== undefined && { defaultHelperRoleId: input.defaultHelperRoleId }),
        ...(input.upfrontTools !== undefined && { upfrontTools: [...input.upfrontTools] }),
      }
    : undefined;
  const built = buildRoleStorageRow(tx.world, input.id, input.displayName, executionScope, {
    ...(input.nodeId !== undefined && { nodeId: input.nodeId }),
    ...(input.orgId !== undefined && { orgId: input.orgId }),
    ...(input.responsibility !== undefined && { responsibility: input.responsibility }),
    ...(permissionTags !== undefined && { permissionTags }),
    ...(input.defaultRoot !== undefined && { defaultRoot: input.defaultRoot }),
    ...(settings !== undefined && { settings }),
  });
  return { subject, organization: built.organization, row: built.row };
}
