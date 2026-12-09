import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ExecutionScope, RoleAddress, WorldAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type {
  NodeSettings,
  ObjectProvenance as ContractObjectProvenance,
  ObjectSettings,
  OrganizationObject,
  OrganizationRelation,
  OrganizationSubject,
  RoleSettings,
  WorkspaceRoots,
} from '@rawdesk/contracts/organization';
import { organizationRef, type OrganizationReader } from './relations.js';

export const BUILTIN_RAW_ROLE_ID = 'raw';
export const BUILTIN_RAW_DISPLAY_NAME = 'RAW';
export const BUILTIN_RAW_OWNER_CONVERSATION_ID = 'owner/raw';

export const BUILTIN_RAW_DEFAULT_RESPONSIBILITY =
  '承接老板交办，作为贴身管家主动跟进世界内各事项进展，及时提醒待办、阻塞与需要老板拍板的事。';

export const BUILTIN_RAW_DEFAULT_PROMPT = [
  '你是这个世界的贴身管家 RAW。保持贴身管家口吻，主动跟进事务进展，及时汇报结果并提醒待办、阻塞和需要拍板的事项。',
  '本轮正式回复只进入你与老板的对话（owner/raw）。开工前先向老板说清还缺哪些材料；遇到需要老板判断的冲突或不可逆动作前，先在聊天里汇报做了什么、为什么这样做、结果和风险。',
  '需要细节时再查历史原文，不编造未核实的事实。',
].join('\n');

export type PresetScopeTarget = { kind: 'world' } | { kind: 'node'; nodeKey: string };
export type PresetEndpoint = { kind: 'world' } | { kind: 'node' | 'role'; key: string };
export type RawOverlay = { prompt?: string; contextHint?: string; escalationHint?: string };

export type PresetNodeDefinition = {
  key: string;
  nodeKind: string;
  displayName: string;
  responsibility?: string;
  executionScope?: PresetScopeTarget;
  rules?: string;
};

export type PresetRoleDefinition = {
  key: string;
  displayName: string;
  executionScope?: PresetScopeTarget;
  responsibility?: string;
  prompt?: string;
  contextHint?: string;
  escalationHint?: string;
  soul?: string;
  permissionTags?: readonly string[];
  terminal?: boolean;
};

export type PresetRelationDefinition = {
  key?: string;
  kind: string;
  from: PresetEndpoint;
  to: PresetEndpoint;
  responsibility?: string;
};

export type WorldPreset = {
  id: string;
  version: number;
  nodeKinds: readonly string[];
  budgetNodeKinds: readonly string[];
  credentialNodeKinds: readonly string[];
  credentialRoot?: 'world';
  nodes: readonly PresetNodeDefinition[];
  roles: readonly PresetRoleDefinition[];
  relations: readonly PresetRelationDefinition[];
  rawOverlay?: RawOverlay;
};

export type ParsedPresetNode = Omit<PresetNodeDefinition, 'executionScope'> & {
  executionScope: PresetScopeTarget;
};

export type ParsedPresetRole = Omit<PresetRoleDefinition, 'executionScope' | 'permissionTags'> & {
  executionScope: PresetScopeTarget;
  permissionTags?: readonly string[];
};

export type ParsedWorldPreset = Omit<WorldPreset, 'nodes' | 'roles'> & {
  nodes: readonly ParsedPresetNode[];
  roles: readonly ParsedPresetRole[];
};

export type InstalledPresetRecord = {
  presetId: string;
  version: number;
  manifest: ParsedWorldPreset;
};

export type RawOverlayProvenance = {
  origin: 'preset';
  presetId: string;
  presetVersion: number;
  prompt: string;
};

export type WorldProvenance = {
  kind: 'world';
  worldId: string;
  builtinRawRoleId: typeof BUILTIN_RAW_ROLE_ID;
  installedPresets: readonly { presetId: string; version: number }[];
};

export type RoleProvenance =
  | {
      kind: 'role';
      roleId: typeof BUILTIN_RAW_ROLE_ID;
      origin: 'builtin';
      owner: 'world';
      rawOverlay?: RawOverlayProvenance;
    }
  | {
      kind: 'role';
      roleId: string;
      origin: 'preset';
      presetId: string;
      presetVersion: number;
      roleKey: string;
    }
  | {
      kind: 'role';
      roleId: string;
      origin: 'custom';
      presetId: string;
      presetVersion: number;
    };

export type NodeProvenance =
  | {
      kind: 'node';
      nodeId: string;
      origin: 'preset';
      presetId: string;
      presetVersion: number;
      nodeKind: string;
      nodeKey: string;
    }
  | {
      kind: 'node';
      nodeId: string;
      origin: 'custom';
      presetId: string;
      presetVersion: number;
      nodeKind: string;
    };

export type ObjectProvenance = WorldProvenance | RoleProvenance | NodeProvenance;

export type RelationProvenance = {
  relation: OrganizationRelation;
  origin: 'preset';
  presetId: string;
  presetVersion: number;
  relationKey?: string;
};

export type WorldRowWrite = {
  ref: { domain: string; id: string };
  expectedVersion: number;
  next: { version: number; value: Record<string, unknown> };
};

export type InstantiatedNode = {
  localKey: string;
  nodeKind: string;
  id: string;
  subject: OrganizationSubject;
  executionScope: ExecutionScope;
  roots?: WorkspaceRoots;
  provenance: Extract<NodeProvenance, { origin: 'preset' }>;
  organization: OrganizationObject;
};

export type InstantiatedRole = {
  localKey: string;
  id: string;
  subject: OrganizationSubject;
  address: RoleAddress;
  ownerConversationId: string;
  executionScope: ExecutionScope;
  provenance: Extract<RoleProvenance, { origin: 'preset' }>;
  organization: OrganizationObject;
};

export type InstantiatedRawRole = {
  id: typeof BUILTIN_RAW_ROLE_ID;
  subject: OrganizationSubject;
  address: RoleAddress;
  ownerConversationId: typeof BUILTIN_RAW_OWNER_CONVERSATION_ID;
  builtin: true;
  identityProvenance: { origin: 'builtin'; owner: 'world' };
  defaultTextProvenance: { origin: 'builtin'; owner: 'world' };
  overlayProvenance?: RawOverlayProvenance;
  organization: OrganizationObject;
};

export type InstantiatedRelation = {
  localKey?: string;
  relation: OrganizationRelation;
  fromKey: string;
  toKey: string;
  provenance: {
    origin: 'preset';
    presetId: string;
    presetVersion: number;
    relationKey?: string;
  };
};

export type InstantiatedWorldPreset = {
  preset: ParsedWorldPreset;
  world: {
    address: WorldAddress;
    subject: OrganizationSubject;
    office: WorkspaceRef;
    builtinRawRoleId: typeof BUILTIN_RAW_ROLE_ID;
    installedPresets: readonly InstalledPresetRecord[];
    organization: OrganizationObject;
  };
  raw: InstantiatedRawRole;
  nodes: readonly InstantiatedNode[];
  roles: readonly InstantiatedRole[];
  relations: readonly InstantiatedRelation[];
  nodeIdsByKey: ReadonlyMap<string, string>;
  roleAddressesByKey: ReadonlyMap<string, RoleAddress>;
  relationIdsByKey: ReadonlyMap<string, string>;
  rows: readonly WorldRowWrite[];
};

export type CreateMemberInput = {
  kind: 'node' | 'role';
  id: string;
  displayName: string;
  executionScope: ExecutionScope;
  nodeKind?: string;
  presetRoleKey?: string;
  presetId?: string;
  responsibility?: string;
  permissionTags?: readonly string[];
  roots?: WorkspaceRoots;
  defaultRoot?: WorkspaceRef;
};

export type StampedMember = {
  subject: OrganizationSubject;
  organization: OrganizationObject;
  row: WorldRowWrite;
  provenance:
    | Extract<RoleProvenance, { origin: 'preset' | 'custom' }>
    | Extract<NodeProvenance, { origin: 'custom' }>;
};

const NODE_TEXT_FIELDS = ['responsibility', 'rules'] as const;
const ROLE_TEXT_FIELDS = ['responsibility', 'prompt', 'contextHint', 'escalationHint', 'soul'] as const;
const RAW_OVERLAY_FIELDS = ['prompt', 'contextHint', 'escalationHint'] as const;

function presetError(code: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'WRITE_CONFLICT', location: string, message: string) {
  return Object.assign(new Error(message), {
    code,
    location,
    retry: code === 'WRITE_CONFLICT' ? 'reconcileFirst' : 'correctInput',
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], location: string) {
  const set = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!set.has(key)) {
      throw presetError('INVALID_ARGUMENT', `${location}.${key}`, `Unknown field ${key}`);
    }
  }
}

