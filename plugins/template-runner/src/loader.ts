import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ConstraintOp, PluginManifest } from '@rawdesk/extensions/plugin-api';
import { joinNonEmptyPromptParts, parseRoleMarkdown } from './frontmatter.js';
import {
  TemplateValidationError,
  type ConstraintDirection,
  type LoadedTemplate,
  type TemplateConstraintRule,
  type TemplateEndpoint,
  type TemplateNodeDef,
  type TemplateNodeKindDef,
  type TemplateRelationDef,
  type TemplateRoleDef,
} from './types.js';

const RUNNER_CAPABILITY = 'template-runner@1';
const VALID_OPS = new Set<ConstraintOp>([
  'delegate',
  'spawnWorker',
  'send',
  'createMember',
  'link',
  'unlink',
  'archive',
]);
const VALID_DIRECTIONS = new Set<ConstraintDirection>([
  'down',
  'up',
  'adjacent',
  'sameLevel',
  'any',
  'none',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  file: string,
  prefix: string,
) {
  const set = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!set.has(key)) {
      const loc = prefix ? `${prefix}.${key}` : key;
      throw new TemplateValidationError(file, loc, `不支持的字段 ${key}`);
    }
  }
}

function requireNonEmptyString(value: unknown, file: string, location: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TemplateValidationError(file, location, '必须是非空字符串');
  }
  return value;
}

function optionalString(value: unknown, file: string, location: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new TemplateValidationError(file, location, '必须是字符串');
  }
  return value;
}

function optionalBoolean(value: unknown, file: string, location: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new TemplateValidationError(file, location, '必须是布尔值');
  }
  return value;
}

