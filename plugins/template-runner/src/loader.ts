import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ConstraintOp, PluginManifest } from '@rawdesk/extensions/plugin-api';
import { parseRoleMarkdown } from './frontmatter.js';
import {
  TemplateValidationError,
  type ConstraintDirection,
  type LoadedTemplate,
  type TemplateConstraintRule,
  type TemplateHierarchyRule,
  type TemplateNodeKindDef,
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

function assertNoNodeParentCycles(nodeKinds: Record<string, TemplateNodeKindDef>) {
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const stack: string[] = [];

  function visit(kind: string) {
    state.set(kind, 1);
    stack.push(kind);
    for (const parent of nodeKinds[kind]!.parents) {
      if (parent === 'org') continue;
      const nextState = state.get(parent);
      if (nextState === 1) {
        const cycleStart = stack.indexOf(parent);
        const cycle = [...stack.slice(cycleStart), parent].join(' -> ');
        throw new TemplateValidationError(
          'template.json',
          `nodeKinds.${kind}.parents`,
          `层的挂法存在循环: ${cycle}`,
        );
      }
      if (nextState === undefined) {
        visit(parent);
      }
    }
    stack.pop();
    state.set(kind, 2);
  }

  for (const kind of Object.keys(nodeKinds)) {
    if (state.get(kind) === undefined) {
      visit(kind);
    }
  }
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
      throw new TemplateValidationError(file, 'nodeKinds', '层种类名不能为空');
    }
    if (kindKey === 'org') {
      throw new TemplateValidationError(file, loc, '层种类名不能使用保留词 "org"');
    }
    if (!isRecord(def)) {
      throw new TemplateValidationError(file, loc, '层种类定义必须是对象');
    }
    assertAllowedKeys(def, ['displayName', 'carriesBudget', 'carriesCredentials', 'parents'], file, loc);
    const displayName = optionalString(def.displayName, file, `${loc}.displayName`);
    if (displayName !== undefined && displayName.trim().length === 0) {
      throw new TemplateValidationError(file, `${loc}.displayName`, '层种类显示名不能为空');
    }
    if (typeof def.carriesBudget !== 'boolean') {
      throw new TemplateValidationError(file, `${loc}.carriesBudget`, 'carriesBudget 必须是布尔值');
    }
    if (typeof def.carriesCredentials !== 'boolean') {
      throw new TemplateValidationError(file, `${loc}.carriesCredentials`, 'carriesCredentials 必须是布尔值');
    }
    const parents = parseUniqueStringArray(def.parents, file, `${loc}.parents`);
    if (parents.length === 0) {
      throw new TemplateValidationError(file, `${loc}.parents`, 'parents 至少需要包含 "org" 或一个父层种类');
    }
    out[kindKey] = {
      ...(displayName !== undefined && { displayName }),
      carriesBudget: def.carriesBudget,
      carriesCredentials: def.carriesCredentials,
      parents,
    };
  }

  for (const [kindKey, def] of Object.entries(out)) {
    for (let i = 0; i < def.parents.length; i++) {
      const parent = def.parents[i]!;
      if (parent !== 'org' && !Object.hasOwn(out, parent)) {
        throw new TemplateValidationError(
          file,
          `nodeKinds.${kindKey}.parents[${i}]`,
          `未在 nodeKinds 中声明的父层种类: ${parent}`,
        );
      }
      if (parent === kindKey) {
        throw new TemplateValidationError(
          file,
          `nodeKinds.${kindKey}.parents[${i}]`,
          `层种类 "${kindKey}" 不能把自己设为父层（层的挂法存在循环）`,
        );
      }
    }
  }

  assertNoNodeParentCycles(out);
  return out;
}