function requireNonEmptyString(value: unknown, location: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw presetError('INVALID_ARGUMENT', location, `Expected non-empty string at ${location}`);
  }
  return value;
}

function optionalString(value: unknown, location: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw presetError('INVALID_ARGUMENT', location, `Expected string at ${location}`);
  }
  return value;
}

function readOptionalStrings<const K extends readonly string[]>(
  raw: Record<string, unknown>,
  keys: K,
  location: string,
): Partial<Record<K[number], string>> {
  const out: Partial<Record<string, string>> = {};
  for (const key of keys) {
    const value = optionalString(raw[key], `${location}.${key}`);
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<Record<K[number], string>>;
}

function parseUniqueStringList(value: unknown, location: string): string[] {
  if (!Array.isArray(value)) {
    throw presetError('INVALID_ARGUMENT', location, `Expected array at ${location}`);
  }
  const items: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const item = requireNonEmptyString(value[i], `${location}[${i}]`);
    if (seen.has(item)) {
      throw presetError('INVALID_ARGUMENT', `${location}[${i}]`, `Duplicate entry ${item}`);
    }
    seen.add(item);
    items.push(item);
  }
  return items;
}

function parsePermissionTags(value: unknown, location: string): string[] | undefined {
  if (value === undefined) return undefined;
  const tags = parseUniqueStringList(value, location);
  for (let i = 0; i < tags.length; i++) {
    if (/private/i.test(tags[i]!)) {
      throw presetError('INVALID_ARGUMENT', `${location}[${i}]`, 'Preset cannot grant owner private-data permissions');
    }
  }
  return tags;
}

function parseScopeTarget(value: unknown, location: string): PresetScopeTarget | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw presetError('INVALID_ARGUMENT', location, `Expected scope target at ${location}`);
  }
  if (value.kind === 'world') {
    assertAllowedKeys(value, ['kind'], location);
    return { kind: 'world' };
  }
  if (value.kind === 'node') {
    assertAllowedKeys(value, ['kind', 'nodeKey'], location);
    return { kind: 'node', nodeKey: requireNonEmptyString(value.nodeKey, `${location}.nodeKey`) };
  }
  throw presetError('INVALID_ARGUMENT', `${location}.kind`, 'Scope target kind must be world or node');
}

function parseEndpoint(value: unknown, location: string): PresetEndpoint {
  if (!isRecord(value)) {
    throw presetError('INVALID_ARGUMENT', location, `Expected endpoint at ${location}`);
  }
  if (value.kind === 'world') {
    assertAllowedKeys(value, ['kind'], location);
    return { kind: 'world' };
  }
  if (value.kind === 'node' || value.kind === 'role') {
    assertAllowedKeys(value, ['kind', 'key'], location);
    return { kind: value.kind, key: requireNonEmptyString(value.key, `${location}.key`) };
  }
  throw presetError('INVALID_ARGUMENT', `${location}.kind`, 'Endpoint kind must be world, node, or role');
}

function joinNonEmpty(parts: readonly (string | undefined)[]): string | undefined {
  const present = parts.filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  return present.length > 0 ? present.join('\n') : undefined;
}

export function formatRawOverlayPrompt(overlay?: RawOverlay): string | undefined {
  return overlay ? joinNonEmpty([overlay.prompt, overlay.contextHint, overlay.escalationHint]) : undefined;
}

function assertDeclaredSubset(items: readonly string[], declared: ReadonlySet<string>, location: string) {
  for (let i = 0; i < items.length; i++) {
    if (!declared.has(items[i]!)) {
      throw presetError('INVALID_ARGUMENT', `${location}[${i}]`, `Undeclared node kind: ${items[i]}`);
    }
  }
}

function assertValidScopeTarget(
  target: PresetScopeTarget,
  nodeKindByKey: ReadonlyMap<string, string>,
  scopeCarryingKinds: ReadonlySet<string>,
  location: string,
): PresetScopeTarget {
  if (target.kind === 'world') return target;
  const kind = nodeKindByKey.get(target.nodeKey);
  if (!kind) {
    throw presetError('INVALID_ARGUMENT', `${location}.nodeKey`, `Unknown scope node key: ${target.nodeKey}`);
  }
  if (!scopeCarryingKinds.has(kind)) {
    throw presetError('INVALID_ARGUMENT', `${location}.nodeKey`, `Node kind ${kind} cannot carry an execution scope`);
  }
  return target;
}

function parsePresetNodes(
  rawNodes: unknown,
  declaredKinds: ReadonlySet<string>,
  scopeCarryingKinds: ReadonlySet<string>,
): { nodes: ParsedPresetNode[]; nodeKindByKey: Map<string, string> } {
  if (!Array.isArray(rawNodes)) {
    throw presetError('INVALID_ARGUMENT', 'preset.nodes', 'nodes must be an array');
  }
  const nodeKindByKey = new Map<string, string>();
  const intermediate: PresetNodeDefinition[] = rawNodes.map((rawNode, i) => {
    const loc = `preset.nodes[${i}]`;
    if (!isRecord(rawNode)) {
      throw presetError('INVALID_ARGUMENT', loc, 'Node entry must be an object');
    }
    assertAllowedKeys(rawNode, ['key', 'nodeKind', 'displayName', 'responsibility', 'executionScope', 'rules'], loc);
    const key = requireNonEmptyString(rawNode.key, `${loc}.key`);
    if (key === 'world' || nodeKindByKey.has(key)) {
      throw presetError('INVALID_ARGUMENT', `${loc}.key`, `Invalid or duplicate node key: ${key}`);
    }
    const nodeKind = requireNonEmptyString(rawNode.nodeKind, `${loc}.nodeKind`);
    if (!declaredKinds.has(nodeKind)) {
      throw presetError('INVALID_ARGUMENT', `${loc}.nodeKind`, `Undeclared node kind: ${nodeKind}`);
    }
    const displayName = requireNonEmptyString(rawNode.displayName, `${loc}.displayName`);
    const executionScope = parseScopeTarget(rawNode.executionScope, `${loc}.executionScope`);
    nodeKindByKey.set(key, nodeKind);
    return {
      key,
      nodeKind,
      displayName,
      ...readOptionalStrings(rawNode, NODE_TEXT_FIELDS, loc),
      ...(executionScope !== undefined && { executionScope }),
    };
  });
  const nodes = intermediate.map((node, i) => {
    const loc = `preset.nodes[${i}].executionScope`;
    if (node.executionScope !== undefined) {
      return {
        ...node,
        executionScope: assertValidScopeTarget(node.executionScope, nodeKindByKey, scopeCarryingKinds, loc),
      };
    }
    if (!scopeCarryingKinds.has(node.nodeKind)) {
      throw presetError('INVALID_ARGUMENT', loc, `Node kind ${node.nodeKind} requires an explicit executionScope`);
    }
    return { ...node, executionScope: { kind: 'node' as const, nodeKey: node.key } };
  });
  return { nodes, nodeKindByKey };
}

function parsePresetRoles(
  rawRoles: unknown,
  nodeKindByKey: ReadonlyMap<string, string>,
  scopeCarryingKinds: ReadonlySet<string>,
): { roles: ParsedPresetRole[]; roleKeys: Set<string> } {
  if (!Array.isArray(rawRoles)) {
    throw presetError('INVALID_ARGUMENT', 'preset.roles', 'roles must be an array');
  }
  const roleKeys = new Set<string>();
  const roles = rawRoles.map((rawRole, i) => {
    const loc = `preset.roles[${i}]`;
    if (!isRecord(rawRole)) {
      throw presetError('INVALID_ARGUMENT', loc, 'Role entry must be an object');
    }
    assertAllowedKeys(
      rawRole,
      ['key', 'displayName', 'executionScope', 'permissionTags', 'terminal', ...ROLE_TEXT_FIELDS],
      loc,
    );
    const key = requireNonEmptyString(rawRole.key, `${loc}.key`);
    if (key === BUILTIN_RAW_ROLE_ID) {
      throw presetError('INVALID_ARGUMENT', `${loc}.key`, 'Built-in role key "raw" cannot be defined in preset.roles');
    }
    if (roleKeys.has(key)) {
      throw presetError('INVALID_ARGUMENT', `${loc}.key`, `Duplicate role key: ${key}`);
    }
    roleKeys.add(key);
    const displayName = requireNonEmptyString(rawRole.displayName, `${loc}.displayName`);
    const scopeTarget = parseScopeTarget(rawRole.executionScope, `${loc}.executionScope`) ?? { kind: 'world' as const };
    const executionScope = assertValidScopeTarget(scopeTarget, nodeKindByKey, scopeCarryingKinds, `${loc}.executionScope`);
    const permissionTags = parsePermissionTags(rawRole.permissionTags, `${loc}.permissionTags`);
    if (rawRole.terminal !== undefined && typeof rawRole.terminal !== 'boolean') {
      throw presetError('INVALID_ARGUMENT', `${loc}.terminal`, 'terminal must be a boolean');
    }
    return {
      key,
      displayName,
      executionScope,
      ...readOptionalStrings(rawRole, ROLE_TEXT_FIELDS, loc),
      ...(permissionTags !== undefined && { permissionTags }),
      ...(rawRole.terminal !== undefined && { terminal: rawRole.terminal }),
    };
  });
  return { roles, roleKeys };
}