function parseUniqueStringArray(value: unknown, file: string, location: string): string[] {
  if (!Array.isArray(value)) {
    throw new TemplateValidationError(file, location, '必须是字符串数组');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = requireNonEmptyString(value[i], file, `${location}[${i}]`);
    if (seen.has(item)) {
      throw new TemplateValidationError(file, `${location}[${i}]`, `存在重复项: ${item}`);
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function readJsonObject(dir: string, file: string): Record<string, unknown> {
  const fullPath = join(dir, file);
  if (!existsSync(fullPath)) {
    throw new TemplateValidationError(file, 'file', `缺少必需文件 ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch (error) {
    throw new TemplateValidationError(file, 'json', `JSON 解析失败: ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) {
    throw new TemplateValidationError(file, 'root', '文件内容必须是 JSON 对象');
  }
  return parsed;
}

function parsePluginManifest(dir: string): PluginManifest {
  const file = 'plugin.json';
  const raw = readJsonObject(dir, file);
  assertAllowedKeys(
    raw,
    ['id', 'version', 'name', 'description', 'kind', 'entry', 'provides', 'requires'],
    file,
    '',
  );
  const id = requireNonEmptyString(raw.id, file, 'id');
  const version = requireNonEmptyString(raw.version, file, 'version');
  const name = requireNonEmptyString(raw.name, file, 'name');
  const description = requireNonEmptyString(raw.description, file, 'description');
  if (raw.kind !== 'template') {
    throw new TemplateValidationError(file, 'kind', '模板插件的 kind 必须为 "template"');
  }
  if (raw.entry !== undefined) {
    throw new TemplateValidationError(file, 'entry', '只写文件的模板插件不能声明 entry');
  }
  if (raw.provides !== undefined) {
    throw new TemplateValidationError(file, 'provides', '只写文件的模板插件不能声明 provides');
  }
  const requires = parseUniqueStringArray(raw.requires, file, 'requires');
  if (!requires.includes(RUNNER_CAPABILITY)) {
    throw new TemplateValidationError(file, 'requires', `必须包含 "${RUNNER_CAPABILITY}"`);
  }
  return { id, version, name, description, kind: 'template', requires };
}

function parseNodeKinds(raw: unknown): Record<string, TemplateNodeKindDef> {
  const file = 'template.json';
  if (!isRecord(raw)) {
    throw new TemplateValidationError(file, 'nodeKinds', 'nodeKinds 必须是对象');
  }
  const out: Record<string, TemplateNodeKindDef> = {};
  for (const [kindKey, def] of Object.entries(raw)) {
    const loc = `nodeKinds.${kindKey}`;
    if (!kindKey.trim()) {
      throw new TemplateValidationError(file, 'nodeKinds', '节点种类名不能为空');
    }
    if (!isRecord(def)) {
      throw new TemplateValidationError(file, loc, '节点种类定义必须是对象');
    }
    assertAllowedKeys(def, ['displayName', 'carriesBudget', 'carriesCredentials'], file, loc);
    const displayName = optionalString(def.displayName, file, `${loc}.displayName`);
    if (displayName !== undefined && displayName.trim().length === 0) {
      throw new TemplateValidationError(file, `${loc}.displayName`, '节点种类显示名不能为空');
    }
    if (typeof def.carriesBudget !== 'boolean') {
      throw new TemplateValidationError(file, `${loc}.carriesBudget`, 'carriesBudget 必须是布尔值');
    }
    if (typeof def.carriesCredentials !== 'boolean') {
      throw new TemplateValidationError(file, `${loc}.carriesCredentials`, 'carriesCredentials 必须是布尔值');
    }
    out[kindKey] = {
      ...(displayName !== undefined && { displayName }),
      carriesBudget: def.carriesBudget,
      carriesCredentials: def.carriesCredentials,
    };
  }
  return out;
}

function parseNodes(
  raw: unknown,
  nodeKinds: Record<string, TemplateNodeKindDef>,
): { nodes: TemplateNodeDef[]; nodeByKey: Map<string, TemplateNodeDef> } {
  const file = 'template.json';
  if (!Array.isArray(raw)) {
    throw new TemplateValidationError(file, 'nodes', 'nodes 必须是数组');
  }
  const isCarrier = (kind: string) => {
    const def = nodeKinds[kind];
    return !!def && (def.carriesBudget || def.carriesCredentials);
  };
  const nodeByKey = new Map<string, TemplateNodeDef>();
  const intermediate: Array<{
    key: string;
    kind: string;
    displayName: string;
    responsibility?: string;
    rules?: string;
    executionScope?: string;
  }> = [];

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `nodes[${i}]`;
    if (!isRecord(entry)) {
      throw new TemplateValidationError(file, loc, '节点项必须是对象');
    }
    assertAllowedKeys(entry, ['key', 'kind', 'displayName', 'responsibility', 'rules', 'executionScope'], file, loc);
    const key = requireNonEmptyString(entry.key, file, `${loc}.key`);
    if (key === 'world' || key === 'raw') {
      throw new TemplateValidationError(file, `${loc}.key`, `节点键名不能使用保留词 "${key}"`);
    }
    if (nodeByKey.has(key)) {
      throw new TemplateValidationError(file, `${loc}.key`, `重复的节点键名: ${key}`);
    }
    const kind = requireNonEmptyString(entry.kind, file, `${loc}.kind`);
    if (!Object.hasOwn(nodeKinds, kind)) {
      throw new TemplateValidationError(file, `${loc}.kind`, `未在 nodeKinds 中声明的节点种类: ${kind}`);
    }
    const displayName = requireNonEmptyString(entry.displayName, file, `${loc}.displayName`);
    const responsibility = optionalString(entry.responsibility, file, `${loc}.responsibility`);
    const rules = optionalString(entry.rules, file, `${loc}.rules`);
    const executionScope = entry.executionScope === undefined
      ? undefined
      : requireNonEmptyString(entry.executionScope, file, `${loc}.executionScope`);
    nodeByKey.set(key, { key, kind, displayName, executionScope: executionScope ?? key });
    intermediate.push({
      key,
      kind,
      displayName,
      ...(responsibility !== undefined && { responsibility }),
      ...(rules !== undefined && { rules }),
      ...(executionScope !== undefined && { executionScope }),
    });
  }

  const nodes: TemplateNodeDef[] = intermediate.map((item, i) => {
    const loc = `nodes[${i}].executionScope`;
    let resolvedScope = item.executionScope;
    if (resolvedScope === undefined) {
      if (!isCarrier(item.kind)) {
        throw new TemplateValidationError(file, loc, `非承载型节点 "${item.kind}" 必须显式指定 executionScope`);
      }
      resolvedScope = item.key;
    } else if (resolvedScope !== 'world') {
      const target = nodeByKey.get(resolvedScope);
      if (!target) {
        throw new TemplateValidationError(file, loc, `找不到 executionScope 指向的节点: ${resolvedScope}`);
      }
      if (!isCarrier(target.kind)) {
        throw new TemplateValidationError(file, loc, `节点 "${resolvedScope}"（种类 ${target.kind}）不承载预算或凭据，不能作为 executionScope`);
      }
    }
    const finalized: TemplateNodeDef = {
      key: item.key,
      kind: item.kind,
      displayName: item.displayName,
      ...(item.responsibility !== undefined && { responsibility: item.responsibility }),
      ...(item.rules !== undefined && { rules: item.rules }),
      executionScope: resolvedScope,
    };
    nodeByKey.set(item.key, finalized);
    return finalized;
  });

  // Detect cycles in cross-node executionScope references.
  for (let i = 0; i < nodes.length; i++) {
    const visited = new Set<string>();
    let cursor: TemplateNodeDef | undefined = nodes[i]!;
    while (cursor && cursor.executionScope !== 'world' && cursor.executionScope !== cursor.key) {
      if (visited.has(cursor.key)) {
        throw new TemplateValidationError(file, `nodes[${i}].executionScope`, `节点 executionScope 存在循环引用: ${cursor.key}`);
      }
      visited.add(cursor.key);
      cursor = nodeByKey.get(cursor.executionScope);
    }
  }

  return { nodes, nodeByKey };
}

function parseRoles(
  dir: string,
  rawRoles: unknown,
  nodeByKey: Map<string, TemplateNodeDef>,
  nodeKinds: Record<string, TemplateNodeKindDef>,
): { roles: TemplateRoleDef[]; roleKeys: Set<string> } {
  const roleKeysList = parseUniqueStringArray(rawRoles, 'template.json', 'roles');
  if (roleKeysList.length === 0) {
    throw new TemplateValidationError('template.json', 'roles', '模板至少需要声明一个岗位');
  }
  const roleKeys = new Set<string>();
  for (let i = 0; i < roleKeysList.length; i++) {
    const key = roleKeysList[i]!;
    if (key === 'raw') {
      throw new TemplateValidationError('template.json', `roles[${i}]`, '不能在模板 roles 中定义内置岗位 "raw"');
    }
    roleKeys.add(key);
  }

  const rolesDir = join(dir, 'roles');
  if (!existsSync(rolesDir) || !statSync(rolesDir).isDirectory()) {
    throw new TemplateValidationError('roles', 'directory', '缺少 roles/ 目录');
  }

  // Ensure there are no orphan role markdown files that don't match template.json.
  for (const entry of readdirSync(rolesDir)) {
    if (!entry.endsWith('.md')) continue;
    const keyFromFile = entry.slice(0, -'.md'.length);
    if (!roleKeys.has(keyFromFile)) {
      throw new TemplateValidationError(
        `roles/${entry}`,
        'roles',
        `岗位文件 roles/${entry} 未在 template.json 的 roles 中声明`,
      );
    }
  }

  const allowedRoleFields = [
    'key',
    'displayName',
    'responsibility',
    'executionScope',
    'terminal',
    'permissionTags',
    'soul',
    'defaultHelperRole',
    'contextHint',
    'escalationHint',
  ];

  const roles: TemplateRoleDef[] = [];
  for (let i = 0; i < roleKeysList.length; i++) {
    const roleKey = roleKeysList[i]!;
    const file = `roles/${roleKey}.md`;
    const fullPath = join(dir, file);
    if (!existsSync(fullPath)) {
      throw new TemplateValidationError('template.json', `roles[${i}]`, `缺少岗位文件 ${file}`);
    }
    const content = readFileSync(fullPath, 'utf8');
    const { frontmatter, body } = parseRoleMarkdown(content, file);
    assertAllowedKeys(frontmatter, allowedRoleFields, file, 'frontmatter');

    if (frontmatter.key !== undefined && frontmatter.key !== roleKey) {
      throw new TemplateValidationError(
        file,
        'frontmatter.key',
        `岗位文件中的 key (${String(frontmatter.key)}) 与文件名键名 "${roleKey}" 不一致`,
      );
    }
    const displayName = requireNonEmptyString(frontmatter.displayName, file, 'frontmatter.displayName');
    const responsibility = requireNonEmptyString(frontmatter.responsibility, file, 'frontmatter.responsibility');

    const executionScope = frontmatter.executionScope === undefined
      ? 'world'
      : requireNonEmptyString(frontmatter.executionScope, file, 'frontmatter.executionScope');
    if (executionScope !== 'world') {
      const targetNode = nodeByKey.get(executionScope);
      if (!targetNode) {
        throw new TemplateValidationError(
          file,
          'frontmatter.executionScope',
          `找不到 executionScope 指向的节点: ${executionScope}`,
        );
      }
      const kindDef = nodeKinds[targetNode.kind];
      if (!kindDef || (!kindDef.carriesBudget && !kindDef.carriesCredentials)) {
        throw new TemplateValidationError(
          file,
          'frontmatter.executionScope',
          `节点 "${executionScope}"（种类 ${targetNode.kind}）不承载预算或凭据，不能作为岗位执行范围`,
        );
      }
    }

    const terminal = optionalBoolean(frontmatter.terminal, file, 'frontmatter.terminal') ?? false;
    let permissionTags: string[] | undefined;
    if (frontmatter.permissionTags !== undefined) {
      permissionTags = parseUniqueStringArray(frontmatter.permissionTags, file, 'frontmatter.permissionTags');
      for (let j = 0; j < permissionTags.length; j++) {
        if (/private/i.test(permissionTags[j]!)) {
          throw new TemplateValidationError(
            file,
            `frontmatter.permissionTags[${j}]`,
            '模板不能授予老板私料相关权限标签',
          );
        }
      }
    }

    const soul = optionalString(frontmatter.soul, file, 'frontmatter.soul');
    const contextHint = optionalString(frontmatter.contextHint, file, 'frontmatter.contextHint');
    const escalationHint = optionalString(frontmatter.escalationHint, file, 'frontmatter.escalationHint');
    const defaultHelperRole = frontmatter.defaultHelperRole === undefined
      ? undefined
      : requireNonEmptyString(frontmatter.defaultHelperRole, file, 'frontmatter.defaultHelperRole');
    if (defaultHelperRole !== undefined && defaultHelperRole !== 'none' && !roleKeys.has(defaultHelperRole)) {
      throw new TemplateValidationError(
        file,
        'frontmatter.defaultHelperRole',
        `找不到默认帮手岗位: ${defaultHelperRole}`,
      );
    }

    const prompt = joinNonEmptyPromptParts([body, contextHint, escalationHint]);
    if (!prompt) {
      throw new TemplateValidationError(file, 'body', '岗位提示词正文不能为空');
    }

    roles.push({
      key: roleKey,
      displayName,
      responsibility,
      executionScope,
      terminal,
      ...(permissionTags !== undefined && { permissionTags }),
      ...(soul !== undefined && { soul }),
      ...(defaultHelperRole !== undefined && { defaultHelperRole }),
      prompt,
    });
  }

  return { roles, roleKeys };
}

function parseEndpoint(
  raw: unknown,
  nodeByKey: Map<string, TemplateNodeDef>,
  roleKeys: Set<string>,
  location: string,
): TemplateEndpoint {
  const file = 'template.json';
  if (!isRecord(raw)) {
    throw new TemplateValidationError(file, location, '端点必须是对象');
  }
  assertAllowedKeys(raw, ['kind', 'key'], file, location);
  if (raw.kind !== 'role' && raw.kind !== 'node') {
    throw new TemplateValidationError(file, `${location}.kind`, '端点 kind 必须是 "role" 或 "node"');
  }
  const key = requireNonEmptyString(raw.key, file, `${location}.key`);
  if (raw.kind === 'role') {
    if (key !== 'raw' && !roleKeys.has(key)) {
      throw new TemplateValidationError(file, `${location}.key`, `未知岗位键名: ${key}`);
    }
  } else if (!nodeByKey.has(key)) {
    throw new TemplateValidationError(file, `${location}.key`, `未知节点键名: ${key}`);
  }
  return { kind: raw.kind, key };
}

function assertNoHierarchyCycles(relations: readonly TemplateRelationDef[], hierarchyKinds: ReadonlySet<string>) {
  if (hierarchyKinds.size === 0) return;
  const adj = new Map<string, Array<{ to: string; edgeIndex: number }>>();
  for (let i = 0; i < relations.length; i++) {
    const rel = relations[i]!;
    if (!hierarchyKinds.has(rel.kind)) continue;
    const fromId = `${rel.from.kind}:${rel.from.key}`;
    const toId = `${rel.to.kind}:${rel.to.key}`;
    if (fromId === toId) {
      throw new TemplateValidationError('template.json', `relations[${i}]`, `上下级链接存在自环: ${fromId}`);
    }
    const list = adj.get(fromId) ?? [];
    list.push({ to: toId, edgeIndex: i });
    adj.set(fromId, list);
  }

  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const stack: string[] = [];

  function visit(node: string) {
    state.set(node, 1);
    stack.push(node);
    for (const edge of adj.get(node) ?? []) {
      const nextState = state.get(edge.to);
      if (nextState === 1) {
        const cycleStart = stack.indexOf(edge.to);
        const cycle = [...stack.slice(cycleStart), edge.to].join(' -> ');
        throw new TemplateValidationError(
          'template.json',
          `relations[${edge.edgeIndex}]`,
          `上下级链接成环: ${cycle}`,
        );
      }
      if (nextState === undefined) {
        visit(edge.to);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of adj.keys()) {
    if (state.get(node) === undefined) {
      visit(node);
    }
  }
}

function parseRelations(
  raw: unknown,
  nodeByKey: Map<string, TemplateNodeDef>,
  roleKeys: Set<string>,
  hierarchyKinds: ReadonlySet<string>,
): TemplateRelationDef[] {
  const file = 'template.json';
  if (!Array.isArray(raw)) {
    throw new TemplateValidationError(file, 'relations', 'relations 必须是数组');
  }
  const seenSignatures = new Set<string>();
  const relations: TemplateRelationDef[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `relations[${i}]`;
    if (!isRecord(entry)) {
      throw new TemplateValidationError(file, loc, '链接项必须是对象');
    }
    assertAllowedKeys(entry, ['kind', 'from', 'to', 'responsibility'], file, loc);
    const kind = requireNonEmptyString(entry.kind, file, `${loc}.kind`);
    const from = parseEndpoint(entry.from, nodeByKey, roleKeys, `${loc}.from`);
    const to = parseEndpoint(entry.to, nodeByKey, roleKeys, `${loc}.to`);
    const responsibility = optionalString(entry.responsibility, file, `${loc}.responsibility`);
    const signature = JSON.stringify([kind, from.kind, from.key, to.kind, to.key]);
    if (seenSignatures.has(signature)) {
      throw new TemplateValidationError(file, loc, '存在重复的链接定义');
    }
    seenSignatures.add(signature);
    relations.push({
      kind,
      from,
      to,
      ...(responsibility !== undefined && { responsibility }),
    });
  }
  assertNoHierarchyCycles(relations, hierarchyKinds);
  return relations;
}

function parseConstraints(raw: unknown): TemplateConstraintRule[] {
  const file = 'template.json';
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new TemplateValidationError(file, 'constraints', 'constraints 必须是数组');
  }
  const rules: TemplateConstraintRule[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `constraints[${i}]`;
    if (!isRecord(entry)) {
      throw new TemplateValidationError(file, loc, '约束规则必须是对象');
    }
    assertAllowedKeys(entry, ['ops', 'direction', 'allowRaw', 'reason'], file, loc);
    const rawOps = parseUniqueStringArray(entry.ops, file, `${loc}.ops`);
    if (rawOps.length === 0) {
      throw new TemplateValidationError(file, `${loc}.ops`, 'ops 至少包含一项操作');
    }
    for (let j = 0; j < rawOps.length; j++) {
      if (!VALID_OPS.has(rawOps[j] as ConstraintOp)) {
        throw new TemplateValidationError(file, `${loc}.ops[${j}]`, `不支持的操作类型: ${rawOps[j]}`);
      }
    }
    const direction = requireNonEmptyString(entry.direction, file, `${loc}.direction`);
    if (!VALID_DIRECTIONS.has(direction as ConstraintDirection)) {
      throw new TemplateValidationError(
        file,
        `${loc}.direction`,
        `不支持的方向约束 "${direction}"，可选值: down, up, adjacent, sameLevel, any, none`,
      );
    }
    const allowRaw = optionalBoolean(entry.allowRaw, file, `${loc}.allowRaw`) ?? false;
    let reason: string | undefined;
    if (entry.reason !== undefined) {
      reason = requireNonEmptyString(entry.reason, file, `${loc}.reason`);
    }
    rules.push({
      ops: rawOps as ConstraintOp[],
      direction: direction as ConstraintDirection,
      allowRaw,
      ...(reason !== undefined && { reason }),
    });
  }
  return rules;
}

/** Load and strictly validate a file-only template plugin directory. */
export function loadTemplate(dir: string): LoadedTemplate {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new TemplateValidationError('.', 'dir', `模板目录不存在或不是文件夹: ${dir}`);
  }
  const manifest = parsePluginManifest(dir);

  const readmePath = join(dir, 'README.md');
  if (!existsSync(readmePath)) {
    throw new TemplateValidationError('README.md', 'file', '缺少必需文件 README.md');
  }
  const readme = readFileSync(readmePath, 'utf8').trim();
  if (!readme) {
    throw new TemplateValidationError('README.md', 'content', 'README.md 不能为空');
  }

  const rawTemplate = readJsonObject(dir, 'template.json');
  assertAllowedKeys(
    rawTemplate,
    ['displayName', 'nodeKinds', 'nodes', 'roles', 'relations', 'hierarchyLinkKinds', 'defaultHelperRole', 'constraints'],
    'template.json',
    '',
  );
  const displayName = requireNonEmptyString(rawTemplate.displayName, 'template.json', 'displayName');
  const nodeKinds = parseNodeKinds(rawTemplate.nodeKinds);
  const { nodes, nodeByKey } = parseNodes(rawTemplate.nodes, nodeKinds);
  const { roles, roleKeys } = parseRoles(dir, rawTemplate.roles, nodeByKey, nodeKinds);

  const defaultHelperRole = rawTemplate.defaultHelperRole === undefined
    ? undefined
    : requireNonEmptyString(rawTemplate.defaultHelperRole, 'template.json', 'defaultHelperRole');
  if (defaultHelperRole !== undefined && !roleKeys.has(defaultHelperRole)) {
    throw new TemplateValidationError(
      'template.json',
      'defaultHelperRole',
      `默认帮手岗位 "${defaultHelperRole}" 未在 roles 中定义`,
    );
  }

  const hierarchyLinkKinds = rawTemplate.hierarchyLinkKinds === undefined
    ? []
    : parseUniqueStringArray(rawTemplate.hierarchyLinkKinds, 'template.json', 'hierarchyLinkKinds');
  const hierarchySet = new Set(hierarchyLinkKinds);

  const relations = parseRelations(rawTemplate.relations, nodeByKey, roleKeys, hierarchySet);
  const constraints = parseConstraints(rawTemplate.constraints);

  return {
    dir,
    manifest,
    readme,
    template: {
      displayName,
      nodeKinds,
      nodes,
      roles,
      relations,
      hierarchyLinkKinds,
      ...(defaultHelperRole !== undefined && { defaultHelperRole }),
      constraints,
    },
  };
}