function parseRoleKinds(
  dir: string,
  rawRoleKinds: unknown,
  nodeKinds: Record<string, TemplateNodeKindDef>,
): { roleKinds: TemplateRoleDef[]; roleKeys: Set<string> } {
  const roleKeysList = parseUniqueStringArray(rawRoleKinds, 'template.json', 'roleKinds');
  if (roleKeysList.length === 0) {
    throw new TemplateValidationError('template.json', 'roleKinds', '模板至少需要声明一个岗位种类');
  }
  const roleKeys = new Set<string>();
  for (let i = 0; i < roleKeysList.length; i++) {
    const key = roleKeysList[i]!;
    if (key === 'raw') {
      throw new TemplateValidationError('template.json', `roleKinds[${i}]`, '不能在模板 roleKinds 中定义内置岗位 "raw"');
    }
    roleKeys.add(key);
  }

  const rolesDir = join(dir, 'roles');
  if (!existsSync(rolesDir) || !statSync(rolesDir).isDirectory()) {
    throw new TemplateValidationError('roles', 'directory', '缺少 roles/ 目录');
  }

  for (const entry of readdirSync(rolesDir)) {
    if (!entry.endsWith('.md')) continue;
    const keyFromFile = entry.slice(0, -'.md'.length);
    if (!roleKeys.has(keyFromFile)) {
      throw new TemplateValidationError(
        `roles/${entry}`,
        'roleKinds',
        `岗位文件 roles/${entry} 未在 template.json 的 roleKinds 中声明`,
      );
    }
  }

  const allowedRoleFields = [
    'displayName',
    'responsibility',
    'placedIn',
    'terminal',
    'permissionTags',
    'soul',
    'upfrontTools',
  ];

  const roleKinds: TemplateRoleDef[] = [];
  for (let i = 0; i < roleKeysList.length; i++) {
    const roleKey = roleKeysList[i]!;
    const file = `roles/${roleKey}.md`;
    const fullPath = join(dir, file);
    if (!existsSync(fullPath)) {
      throw new TemplateValidationError('template.json', `roleKinds[${i}]`, `缺少岗位文件 ${file}`);
    }
    const content = readFileSync(fullPath, 'utf8');
    const { frontmatter, body } = parseRoleMarkdown(content, file);
    assertAllowedKeys(frontmatter, allowedRoleFields, file, 'frontmatter');

    const displayName = requireNonEmptyString(frontmatter.displayName, file, 'frontmatter.displayName');
    const responsibility = requireNonEmptyString(frontmatter.responsibility, file, 'frontmatter.responsibility');
    const placedIn = parseUniqueStringArray(frontmatter.placedIn, file, 'frontmatter.placedIn');
    if (placedIn.length === 0) {
      throw new TemplateValidationError(file, 'frontmatter.placedIn', 'placedIn 至少需要指定一种允许放入的层或 "org"');
    }
    for (let j = 0; j < placedIn.length; j++) {
      const target = placedIn[j]!;
      if (target !== 'org' && !Object.hasOwn(nodeKinds, target)) {
        throw new TemplateValidationError(
          file,
          `frontmatter.placedIn[${j}]`,
          `未在 nodeKinds 中声明的层种类: ${target}`,
        );
      }
    }

    const terminal = optionalBoolean(frontmatter.terminal, file, 'frontmatter.terminal') ?? false;
    const permissionTags = frontmatter.permissionTags === undefined
      ? undefined
      : parseUniqueStringArray(frontmatter.permissionTags, file, 'frontmatter.permissionTags');
    const soul = optionalString(frontmatter.soul, file, 'frontmatter.soul');
    const upfrontTools = frontmatter.upfrontTools === undefined
      ? undefined
      : parseUniqueStringArray(frontmatter.upfrontTools, file, 'frontmatter.upfrontTools');
    if (body.trim().length === 0) {
      throw new TemplateValidationError(file, 'body', '岗位提示词正文不能为空');
    }

    roleKinds.push({
      key: roleKey,
      displayName,
      responsibility,
      placedIn,
      terminal,
      ...(permissionTags !== undefined && { permissionTags }),
      ...(soul !== undefined && { soul }),
      ...(upfrontTools !== undefined && { upfrontTools }),
      prompt: body,
    });
  }

  return { roleKinds, roleKeys };
}