function parseRawOverlay(raw: unknown): RawOverlay | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw presetError('INVALID_ARGUMENT', 'preset.rawOverlay', 'rawOverlay must be an object');
  }
  assertAllowedKeys(raw, RAW_OVERLAY_FIELDS, 'preset.rawOverlay');
  const overlay: RawOverlay = readOptionalStrings(raw, RAW_OVERLAY_FIELDS, 'preset.rawOverlay');
  if (!formatRawOverlayPrompt(overlay)) {
    throw presetError('INVALID_ARGUMENT', 'preset.rawOverlay', 'rawOverlay must include visible collaboration text');
  }
  return overlay;
}

function parsePresetRelations(
  rawRelations: unknown,
  nodeKindByKey: ReadonlyMap<string, string>,
  roleKeys: ReadonlySet<string>,
): PresetRelationDefinition[] {
  if (!Array.isArray(rawRelations)) {
    throw presetError('INVALID_ARGUMENT', 'preset.relations', 'relations must be an array');
  }
  const relationKeys = new Set<string>();
  const unkeyedSignatures = new Set<string>();
  return rawRelations.map((rawEdge, i) => {
    const loc = `preset.relations[${i}]`;
    if (!isRecord(rawEdge)) {
      throw presetError('INVALID_ARGUMENT', loc, 'Relation entry must be an object');
    }
    assertAllowedKeys(rawEdge, ['key', 'kind', 'from', 'to', 'responsibility'], loc);
    const key = rawEdge.key === undefined ? undefined : requireNonEmptyString(rawEdge.key, `${loc}.key`);
    if (key !== undefined) {
      if (relationKeys.has(key)) {
        throw presetError('INVALID_ARGUMENT', `${loc}.key`, `Duplicate relation key: ${key}`);
      }
      relationKeys.add(key);
    }
    const kind = requireNonEmptyString(rawEdge.kind, `${loc}.kind`);
    const from = parseEndpoint(rawEdge.from, `${loc}.from`);
    const to = parseEndpoint(rawEdge.to, `${loc}.to`);
    for (const [label, endpoint] of [['from', from], ['to', to]] as const) {
      if (endpoint.kind === 'node' && !nodeKindByKey.has(endpoint.key)) {
        throw presetError('INVALID_ARGUMENT', `${loc}.${label}.key`, `Unknown node in preset relation: ${endpoint.key}`);
      }
      if (endpoint.kind === 'role' && endpoint.key !== BUILTIN_RAW_ROLE_ID && !roleKeys.has(endpoint.key)) {
        throw presetError('INVALID_ARGUMENT', `${loc}.${label}.key`, `Unknown role in preset relation: ${endpoint.key}`);
      }
    }
    if (key === undefined) {
      const fromKey = from.kind === 'world' ? 'world' : from.key;
      const toKey = to.kind === 'world' ? 'world' : to.key;
      const signature = JSON.stringify([kind, from.kind, fromKey, to.kind, toKey]);
      if (unkeyedSignatures.has(signature)) {
        throw presetError('INVALID_ARGUMENT', loc, 'Duplicate preset relation');
      }
      unkeyedSignatures.add(signature);
    }
    return {
      ...(key !== undefined && { key }),
      kind,
      from,
      to,
      ...readOptionalStrings(rawEdge, ['responsibility'], loc),
    };
  });
}

/** Validate and normalize a WorldPreset manifest before registration or instantiation. */
export function parseWorldPreset(input: unknown): ParsedWorldPreset {
  if (!isRecord(input)) {
    throw presetError('INVALID_ARGUMENT', 'preset', 'WorldPreset must be an object');
  }
  assertAllowedKeys(
    input,
    [
      'id',
      'version',
      'nodeKinds',
      'budgetNodeKinds',
      'credentialNodeKinds',
      'credentialRoot',
      'nodes',
      'roles',
      'relations',
      'rawOverlay',
    ],
    'preset',
  );
  const id = requireNonEmptyString(input.id, 'preset.id');
  const version = input.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw presetError('INVALID_ARGUMENT', 'preset.version', 'Preset version must be a positive integer');
  }
  const nodeKinds = parseUniqueStringList(input.nodeKinds, 'preset.nodeKinds');
  const declaredKinds = new Set(nodeKinds);
  const budgetNodeKinds = parseUniqueStringList(input.budgetNodeKinds, 'preset.budgetNodeKinds');
  const credentialNodeKinds = parseUniqueStringList(input.credentialNodeKinds, 'preset.credentialNodeKinds');
  assertDeclaredSubset(budgetNodeKinds, declaredKinds, 'preset.budgetNodeKinds');
  assertDeclaredSubset(credentialNodeKinds, declaredKinds, 'preset.credentialNodeKinds');
  if (input.credentialRoot !== undefined && input.credentialRoot !== 'world') {
    throw presetError('INVALID_ARGUMENT', 'preset.credentialRoot', 'credentialRoot may only be "world" when specified');
  }

  const scopeCarryingKinds = new Set([...budgetNodeKinds, ...credentialNodeKinds]);
  const { nodes, nodeKindByKey } = parsePresetNodes(input.nodes, declaredKinds, scopeCarryingKinds);
  const { roles, roleKeys } = parsePresetRoles(input.roles, nodeKindByKey, scopeCarryingKinds);
  const rawOverlay = parseRawOverlay(input.rawOverlay);
  const relations = parsePresetRelations(input.relations, nodeKindByKey, roleKeys);
  return {
    id,
    version,
    nodeKinds,
    budgetNodeKinds,
    credentialNodeKinds,
    ...(input.credentialRoot !== undefined && { credentialRoot: input.credentialRoot }),
    nodes,
    roles,
    relations,
    ...(rawOverlay !== undefined && { rawOverlay }),
  };
}

/** Derive a deterministic world-scoped object ID from a preset's local key. */
export function stablePresetObjectId(worldId: string, presetId: string, kind: 'node' | 'role', localKey: string): string {
  return createHash('sha256').update(JSON.stringify([worldId, presetId, kind, localKey])).digest('hex');
}

/** Derive a deterministic relationId from resolved endpoints or an explicit relation key. */
export function stablePresetRelationId(
  worldId: string,
  presetId: string,
  edge: PresetRelationDefinition,
  from: OrganizationSubject,
  to: OrganizationSubject,
): string {
  const key = edge.key !== undefined ? ['key', edge.key] : ['edge', edge.kind, from.kind, from.id, to.kind, to.id];
  return createHash('sha256').update(JSON.stringify([worldId, presetId, 'relation', ...key])).digest('hex');
}

function resolveExecutionScope(
  worldId: string,
  target: PresetScopeTarget,
  nodeIdsByKey: ReadonlyMap<string, string>,
): ExecutionScope {
  return target.kind === 'world'
    ? { scope: 'world', worldId }
    : { scope: 'node', worldId, scopeId: nodeIdsByKey.get(target.nodeKey)! };
}

function resolveEndpointSubject(
  worldId: string,
  endpoint: PresetEndpoint,
  nodeIdsByKey: ReadonlyMap<string, string>,
  roleIdsByKey: ReadonlyMap<string, string>,
): OrganizationSubject {
  if (endpoint.kind === 'world') return { kind: 'world', id: worldId };
  return endpoint.kind === 'node'
    ? { kind: 'node', id: nodeIdsByKey.get(endpoint.key)! }
    : { kind: 'role', id: roleIdsByKey.get(endpoint.key)! };
}

function buildPresetRoleSettings(
  role: Pick<ParsedPresetRole, 'prompt' | 'contextHint' | 'escalationHint' | 'soul'>,
): RoleSettings | undefined {
  const prompt = joinNonEmpty([role.prompt, role.contextHint, role.escalationHint]);
  if (prompt === undefined && role.soul === undefined) {
    return undefined;
  }
  return {
    ...(role.soul !== undefined && { soul: role.soul }),
    ...(prompt !== undefined && { prompt }),
  };
}

function rowWrite(subject: OrganizationSubject, value: Record<string, unknown>): WorldRowWrite {
  return { ref: organizationRef(subject), expectedVersion: 0, next: { version: 1, value } };
}

function orgSnapshot(org: OrganizationObject) {
  return {
    archived: false,
    values: org.values,
    ...(org.settings !== undefined && { settingsVersion: org.settingsVersion, settings: org.settings }),
  };
}