function assertNoHierarchyCycles(hierarchy: readonly TemplateHierarchyRule[]) {
  const adj = new Map<string, Array<{ to: string; edgeIndex: number }>>();
  for (let i = 0; i < hierarchy.length; i++) {
    const rule = hierarchy[i]!;
    if (rule.from === rule.to) {
      throw new TemplateValidationError('template.json', `hierarchy[${i}]`, `上下级存在自环: ${rule.from}`);
    }
    const list = adj.get(rule.from) ?? [];
    list.push({ to: rule.to, edgeIndex: i });
    adj.set(rule.from, list);
  }

  const state = new Map<string, 1 | 2>();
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
          `hierarchy[${edge.edgeIndex}]`,
          `上下级成环: ${cycle}`,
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

function parseHierarchy(raw: unknown, roleKeys: ReadonlySet<string>): TemplateHierarchyRule[] {
  const file = 'template.json';
  if (!Array.isArray(raw)) {
    throw new TemplateValidationError(file, 'hierarchy', 'hierarchy 必须是数组');
  }
  const seenPairs = new Set<string>();
  const rules: TemplateHierarchyRule[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `hierarchy[${i}]`;
    if (!isRecord(entry)) {
      throw new TemplateValidationError(file, loc, '上下级规则项必须是对象');
    }
    assertAllowedKeys(entry, ['from', 'to', 'responsibility'], file, loc);
    const from = requireNonEmptyString(entry.from, file, `${loc}.from`);
    if (from !== 'raw' && !roleKeys.has(from)) {
      throw new TemplateValidationError(file, `${loc}.from`, `未知上级岗位种类: ${from}`);
    }
    const to = requireNonEmptyString(entry.to, file, `${loc}.to`);
    if (to === 'raw') {
      throw new TemplateValidationError(file, `${loc}.to`, '内置岗位 "raw" 不能作为下级岗位种类');
    }
    if (!roleKeys.has(to)) {
      throw new TemplateValidationError(file, `${loc}.to`, `未知下级岗位种类: ${to}`);
    }
    const responsibility = optionalString(entry.responsibility, file, `${loc}.responsibility`);
    const pairKey = JSON.stringify([from, to]);
    if (seenPairs.has(pairKey)) {
      throw new TemplateValidationError(file, loc, `存在重复的上下级规则: ${from} -> ${to}`);
    }
    seenPairs.add(pairKey);
    rules.push({
      from,
      to,
      ...(responsibility !== undefined && { responsibility }),
    });
  }
  assertNoHierarchyCycles(rules);
  return rules;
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
    ['displayName', 'nodeKinds', 'roleKinds', 'hierarchy', 'hierarchyLinkKinds', 'defaultHelperRole', 'constraints'],
    'template.json',
    '',
  );
  const displayName = requireNonEmptyString(rawTemplate.displayName, 'template.json', 'displayName');
  const nodeKinds = parseNodeKinds(rawTemplate.nodeKinds);
  const { roleKinds, roleKeys } = parseRoleKinds(dir, rawTemplate.roleKinds, nodeKinds);
  const hierarchy = parseHierarchy(rawTemplate.hierarchy, roleKeys);

  const hierarchyLinkKinds = rawTemplate.hierarchyLinkKinds === undefined
    ? []
    : parseUniqueStringArray(rawTemplate.hierarchyLinkKinds, 'template.json', 'hierarchyLinkKinds');
  if (hierarchy.length > 0 && hierarchyLinkKinds.length === 0) {
    throw new TemplateValidationError(
      'template.json',
      'hierarchyLinkKinds',
      '声明了上下级规则时 hierarchyLinkKinds 至少需包含一种链接类型',
    );
  }

  const defaultHelperRole = rawTemplate.defaultHelperRole === undefined
    ? undefined
    : requireNonEmptyString(rawTemplate.defaultHelperRole, 'template.json', 'defaultHelperRole');
  if (defaultHelperRole !== undefined && !roleKeys.has(defaultHelperRole)) {
    throw new TemplateValidationError(
      'template.json',
      'defaultHelperRole',
      `默认帮手岗位 "${defaultHelperRole}" 未在 roleKinds 中定义`,
    );
  }

  const constraints = parseConstraints(rawTemplate.constraints);

  return {
    dir,
    manifest,
    readme,
    template: {
      displayName,
      nodeKinds,
      roleKinds,
      hierarchy,
      hierarchyLinkKinds,
      ...(defaultHelperRole !== undefined && { defaultHelperRole }),
      constraints,
    },
  };
}