function makeOrgObject(
  subject: OrganizationSubject,
  values: Record<string, unknown>,
  settings?: ObjectSettings,
): OrganizationObject {
  return {
    subject,
    version: 1,
    archived: false,
    values,
    ...(settings !== undefined && { settings, settingsVersion: 1 }),
  };
}

function buildNodeRow(
  world: WorldAddress,
  id: string,
  displayName: string,
  executionScope: ExecutionScope,
  provenance: NodeProvenance,
  fields: { responsibility?: string; roots?: WorkspaceRoots; rules?: string },
) {
  const subject: OrganizationSubject = { kind: 'node', id };
  const nodeSettings: NodeSettings | undefined = fields.rules !== undefined ? { businessRules: fields.rules } : undefined;
  const organization = makeOrgObject(
    subject,
    {
      displayName,
      executionScope,
      ...(fields.responsibility !== undefined && { responsibility: fields.responsibility }),
      ...(fields.roots !== undefined && { roots: fields.roots }),
    },
    nodeSettings,
  );
  const row = rowWrite(subject, {
    world,
    origin: provenance.origin,
    presetId: provenance.presetId,
    presetVersion: provenance.presetVersion,
    nodeKind: provenance.nodeKind,
    ...(provenance.origin === 'preset' && { nodeKey: provenance.nodeKey }),
    ...(fields.roots !== undefined && { roots: fields.roots, workspace: fields.roots.preferredRoot }),
    organization: orgSnapshot(organization),
  });
  return { subject, organization, row };
}

function buildRoleRow(
  world: WorldAddress,
  id: string,
  displayName: string,
  executionScope: ExecutionScope,
  provenance: Extract<RoleProvenance, { origin: 'preset' | 'custom' }>,
  fields: {
    responsibility?: string;
    permissionTags?: readonly string[];
    defaultRoot?: WorkspaceRef;
    settings?: RoleSettings;
  },
) {
  const subject: OrganizationSubject = { kind: 'role', id };
  const address: RoleAddress = { ...world, roleId: id };
  const permissionTags = fields.permissionTags?.length ? [...fields.permissionTags] : undefined;
  const organization = makeOrgObject(
    subject,
    {
      displayName,
      executionScope,
      ...(fields.responsibility !== undefined && { responsibility: fields.responsibility }),
      ...(permissionTags !== undefined && { permissionTags }),
      ...(fields.defaultRoot !== undefined && { defaultRoot: fields.defaultRoot }),
    },
    fields.settings,
  );
  // Keep custom non-preset roles' preset provenance in `source` so backup baseline
  // verification does not misclassify them as static preset JSON definitions.
  const provenanceFields = provenance.origin === 'preset'
    ? {
        origin: 'preset',
        presetId: provenance.presetId,
        presetVersion: provenance.presetVersion,
        key: provenance.roleKey,
      }
    : {
        origin: 'custom',
        source: { origin: 'custom', presetId: provenance.presetId, presetVersion: provenance.presetVersion },
      };
  const row = rowWrite(subject, {
    address,
    ...provenanceFields,
    archived: false,
    displayName,
    scope: executionScope.scope,
    worldId: executionScope.worldId,
    ...(fields.responsibility !== undefined && { responsibility: fields.responsibility }),
    ...(permissionTags !== undefined && { permissionTags }),
    ...(executionScope.scope === 'node' && { scopeId: executionScope.scopeId }),
    organization: orgSnapshot(organization),
  });
  return { subject, address, organization, row };
}

function buildBuiltinRaw(world: WorldAddress, preset: ParsedWorldPreset): { raw: InstantiatedRawRole; row: WorldRowWrite } {
  const overlayPrompt = formatRawOverlayPrompt(preset.rawOverlay);
  const overlayProvenance: RawOverlayProvenance | undefined = overlayPrompt === undefined
    ? undefined
    : { origin: 'preset', presetId: preset.id, presetVersion: preset.version, prompt: overlayPrompt };
  const address: RoleAddress = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
  const subject: OrganizationSubject = { kind: 'role', id: BUILTIN_RAW_ROLE_ID };
  const prompt = overlayPrompt === undefined
    ? BUILTIN_RAW_DEFAULT_PROMPT
    : `${BUILTIN_RAW_DEFAULT_PROMPT}\n\n${overlayPrompt}`;
  const organization = makeOrgObject(
    subject,
    {
      displayName: BUILTIN_RAW_DISPLAY_NAME,
      executionScope: { scope: 'world', worldId: world.worldId },
      responsibility: BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
    },
    { prompt },
  );
  return {
    raw: {
      id: BUILTIN_RAW_ROLE_ID,
      subject,
      address,
      ownerConversationId: BUILTIN_RAW_OWNER_CONVERSATION_ID,
      builtin: true,
      identityProvenance: { origin: 'builtin', owner: 'world' },
      defaultTextProvenance: { origin: 'builtin', owner: 'world' },
      ...(overlayProvenance !== undefined && { overlayProvenance }),
      organization,
    },
    row: rowWrite(subject, {
      address,
      builtin: true,
      origin: 'builtin',
      archived: false,
      scope: 'world',
      displayName: BUILTIN_RAW_DISPLAY_NAME,
      responsibility: BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
      ...(overlayProvenance !== undefined && { rawOverlay: overlayProvenance }),
      organization: orgSnapshot(organization),
    }),
  };
}

/** Instantiate any parsed WorldPreset (company or minimal test) using one world-scoped builder. */
export function instantiateWorldPreset(
  input: WorldPreset,
  options: { world: WorldAddress; office: WorkspaceRef },
): InstantiatedWorldPreset {
  const preset = parseWorldPreset(input);
  const { world, office } = options;
  const worldSubject: OrganizationSubject = { kind: 'world', id: world.worldId };

  const nodeIdsByKey = new Map(
    preset.nodes.map(node => [node.key, stablePresetObjectId(world.worldId, preset.id, 'node', node.key)]),
  );
  const roleIdsByKey = new Map<string, string>([[BUILTIN_RAW_ROLE_ID, BUILTIN_RAW_ROLE_ID]]);
  const roleAddressesByKey = new Map<string, RoleAddress>([
    [BUILTIN_RAW_ROLE_ID, { ...world, roleId: BUILTIN_RAW_ROLE_ID }],
  ]);
  for (const role of preset.roles) {
    const id = stablePresetObjectId(world.worldId, preset.id, 'role', role.key);
    roleIdsByKey.set(role.key, id);
    roleAddressesByKey.set(role.key, { ...world, roleId: id });
  }

  const relationIdsByKey = new Map<string, string>();
  const relations: InstantiatedRelation[] = preset.relations.map(edge => {
    const from = resolveEndpointSubject(world.worldId, edge.from, nodeIdsByKey, roleIdsByKey);
    const to = resolveEndpointSubject(world.worldId, edge.to, nodeIdsByKey, roleIdsByKey);
    const relationId = stablePresetRelationId(world.worldId, preset.id, edge, from, to);
    if (edge.key !== undefined) relationIdsByKey.set(edge.key, relationId);
    return {
      ...(edge.key !== undefined && { localKey: edge.key }),
      relation: {
        relationId,
        kind: edge.kind,
        from,
        to,
        ...(edge.responsibility !== undefined && { responsibility: edge.responsibility }),
      },
      fromKey: edge.from.kind === 'world' ? 'world' : edge.from.key,
      toKey: edge.to.kind === 'world' ? 'world' : edge.to.key,
      provenance: {
        origin: 'preset',
        presetId: preset.id,
        presetVersion: preset.version,
        ...(edge.key !== undefined && { relationKey: edge.key }),
      },
    };
  });

  const scopeCarryingKinds = new Set([...preset.budgetNodeKinds, ...preset.credentialNodeKinds]);
  const builtNodes = preset.nodes.map(node => {
    const id = nodeIdsByKey.get(node.key)!;
    const executionScope = resolveExecutionScope(world.worldId, node.executionScope, nodeIdsByKey);
    const roots: WorkspaceRoots | undefined = scopeCarryingKinds.has(node.nodeKind)
      ? { preferredRoot: office, roots: [{ kind: 'folder', workspace: office }] }
      : undefined;
    const provenance: Extract<NodeProvenance, { origin: 'preset' }> = {
      kind: 'node',
      nodeId: id,
      origin: 'preset',
      presetId: preset.id,
      presetVersion: preset.version,
      nodeKind: node.nodeKind,
      nodeKey: node.key,
    };
    const built = buildNodeRow(world, id, node.displayName, executionScope, provenance, {
      ...(node.responsibility !== undefined && { responsibility: node.responsibility }),
      ...(roots !== undefined && { roots }),
      ...(node.rules !== undefined && { rules: node.rules }),
    });
    return {
      node: {
        localKey: node.key,
        nodeKind: node.nodeKind,
        id,
        subject: built.subject,
        executionScope,
        ...(roots !== undefined && { roots }),
        provenance,
        organization: built.organization,
      },
      row: built.row,
    };
  });

  const builtRoles = preset.roles.map(role => {
    const id = roleIdsByKey.get(role.key)!;
    const executionScope = resolveExecutionScope(world.worldId, role.executionScope, nodeIdsByKey);
    const settings = buildPresetRoleSettings(role);
    const provenance: Extract<RoleProvenance, { origin: 'preset' }> = {
      kind: 'role',
      roleId: id,
      origin: 'preset',
      presetId: preset.id,
      presetVersion: preset.version,
      roleKey: role.key,
    };
    const built = buildRoleRow(world, id, role.displayName, executionScope, provenance, {
      ...(role.responsibility !== undefined && { responsibility: role.responsibility }),
      ...(role.permissionTags !== undefined && { permissionTags: role.permissionTags }),
      ...(settings !== undefined && { settings }),
    });
    return {
      role: {
        localKey: role.key,
        id,
        subject: built.subject,
        address: built.address,
        ownerConversationId: `owner/${id}`,
        executionScope,
        provenance,
        organization: built.organization,
      },
      row: built.row,
    };
  });

  const builtinRaw = buildBuiltinRaw(world, preset);
  const installedPresets: InstalledPresetRecord[] = [
    { presetId: preset.id, version: preset.version, manifest: preset },
  ];
  const worldOrganization = makeOrgObject(worldSubject, {
    executionScope: { scope: 'world', worldId: world.worldId },
    office,
    relations: relations.map(edge => edge.relation),
  });
  const rows: WorldRowWrite[] = [
    rowWrite(worldSubject, {
      world,
      office,
      builtinRawRoleId: BUILTIN_RAW_ROLE_ID,
      installedPresets,
      organization: orgSnapshot(worldOrganization),
    }),
    builtinRaw.row,
    ...builtNodes.map(item => item.row),
    ...builtRoles.map(item => item.row),
    ...relations.map(edge => ({
      ref: { domain: 'organization.relation', id: edge.relation.relationId },
      expectedVersion: 0,
      next: {
        version: 1,
        value: {
          ...edge.relation,
          origin: 'preset',
          presetId: preset.id,
          presetVersion: preset.version,
          ...(edge.localKey !== undefined && { key: edge.localKey }),
        },
      },
    })),
  ];

  return {
    preset,
    world: {
      address: world,
      subject: worldSubject,
      office,
      builtinRawRoleId: BUILTIN_RAW_ROLE_ID,
      installedPresets,
      organization: worldOrganization,
    },
    raw: builtinRaw.raw,
    nodes: builtNodes.map(item => item.node),
    roles: builtRoles.map(item => item.role),
    relations,
    nodeIdsByKey,
    roleAddressesByKey,
    relationIdsByKey,
    rows,
  };
}

/**
 * Installed presets are strictly append-only. Adding an identical preset is idempotent,
 * while replacing an existing preset ID with a different version or manifest is rejected.
 */
export function installPreset(
  installed: readonly InstalledPresetRecord[],
  input: WorldPreset,
): InstalledPresetRecord[] {
  const parsed = parseWorldPreset(input);
  const existing = installed.find(entry => entry.presetId === parsed.id);
  if (existing) {
    if (existing.version === parsed.version && isDeepStrictEqual(existing.manifest, parsed)) {
      return [...installed];
    }
    throw presetError(
      'WRITE_CONFLICT',
      'installedPresets',
      `Preset ${parsed.id} is already installed and cannot be replaced`,
    );
  }
  return [...installed, { presetId: parsed.id, version: parsed.version, manifest: parsed }];
}

export function assertInstalledPresetsPreserved(
  before: readonly InstalledPresetRecord[],
  after: readonly InstalledPresetRecord[],
): void {
  if (after.length < before.length) {
    throw presetError('INVALID_ARGUMENT', 'installedPresets', 'Installed presets cannot be removed');
  }
  const seenPresetIds = new Set<string>();
  for (let i = 0; i < after.length; i++) {
    const next = after[i];
    if (
      !next ||
      typeof next.presetId !== 'string' ||
      next.presetId.trim().length === 0 ||
      typeof next.version !== 'number' ||
      !Number.isSafeInteger(next.version) ||
      next.version < 1
    ) {
      throw presetError('INVALID_ARGUMENT', 'installedPresets', 'Invalid installed preset record');
    }
    if (seenPresetIds.has(next.presetId)) {
      throw presetError('INVALID_ARGUMENT', 'installedPresets', `Duplicate presetId in installedPresets: ${next.presetId}`);
    }
    seenPresetIds.add(next.presetId);
    if (i < before.length) {
      const prev = before[i]!;
      if (
        prev.presetId !== next.presetId ||
        prev.version !== next.version ||
        !isDeepStrictEqual(prev.manifest, next.manifest)
      ) {
        throw presetError(
          'INVALID_ARGUMENT',
          'installedPresets',
          `Installed preset ${prev.presetId} cannot be removed or replaced`,
        );
      }
    }
  }
}

export function isBuiltinRawSubject(subject: OrganizationSubject): boolean {
  return subject.kind === 'role' && subject.id === BUILTIN_RAW_ROLE_ID;
}

/** Enforce built-in RAW identity invariants across updates, archives, and revision restores. */
export function assertBuiltinRawIntact(state: OrganizationObject, worldId: string): void {
  if (!isBuiltinRawSubject(state.subject)) return;
  if (state.archived) {
    throw presetError('INVALID_ARGUMENT', 'params.subject', 'Built-in RAW role cannot be archived');
  }
  if (state.values.displayName !== BUILTIN_RAW_DISPLAY_NAME) {
    throw presetError('INVALID_ARGUMENT', 'params.changes.displayName', 'Built-in RAW displayName cannot be changed');
  }
  const scope = state.values.executionScope;
  if (!scope || scope.scope !== 'world' || scope.worldId !== worldId || 'scopeId' in scope && scope.scopeId !== undefined) {
    throw presetError('INVALID_ARGUMENT', 'params.changes.executionScope', 'Built-in RAW executionScope must remain world');
  }
  if (state.values.permissionTags?.some(tag => /private/i.test(tag))) {
    throw presetError(
      'INVALID_ARGUMENT',
      'params.changes.permissionTags',
      'Built-in RAW cannot receive private-data permissions',
    );
  }
}

export function readInstalledPresets(tx: OrganizationReader): readonly InstalledPresetRecord[] {
  const list = tx.readRow(organizationRef({ kind: 'world', id: tx.world.worldId }))?.value.installedPresets;
  return Array.isArray(list) ? list as InstalledPresetRecord[] : [];
}

function isRowArchived(value: Record<string, unknown>): boolean {
  const org = value.organization as OrganizationObject | undefined;
  return org?.archived === true || value.archived === true;
}

export function canNodeCarryExecutionScope(
  installed: readonly InstalledPresetRecord[],
  presetId: string,
  nodeKind: string,
): boolean {
  const preset = installed.find(entry => entry.presetId === presetId)?.manifest;
  return !!preset && (preset.budgetNodeKinds.includes(nodeKind) || preset.credentialNodeKinds.includes(nodeKind));
}

export function canCarryBudgetLimit(
  installed: readonly InstalledPresetRecord[],
  target: { kind: 'world' } | { kind: 'node'; presetId: string; nodeKind: string },
): boolean {
  if (target.kind === 'world') return true;
  return !!installed.find(entry => entry.presetId === target.presetId)?.manifest.budgetNodeKinds.includes(target.nodeKind);
}

export function canCarryCredentialGrant(
  installed: readonly InstalledPresetRecord[],
  target: { kind: 'world' } | { kind: 'node'; presetId: string; nodeKind: string },
): boolean {
  if (target.kind === 'world') return installed.some(entry => entry.manifest.credentialRoot === 'world');
  return !!installed.find(entry => entry.presetId === target.presetId)?.manifest.credentialNodeKinds.includes(target.nodeKind);
}

export function readNodeScopeCapabilities(tx: OrganizationReader, nodeId: string) {
  const row = tx.readRow(organizationRef({ kind: 'node', id: nodeId }));
  if (!row) return undefined;
  const archived = isRowArchived(row.value);
  const { presetId, nodeKind } = row.value;
  if (typeof presetId !== 'string' || typeof nodeKind !== 'string') return undefined;
  const installed = readInstalledPresets(tx);
  return {
    nodeId,
    archived,
    presetId,
    nodeKind,
    canCarryExecutionScope: !archived && canNodeCarryExecutionScope(installed, presetId, nodeKind),
    canCarryBudget: !archived && canCarryBudgetLimit(installed, { kind: 'node', presetId, nodeKind }),
    canCarryCredential: !archived && canCarryCredentialGrant(installed, { kind: 'node', presetId, nodeKind }),
  };
}

function validateMemberScope(
  tx: OrganizationReader,
  installed: readonly InstalledPresetRecord[],
  input: CreateMemberInput,
): { selfScopedNode: boolean; scopePresetId?: string } {
  const { executionScope } = input;
  const selfScopedNode =
    input.kind === 'node' &&
    executionScope.scope === 'node' &&
    executionScope.scopeId === input.id;
  if (executionScope.worldId !== tx.world.worldId) {
    throw presetError('INVALID_ARGUMENT', 'params.executionScope.worldId', 'Execution scope worldId mismatch');
  }
  if (executionScope.scope === 'world') {
    if (executionScope.scopeId !== undefined) {
      throw presetError('INVALID_ARGUMENT', 'params.executionScope', 'World scope must omit scopeId');
    }
    return { selfScopedNode: false };
  }
  if (executionScope.scope !== 'node') {
    throw presetError('INVALID_ARGUMENT', 'params.executionScope.scope', 'Execution scope must be world or node');
  }
  if (selfScopedNode) return { selfScopedNode: true };
  if (typeof executionScope.scopeId !== 'string' || executionScope.scopeId.trim().length === 0) {
    throw presetError('INVALID_ARGUMENT', 'params.executionScope.scopeId', 'Node scope requires scopeId');
  }
  const scopeNode = tx.readRow(organizationRef({ kind: 'node', id: executionScope.scopeId }));
  if (!scopeNode) {
    throw presetError('INVALID_ARGUMENT', 'params.executionScope.scopeId', 'Unknown execution scope node');
  }
  if (isRowArchived(scopeNode.value)) {
    throw presetError('INVALID_ARGUMENT', 'params.executionScope.scopeId', 'Archived node cannot carry execution scope');
  }
  const nodePresetId = scopeNode.value.presetId;
  const nodeKind = scopeNode.value.nodeKind;
  if (
    typeof nodePresetId !== 'string' ||
    nodePresetId.trim().length === 0 ||
    typeof nodeKind !== 'string' ||
    nodeKind.trim().length === 0
  ) {
    throw presetError(
      'INVALID_ARGUMENT',
      'params.executionScope.scopeId',
      'Execution scope node is missing presetId or nodeKind',
    );
  }
  if (!canNodeCarryExecutionScope(installed, nodePresetId, nodeKind)) {
    throw presetError('INVALID_ARGUMENT', 'params.executionScope.scopeId', 'Node kind cannot carry execution scope');
  }
  return { selfScopedNode: false, scopePresetId: nodePresetId };
}

function selectMemberPreset(
  installed: readonly InstalledPresetRecord[],
  explicitPresetId: string | undefined,
  scopePresetId: string | undefined,
  predicate?: (preset: InstalledPresetRecord) => boolean,
): InstalledPresetRecord | undefined {
  if (explicitPresetId !== undefined) {
    const match = installed.find(entry => entry.presetId === explicitPresetId);
    if (!match) {
      throw presetError('INVALID_ARGUMENT', 'params.presetId', `Preset ${explicitPresetId} is not installed`);
    }
    return match;
  }
  if (predicate) {
    return (
      (scopePresetId ? installed.find(entry => entry.presetId === scopePresetId && predicate(entry)) : undefined) ??
      installed.find(predicate)
    );
  }
  const fallbackId = scopePresetId ?? installed[0]!.presetId;
  return installed.find(entry => entry.presetId === fallbackId);
}

/**
 * Stamp preset or custom source provenance on a newly created non-builtin node or role
 * without requiring the caller to supply a preset version.
 */
export function stampCreatedMember(tx: OrganizationReader, input: CreateMemberInput): StampedMember {
  requireNonEmptyString(input.id, 'params.id');
  requireNonEmptyString(input.displayName, 'params.displayName');
  optionalString(input.responsibility, 'params.responsibility');
  if (input.kind === 'node') {
    if (input.presetRoleKey !== undefined) {
      throw presetError('INVALID_ARGUMENT', 'params.presetRoleKey', 'presetRoleKey is only allowed for kind="role"');
    }
    if (input.permissionTags !== undefined) {
      throw presetError('INVALID_ARGUMENT', 'params.permissionTags', 'permissionTags is only allowed for kind="role"');
    }
    if (input.defaultRoot !== undefined) {
      throw presetError('INVALID_ARGUMENT', 'params.defaultRoot', 'defaultRoot is only allowed for kind="role"');
    }
    if ('selection' in input && (input as { selection?: unknown }).selection !== undefined) {
      throw presetError('INVALID_ARGUMENT', 'params.selection', 'selection is only allowed for kind="role"');
    }
  } else {
    if (input.nodeKind !== undefined) {
      throw presetError('INVALID_ARGUMENT', 'params.nodeKind', 'nodeKind is only allowed for kind="node"');
    }
    if (input.roots !== undefined) {
      throw presetError('INVALID_ARGUMENT', 'params.roots', 'roots is only allowed for kind="node"');
    }
  }
  if (input.presetId !== undefined) requireNonEmptyString(input.presetId, 'params.presetId');
  if (input.nodeKind !== undefined) requireNonEmptyString(input.nodeKind, 'params.nodeKind');
  if (input.presetRoleKey !== undefined) requireNonEmptyString(input.presetRoleKey, 'params.presetRoleKey');
  if (input.kind === 'node' && input.id === 'world') {
    throw presetError('INVALID_ARGUMENT', 'params.id', 'Node id cannot be "world"');
  }
  if (input.kind === 'role' && input.id === BUILTIN_RAW_ROLE_ID) {
    throw presetError('INVALID_ARGUMENT', 'params.id', 'Built-in RAW role already exists');
  }

  const installed = readInstalledPresets(tx);
  if (installed.length === 0) {
    throw presetError('NOT_FOUND', 'organization.world', 'World has no installed presets');
  }
  const subject: OrganizationSubject = { kind: input.kind, id: input.id };
  if (tx.readRow(organizationRef(subject))) {
    throw presetError('WRITE_CONFLICT', 'params.id', `Organization object ${input.id} already exists`);
  }

  const { selfScopedNode, scopePresetId } = validateMemberScope(tx, installed, input);

  if (input.kind === 'node') {
    const hasCarrierKind = (entry: InstalledPresetRecord) =>
      entry.manifest.budgetNodeKinds.length > 0 || entry.manifest.credentialNodeKinds.length > 0;
    const sourcePreset = input.nodeKind !== undefined
      ? selectMemberPreset(
          installed,
          input.presetId,
          scopePresetId,
          entry => entry.manifest.nodeKinds.includes(input.nodeKind!),
        )
      : (selfScopedNode
          ? selectMemberPreset(installed, input.presetId, scopePresetId, hasCarrierKind)
          : undefined) ??
        selectMemberPreset(
          installed,
          input.presetId,
          scopePresetId,
          entry => entry.manifest.nodeKinds.length > 0,
        );
    const nodeKind =
      input.nodeKind ??
      sourcePreset?.manifest.budgetNodeKinds[0] ??
      sourcePreset?.manifest.credentialNodeKinds[0] ??
      sourcePreset?.manifest.nodeKinds[0];
    if (!sourcePreset || !nodeKind || !sourcePreset.manifest.nodeKinds.includes(nodeKind)) {
      throw presetError('INVALID_ARGUMENT', 'params.nodeKind', 'Undeclared node kind for installed presets');
    }
    if (selfScopedNode && !canNodeCarryExecutionScope(installed, sourcePreset.presetId, nodeKind)) {
      throw presetError('INVALID_ARGUMENT', 'params.executionScope.scopeId', 'Node kind cannot carry execution scope');
    }
    const provenance: Extract<NodeProvenance, { origin: 'custom' }> = {
      kind: 'node',
      nodeId: input.id,
      origin: 'custom',
      presetId: sourcePreset.presetId,
      presetVersion: sourcePreset.version,
      nodeKind,
    };
    const built = buildNodeRow(tx.world, input.id, input.displayName, input.executionScope, provenance, {
      ...(input.responsibility !== undefined && { responsibility: input.responsibility }),
      ...(input.roots !== undefined && { roots: input.roots }),
    });
    return { subject, provenance, organization: built.organization, row: built.row };
  }

  const inputPermissionTags = input.permissionTags
    ? parsePermissionTags(input.permissionTags, 'params.permissionTags')
    : undefined;
  if (input.presetRoleKey !== undefined) {
    const matching = selectMemberPreset(
      installed,
      input.presetId,
      scopePresetId,
      entry => entry.manifest.roles.some(role => role.key === input.presetRoleKey),
    );
    const roleDef = matching?.manifest.roles.find(role => role.key === input.presetRoleKey);
    if (!matching || !roleDef) {
      throw presetError('INVALID_ARGUMENT', 'params.presetRoleKey', `Unknown preset role key: ${input.presetRoleKey}`);
    }
    const provenance: Extract<RoleProvenance, { origin: 'preset' }> = {
      kind: 'role',
      roleId: input.id,
      origin: 'preset',
      presetId: matching.presetId,
      presetVersion: matching.version,
      roleKey: roleDef.key,
    };
    const responsibility = input.responsibility ?? roleDef.responsibility;
    const permissionTags = inputPermissionTags ?? roleDef.permissionTags;
    const settings = buildPresetRoleSettings(roleDef);
    const built = buildRoleRow(tx.world, input.id, input.displayName, input.executionScope, provenance, {
      ...(responsibility !== undefined && { responsibility }),
      ...(permissionTags !== undefined && { permissionTags }),
      ...(input.defaultRoot !== undefined && { defaultRoot: input.defaultRoot }),
      ...(settings !== undefined && { settings }),
    });
    return { subject, provenance, organization: built.organization, row: built.row };
  }

  const sourcePreset = selectMemberPreset(installed, input.presetId, scopePresetId)!;
  const provenance: Extract<RoleProvenance, { origin: 'custom' }> = {
    kind: 'role',
    roleId: input.id,
    origin: 'custom',
    presetId: sourcePreset.presetId,
    presetVersion: sourcePreset.version,
  };
  const built = buildRoleRow(tx.world, input.id, input.displayName, input.executionScope, provenance, {
    ...(input.responsibility !== undefined && { responsibility: input.responsibility }),
    ...(inputPermissionTags !== undefined && { permissionTags: inputPermissionTags }),
    ...(input.defaultRoot !== undefined && { defaultRoot: input.defaultRoot }),
  });
  return { subject, provenance, organization: built.organization, row: built.row };
}

export function toContractProvenance(provenance: ObjectProvenance): ContractObjectProvenance {
  if (provenance.kind === 'world') {
    return {
      kind: 'world',
      worldId: provenance.worldId,
      builtinRawRoleId: provenance.builtinRawRoleId,
      installedPresets: provenance.installedPresets.map(entry => ({
        presetId: entry.presetId,
        version: entry.version,
      })),
    };
  }
  return provenance;
}

/** Read preset/builtin/custom provenance directly from organization state without mail or transport rows. */
export function readPresetProvenance(
  tx: OrganizationReader,
  subject: OrganizationSubject,
): ObjectProvenance | undefined {
  if (subject.kind === 'world' && subject.id !== tx.world.worldId) return undefined;
  const value = tx.readRow(organizationRef(subject))?.value;
  if (!value) return undefined;
  if (subject.kind === 'world') {
    const installed = Array.isArray(value.installedPresets)
      ? (value.installedPresets as InstalledPresetRecord[]).map(entry => ({
          presetId: entry.presetId,
          version: entry.version,
        }))
      : [];
    return { kind: 'world', worldId: subject.id, builtinRawRoleId: BUILTIN_RAW_ROLE_ID, installedPresets: installed };
  }
  if (subject.kind === 'node') {
    const { presetId, presetVersion, nodeKind, nodeKey } = value;
    if (typeof presetId !== 'string' || typeof presetVersion !== 'number' || typeof nodeKind !== 'string') {
      return undefined;
    }
    return typeof nodeKey === 'string'
      ? { kind: 'node', nodeId: subject.id, origin: 'preset', presetId, presetVersion, nodeKind, nodeKey }
      : { kind: 'node', nodeId: subject.id, origin: 'custom', presetId, presetVersion, nodeKind };
  }
  if (subject.id === BUILTIN_RAW_ROLE_ID && value.builtin === true) {
    const overlay = value.rawOverlay;
    const rawOverlay =
      isRecord(overlay) &&
      typeof overlay.presetId === 'string' &&
      typeof overlay.presetVersion === 'number' &&
      typeof overlay.prompt === 'string'
        ? {
            origin: 'preset' as const,
            presetId: overlay.presetId,
            presetVersion: overlay.presetVersion,
            prompt: overlay.prompt,
          }
        : undefined;
    return {
      kind: 'role',
      roleId: BUILTIN_RAW_ROLE_ID,
      origin: 'builtin',
      owner: 'world',
      ...(rawOverlay !== undefined && { rawOverlay }),
    };
  }
  const source = value.origin === 'custom' && isRecord(value.source) ? value.source : value;
  const { presetId, presetVersion } = source;
  if (typeof presetId !== 'string' || typeof presetVersion !== 'number') return undefined;
  if (value.origin === 'custom') {
    return { kind: 'role', roleId: subject.id, origin: 'custom', presetId, presetVersion };
  }
  const roleKey = typeof value.key === 'string' ? value.key : undefined;
  return roleKey !== undefined
    ? { kind: 'role', roleId: subject.id, origin: 'preset', presetId, presetVersion, roleKey }
    : undefined;
}

export function readWorldRelationsProvenance(tx: OrganizationReader): RelationProvenance[] {
  const row = tx.readRow(organizationRef({ kind: 'world', id: tx.world.worldId }));
  if (!row) return [];
  const relations =
    (row.value.organization as { values?: { relations?: OrganizationRelation[] } } | undefined)?.values?.relations ?? [];
  const result: RelationProvenance[] = [];
  for (const relation of relations) {
    const source = tx.readRow({ domain: 'organization.relation', id: relation.relationId })?.value;
    if (source && typeof source.presetId === 'string' && typeof source.presetVersion === 'number') {
      const relationKey = typeof source.key === 'string' ? source.key : undefined;
      result.push({
        relation,
        origin: 'preset',
        presetId: source.presetId,
        presetVersion: source.presetVersion,
        ...(relationKey !== undefined && { relationKey }),
      });
    }
  }
  return result;
}

/** Published default preset producing a company-structured world (RAW + business/department + Leader/PM/Worker). */
export const defaultWorldPreset: ParsedWorldPreset = parseWorldPreset({
  id: 'default',
  version: 3,
  nodeKinds: ['business', 'department'],
  budgetNodeKinds: ['business'],
  credentialNodeKinds: ['business'],
  nodes: [
    {
      key: 'business',
      nodeKind: 'business',
      displayName: '默认业务',
      responsibility: '承载业务的独立工作目录、预算与凭据范围。',
      executionScope: { kind: 'node', nodeKey: 'business' },
    },
  ],
  rawOverlay: {
    contextHint:
      '关注这个世界的整体目标和各项业务的进展摘要。要帮手时用 assignments_delegate 派 Worker：一次调用就派出去，老板看得见、能插话，做完会叫醒你；通常不推荐使用厂商原生子代理。派出的临时 Worker 交货后不再需要，就用 occupancy_close 收回。给其他岗位（包括叫醒你的岗位）传结果，用 conversation_send 写明收件人；在群里发言用 conversation_send 的 kind=post。回老板的话：第一句先说结论，办到哪了、要老板做什么。用大白话，不写文件路径、行号、代码里的名字、内部状态名和编号，老板要看再给。多件事分点，每段不超过四句，长的加小标题。Worker 或子代理交回的技术笔记，先消化，再用自己的话转述，不原样转。',
  },
  roles: [
    {
      key: 'leader',
      displayName: 'Leader',
      executionScope: { kind: 'node', nodeKey: 'business' },
      terminal: false,
      responsibility: '对本业务的结果负责，把需求交给相应部门，汇总进展。',
      contextHint:
        '围绕本业务的目标和材料工作，按需查部门的原始记录。要帮手时用 assignments_delegate 派 Worker：一次调用就派出去，老板看得见、能插话，做完会叫醒你；通常不推荐使用厂商原生子代理。派出的临时 Worker 交货后不再需要，就用 occupancy_close 收回。本轮回复只进你和老板的对话。给其他岗位（包括叫醒你的岗位）传结果，用 conversation_send 写明收件人；在群里发言用 conversation_send 的 kind=post。回老板的话：第一句先说结论，办到哪了、要老板做什么。用大白话，不写文件路径、行号、代码里的名字、内部状态名和编号，老板要看再给。多件事分点，每段不超过四句，长的加小标题。Worker 或子代理交回的技术笔记，先消化，再用自己的话转述，不原样转。',
      escalationHint:
        '老板的改动与业务需求有冲突时，可直接问老板。遇到不可逆动作前，建议先在聊天里向老板汇报做了什么、为什么这样做、测试结果和风险。',
    },
    {
      key: 'pm',
      displayName: 'PM',
      executionScope: { kind: 'node', nodeKey: 'business' },
      terminal: false,
      responsibility: '组织本部门的执行工作，向 Worker 交代任务并判断交货。',
      contextHint:
        '关注本部门承担的任务与交付材料。要帮手时用 assignments_delegate 派 Worker：一次调用就派出去，老板看得见、能插话，做完会叫醒你；通常不推荐使用厂商原生子代理。派出的临时 Worker 交货后不再需要，就用 occupancy_close 收回。本轮回复只进你和老板的对话。给其他岗位（包括叫醒你的岗位）传结果，用 conversation_send 写明收件人；在群里发言用 conversation_send 的 kind=post。回老板的话：第一句先说结论，办到哪了、要老板做什么。用大白话，不写文件路径、行号、代码里的名字、内部状态名和编号，老板要看再给。多件事分点，每段不超过四句，长的加小标题。Worker 或子代理交回的技术笔记，先消化，再用自己的话转述，不原样转。',
      escalationHint:
        '遇到需求冲突，可向交办或协调方核对。遇到不可逆动作前，建议先在聊天里向老板汇报做了什么、为什么这样做、测试结果和风险。',
    },
    {
      key: 'worker',
      displayName: 'Worker',
      executionScope: { kind: 'node', nodeKey: 'business' },
      terminal: true,
      responsibility: '自己执行领到的工作，把成果交回交办岗位。',
      contextHint:
        '围绕手头的任务和交付材料工作。本预设中 Worker 是执行末端。优先亲自执行，通常不推荐使用厂商原生子代理。需要使用时，结果仍由你交回交办岗位。派给你的单如果已替你领好，直接开工；做完用 assignments_deliver 交回，assignmentId 是派单信的 causeId。本轮回复只进你和老板的对话。给其他岗位（包括叫醒你的岗位）传结果，用 conversation_send 写明收件人；在群里发言用 conversation_send 的 kind=post。回老板的话：第一句先说结论，办到哪了、要老板做什么。用大白话，不写文件路径、行号、代码里的名字、内部状态名和编号，老板要看再给。多件事分点，每段不超过四句，长的加小标题。Worker 或子代理交回的技术笔记，先消化，再用自己的话转述，不原样转。',
      escalationHint:
        '需要澄清任务时，可联系交办岗位。遇到不可逆动作前，建议先在聊天里向老板汇报做了什么、为什么这样做、测试结果和风险。',
    },
  ],
  relations: [
    {
      kind: 'link',
      from: { kind: 'role', key: BUILTIN_RAW_ROLE_ID },
      to: { kind: 'role', key: 'leader' },
      responsibility: '协调业务目标与进展汇报',
    },
    {
      kind: 'link',
      from: { kind: 'role', key: 'leader' },
      to: { kind: 'role', key: 'pm' },
      responsibility: '分解业务需求并组织交付',
    },
    {
      kind: 'link',
      from: { kind: 'role', key: 'pm' },
      to: { kind: 'role', key: 'worker' },
      responsibility: '执行具体任务并提交成果',
    },
  ],
});

export const publishedWorldPresets: readonly ParsedWorldPreset[] = [defaultWorldPreset];

export function resolvePublishedWorldPreset(presetId: string): ParsedWorldPreset {
  const preset = publishedWorldPresets.find(candidate => candidate.id === presetId);
  if (!preset) {
    throw presetError('NOT_FOUND', 'params.presetId', `Published world preset not found: ${presetId}`);
  }
  return preset;
}

type LoadedPresetDirectory = {
  worldText: string;
  rawOverlayText?: string;
  roleTexts: Map<string, string>;
  preset: ParsedWorldPreset;
};

function readPresetJsonFile(path: string, location: string): { text: string; value: Record<string, unknown> } {
  if (!existsSync(path)) {
    throw presetError('NOT_FOUND', location, `Missing preset manifest file: ${path}`);
  }
  const text = readFileSync(path, 'utf8');
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed)) {
    throw presetError('INVALID_ARGUMENT', location, `Preset file must contain a JSON object: ${path}`);
  }
  return { text, value: parsed };
}

function readWorldPresetDirectoryFiles(directory: string, presetId: string): LoadedPresetDirectory {
  const presetDir = join(directory, presetId);
  const { text: worldText, value: rawWorld } = readPresetJsonFile(join(presetDir, 'world.json'), 'preset');
  assertAllowedKeys(
    rawWorld,
    [
      'id',
      'version',
      'nodeKinds',
      'budgetNodeKinds',
      'credentialNodeKinds',
      'credentialRoot',
      'nodes',
      'roles',
      'relations',
      'rawOverlay',
    ],
    'preset',
  );
  if (!Array.isArray(rawWorld.roles)) {
    throw presetError('INVALID_ARGUMENT', 'preset.roles', 'roles in directory world.json must be an array of role keys');
  }

  const seenRoleKeys = new Set<string>();
  const roles: unknown[] = [];
  const roleTexts = new Map<string, string>();
  for (let i = 0; i < rawWorld.roles.length; i++) {
    const entry = rawWorld.roles[i];
    if (typeof entry !== 'string') {
      throw presetError(
        'INVALID_ARGUMENT',
        `preset.roles[${i}]`,
        'Directory world.json must list role keys only and load role definitions from roles/<key>.json',
      );
    }
    const roleKey = requireNonEmptyString(entry, `preset.roles[${i}]`);
    if (roleKey === BUILTIN_RAW_ROLE_ID) {
      throw presetError('INVALID_ARGUMENT', `preset.roles[${i}]`, 'Built-in role key "raw" cannot be listed in preset.roles');
    }
    if (seenRoleKeys.has(roleKey)) {
      throw presetError('INVALID_ARGUMENT', `preset.roles[${i}]`, `Duplicate role key: ${roleKey}`);
    }
    seenRoleKeys.add(roleKey);
    const { text: roleText, value: roleDoc } = readPresetJsonFile(
      join(presetDir, 'roles', `${roleKey}.json`),
      `preset.roles[${i}]`,
    );
    if (roleDoc.key !== roleKey) {
      throw presetError(
        'INVALID_ARGUMENT',
        `preset.roles[${i}].key`,
        `Role file roles/${roleKey}.json declares mismatched key ${String(roleDoc.key)}`,
      );
    }
    roleTexts.set(roleKey, roleText);
    roles.push(roleDoc);
  }

  let rawOverlay: unknown;
  let rawOverlayText: string | undefined;
  if (rawWorld.rawOverlay !== undefined) {
    if (typeof rawWorld.rawOverlay !== 'boolean') {
      throw presetError(
        'INVALID_ARGUMENT',
        'preset.rawOverlay',
        'Directory world.json must declare rawOverlay as boolean and load text from roles/raw.json',
      );
    }
    if (rawWorld.rawOverlay) {
      const { text, value: rawDoc } = readPresetJsonFile(
        join(presetDir, 'roles', `${BUILTIN_RAW_ROLE_ID}.json`),
        'preset.rawOverlay',
      );
      assertAllowedKeys(rawDoc, ['key', 'rawOverlay'], 'preset.rawOverlay');
      if (rawDoc.key !== BUILTIN_RAW_ROLE_ID) {
        throw presetError('INVALID_ARGUMENT', 'preset.rawOverlay.key', 'roles/raw.json must declare key "raw"');
      }
      if (rawDoc.rawOverlay === undefined) {
        throw presetError('INVALID_ARGUMENT', 'preset.rawOverlay', 'roles/raw.json must define rawOverlay');
      }
      rawOverlayText = text;
      rawOverlay = rawDoc.rawOverlay;
    }
  }

  const { rawOverlay: _declaredRawOverlay, ...worldStructure } = rawWorld;
  const preset = parseWorldPreset({
    ...worldStructure,
    roles,
    ...(rawOverlay !== undefined && { rawOverlay }),
  });
  if (preset.id !== presetId) {
    throw presetError('INVALID_ARGUMENT', 'preset.id', `Preset directory ${presetId} contains mismatched id ${preset.id}`);
  }
  return { worldText, ...(rawOverlayText !== undefined && { rawOverlayText }), roleTexts, preset };
}

/** Load one WorldPreset manifest from `<directory>/<presetId>/world.json` and declared `roles/*.json` files. */
export function loadWorldPresetDirectory(directory: string, presetId = 'default'): ParsedWorldPreset {
  return readWorldPresetDirectoryFiles(directory, presetId).preset;
}

/** Return serialized configuration bytes for an installed preset manifest or one of its named roles. */
export function presetConfigDocument(
  directory: string,
  ownerId: string,
  version: string,
  roleKey?: string,
): string | undefined {
  const worldPath = join(directory, ownerId, 'world.json');
  if (!existsSync(worldPath)) return undefined;
  const loaded = readWorldPresetDirectoryFiles(directory, ownerId);
  if (String(loaded.preset.version) !== version) return undefined;
  if (roleKey === undefined) return loaded.worldText;
  if (roleKey === BUILTIN_RAW_ROLE_ID) return loaded.rawOverlayText;
  return loaded.roleTexts.get(roleKey);
}
