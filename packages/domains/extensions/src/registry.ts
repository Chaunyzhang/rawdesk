import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ErrorCode } from '@rawdesk/contracts/base';
import type { InstalledPlugin, PluginManifest } from './plugin-api.js';

export type PluginSourceOrigin = 'preinstalled' | 'user';

export interface PluginScanIssue {
  location: string;
  reason: string;
}

export interface DiscoveredPlugin extends InstalledPlugin {
  source: PluginSourceOrigin;
  error?: PluginScanIssue;
}

export interface PluginRegistryScan {
  preinstalled: ReadonlyMap<string, DiscoveredPlugin>;
  user: ReadonlyMap<string, DiscoveredPlugin>;
  merged: ReadonlyMap<string, DiscoveredPlugin>;
  uninstalled: ReadonlySet<string>;
  uninstalledError?: PluginScanIssue;
}

const UNINSTALLED_FILE = '.uninstalled.json';
const SAFE_PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ALLOWED_MANIFEST_KEYS = new Set([
  'id',
  'version',
  'name',
  'description',
  'kind',
  'entry',
  'provides',
  'requires',
]);

export class PluginRegistryError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly location: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'PluginRegistryError';
  }
}

function fail(code: ErrorCode, location: string, message: string, hint = message): never {
  throw new PluginRegistryError(code, location, message, hint);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyString(record: Record<string, unknown>, key: string, location: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail('INVALID_ARGUMENT', `${location}.${key}`, `${location}.${key} must be a non-empty string`,
      `【待产品定】插件清单 ${location} 的 ${key} 字段必须是非空字符串。`);
  }
  return value;
}

function optionalStringArray(record: Record<string, unknown>, key: string, location: string): string[] | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    fail('INVALID_ARGUMENT', `${location}.${key}`, `${location}.${key} must be a string array`,
      `【待产品定】插件清单 ${location} 的 ${key} 字段必须是字符串数组。`);
  }
  const seen = new Set<string>();
  const items: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      fail('INVALID_ARGUMENT', `${location}.${key}[${i}]`, `${location}.${key}[${i}] must be a non-empty string`,
        `【待产品定】插件清单 ${location} 的 ${key}[${i}] 必须是非空字符串。`);
    }
    if (seen.has(entry)) {
      fail('INVALID_ARGUMENT', `${location}.${key}[${i}]`, `Duplicate entry in ${location}.${key}: ${entry}`,
        `【待产品定】插件清单 ${location} 的 ${key} 不能有重复项 ${entry}。`);
    }
    seen.add(entry);
    items.push(entry);
  }
  return items;
}

export function resolveInsidePluginDir(pluginDir: string, relativePath: string, location: string): string {
  const rootReal = realpathSync(pluginDir);
  if (isAbsolute(relativePath)) {
    fail('INVALID_ARGUMENT', location, `Path must be relative inside plugin directory: ${relativePath}`,
      `【待产品定】插件入口路径不能是绝对路径：${relativePath}。`);
  }
  const candidate = resolve(rootReal, relativePath);
  const rel = relative(rootReal, candidate);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    fail('INVALID_ARGUMENT', location, `Path escapes plugin directory: ${relativePath}`,
      `【待产品定】插件入口路径不能超出插件目录：${relativePath}。`);
  }
  if (!existsSync(candidate) || !lstatSync(candidate).isFile()) {
    fail('INVALID_ARGUMENT', location, `Missing plugin entry file: ${relativePath}`,
      `【待产品定】找不到插件入口文件：${relativePath}。`);
  }
  const candidateReal = realpathSync(candidate);
  const realRel = relative(rootReal, candidateReal);
  if (!realRel || realRel === '..' || realRel.startsWith('..' + sep) || isAbsolute(realRel)) {
    fail('INVALID_ARGUMENT', location, `Entry symlink escapes plugin directory: ${relativePath}`,
      `【待产品定】插件入口符号链接不能指向插件目录外：${relativePath}。`);
  }
  return candidateReal;
}

export function validatePluginManifest(pluginDir: string, source: PluginSourceOrigin, strict = true): PluginManifest {
  const manifestPath = join(pluginDir, 'plugin.json');
  if (!existsSync(manifestPath) || !lstatSync(manifestPath).isFile()) {
    fail('INVALID_ARGUMENT', 'plugin.json', `Missing plugin.json in ${pluginDir}`,
      '【待产品定】插件文件夹里缺少 plugin.json。');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail('INVALID_ARGUMENT', 'plugin.json', `Invalid JSON in plugin.json: ${String(error)}`,
      '【待产品定】plugin.json 不是合法的 JSON 格式。');
  }
  if (!isRecord(raw)) {
    fail('INVALID_ARGUMENT', 'plugin.json', 'plugin.json root must be an object',
      '【待产品定】plugin.json 根节点必须是对象。');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      fail('INVALID_ARGUMENT', `plugin.json.${key}`, `Unsupported manifest field ${key}`,
        `【待产品定】plugin.json 包含不支持的字段 ${key}。`);
    }
  }
  const id = requireNonEmptyString(raw, 'id', 'plugin.json');
  if (!SAFE_PLUGIN_ID.test(id)) {
    fail('INVALID_ARGUMENT', 'plugin.json.id', `Invalid plugin id: ${id}`,
      `【待产品定】插件 id 不合法：${id}。`);
  }
  const version = requireNonEmptyString(raw, 'version', 'plugin.json');
  const name = requireNonEmptyString(raw, 'name', 'plugin.json');
  if (typeof raw.description !== 'string') {
    fail('INVALID_ARGUMENT', 'plugin.json.description', 'plugin.json.description must be a string',
      '【待产品定】plugin.json 的 description 必须是字符串。');
  }
  const description = raw.description;
  const kind = raw.kind;
  if (kind !== 'template' && kind !== 'module') {
    fail('INVALID_ARGUMENT', 'plugin.json.kind', `Unsupported plugin kind: ${String(kind)}`,
      '【待产品定】插件 kind 只能是 template 或 module。');
  }
  const provides = optionalStringArray(raw, 'provides', 'plugin.json');
  const requires = optionalStringArray(raw, 'requires', 'plugin.json');

  if (kind === 'module') {
    if (source !== 'preinstalled') {
      fail('INVALID_ARGUMENT', 'plugin.json.kind', 'User directory only allows file-only template plugins',
        '【待产品定】用户插件目录只允许安装只写文件的插件，带代码的插件只能来自软件预装目录。');
    }
    const entry = requireNonEmptyString(raw, 'entry', 'plugin.json');
    if (strict) resolveInsidePluginDir(pluginDir, entry, 'plugin.json.entry');
    return {
      id,
      version,
      name,
      description,
      kind,
      entry,
      ...(provides !== undefined && { provides }),
      ...(requires !== undefined && { requires }),
    };
  }

  if (raw.entry !== undefined) {
    fail('INVALID_ARGUMENT', 'plugin.json.entry', 'Template plugins cannot define entry code',
      '【待产品定】只写文件的 template 插件不能填写 entry。');
  }
  if (raw.provides !== undefined) {
    fail('INVALID_ARGUMENT', 'plugin.json.provides', 'Template plugins cannot provide code interfaces',
      '【待产品定】只写文件的 template 插件不能填写 provides。');
  }
  return {
    id,
    version,
    name,
    description,
    kind,
    ...(requires !== undefined && { requires }),
  };
}

function readUninstalledIds(userDir: string): { ids: Set<string>; error?: PluginScanIssue } {
  const marker = join(userDir, UNINSTALLED_FILE);
  if (!existsSync(marker)) return { ids: new Set() };
  try {
    const parsed = JSON.parse(readFileSync(marker, 'utf8')) as { uninstalledIds?: unknown };
    if (!isRecord(parsed) || !Array.isArray(parsed.uninstalledIds)) {
      return {
        ids: new Set(),
        error: {
          location: UNINSTALLED_FILE,
          reason: '【待产品定】卸载记录文件 .uninstalled.json 格式无效，无法确认预装插件卸载状态；目前需手动检查或删除该文件后再执行卸载或装回。',
        },
      };
    }
    const ids = new Set<string>();
    for (const item of parsed.uninstalledIds) {
      if (typeof item !== 'string' || !SAFE_PLUGIN_ID.test(item)) {
        return {
          ids: new Set(),
          error: {
            location: UNINSTALLED_FILE,
            reason: '【待产品定】卸载记录文件 .uninstalled.json 包含非法的插件标识；目前需手动检查或删除该文件后再执行卸载或装回。',
          },
        };
      }
      ids.add(item);
    }
    return { ids };
  } catch (error) {
    return {
      ids: new Set(),
      error: {
        location: UNINSTALLED_FILE,
        reason: `【待产品定】卸载记录文件 .uninstalled.json 读取失败：${error instanceof Error ? error.message : String(error)}；目前需手动检查或删除该文件后再执行卸载或装回。`,
      },
    };
  }
}

function writeUninstalledIds(userDir: string, ids: ReadonlySet<string>): void {
  const marker = join(userDir, UNINSTALLED_FILE);
  mkdirSync(userDir, { recursive: true, mode: 0o700 });
  const temp = join(userDir, `.uninstalled-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify({ uninstalledIds: [...ids].sort() }, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, marker);
  } finally {
    rmSync(temp, { force: true });
  }
}

function fallbackManifest(pluginDir: string, dirName: string): PluginManifest {
  try {
    const raw = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')) as unknown;
    if (isRecord(raw)) {
      const id = typeof raw.id === 'string' && SAFE_PLUGIN_ID.test(raw.id) ? raw.id : dirName;
      const version = typeof raw.version === 'string' && raw.version.trim().length > 0 ? raw.version : '0.0.0';
      const name = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : id;
      const description = typeof raw.description === 'string' ? raw.description : '';
      const kind = raw.kind === 'module' ? 'module' : 'template';
      return { id, version, name, description, kind };
    }
  } catch {
    // Use directory basename fallback when plugin.json cannot be parsed.
  }
  return {
    id: SAFE_PLUGIN_ID.test(dirName) ? dirName : 'invalid-plugin',
    version: '0.0.0',
    name: dirName,
    description: '',
    kind: 'template',
  };
}

function scanDirectory(dir: string | undefined, source: PluginSourceOrigin): Map<string, DiscoveredPlugin> {
  const found = new Map<string, DiscoveredPlugin>();
  if (!dir || !existsSync(dir)) return found;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const pluginDir = join(dir, entry.name);
    let stat;
    try {
      stat = lstatSync(pluginDir);
      if (stat.isSymbolicLink()) stat = lstatSync(realpathSync(pluginDir));
    } catch {
      found.set(entry.name, {
        manifest: fallbackManifest(pluginDir, entry.name),
        dir: pluginDir,
        source,
        error: { location: 'plugin.json', reason: `【待产品定】插件目录无法访问：${entry.name}。` },
      });
      continue;
    }
    if (!stat.isDirectory()) continue;
    try {
      const manifest = validatePluginManifest(pluginDir, source, false);
      found.set(manifest.id, { manifest, dir: pluginDir, source });
    } catch (err) {
      const manifest = fallbackManifest(pluginDir, entry.name);
      const issue = err instanceof PluginRegistryError
        ? { location: err.location, reason: err.hint ?? err.message }
        : { location: 'plugin.json', reason: `【待产品定】插件校验失败：${err instanceof Error ? err.message : String(err)}` };
      found.set(manifest.id, { manifest, dir: pluginDir, source, error: issue });
    }
  }
  return found;
}

export function scanPlugins(options: { preinstalledDir?: string; userDir: string }): PluginRegistryScan {
  const preinstalled = scanDirectory(options.preinstalledDir, 'preinstalled');
  const user = scanDirectory(options.userDir, 'user');
  const { ids: uninstalled, error: uninstalledError } = readUninstalledIds(options.userDir);
  const merged = new Map<string, DiscoveredPlugin>(preinstalled);
  for (const [id, plugin] of user) {
    // Only preinstalled plugins may provide module code; user dir cannot inject module code for a preinstalled module id.
    const existing = merged.get(id);
    if (existing?.manifest.kind === 'module') continue;
    merged.set(id, plugin);
  }
  return {
    preinstalled,
    user,
    merged,
    uninstalled,
    ...(uninstalledError !== undefined && { uninstalledError }),
  };
}

export function installPluginFiles(options: {
  sourcePath: string;
  userDir: string;
  preinstalledDir?: string;
  validateCandidate?: (plugin: InstalledPlugin) => void;
}): DiscoveredPlugin {
  const resolvedSource = resolve(options.sourcePath);
  if (!existsSync(resolvedSource) || !lstatSync(resolvedSource).isDirectory()) {
    fail('INVALID_ARGUMENT', 'params.path', `Plugin path is not a directory: ${options.sourcePath}`,
      `【待产品定】找不到插件目录：${options.sourcePath}。`);
  }
  const sourceReal = realpathSync(resolvedSource);
  const manifest = validatePluginManifest(sourceReal, 'user');
  const existingPreinstalled = scanDirectory(options.preinstalledDir, 'preinstalled').get(manifest.id);
  if (existingPreinstalled && !existingPreinstalled.error && existingPreinstalled.manifest.kind === 'module') {
    fail('INVALID_ARGUMENT', 'plugin.json.id', `Cannot override preinstalled module plugin ${manifest.id}`,
      `【待产品定】不能用用户目录插件覆盖预装模块插件 ${manifest.id}。`);
  }
  const candidate: InstalledPlugin = { manifest, dir: sourceReal };
  options.validateCandidate?.(candidate);

  mkdirSync(options.userDir, { recursive: true, mode: 0o700 });
  const destination = join(options.userDir, manifest.id);
  const staging = join(options.userDir, `.staging-${basename(manifest.id)}-${randomUUID()}`);
  try {
    cpSync(sourceReal, staging, { recursive: true, dereference: true });
    rmSync(destination, { recursive: true, force: true });
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const { ids: uninstalled, error: uninstalledError } = readUninstalledIds(options.userDir);
  if (!uninstalledError && uninstalled.delete(manifest.id)) writeUninstalledIds(options.userDir, uninstalled);
  return { manifest, dir: destination, source: 'user' };
}

export function uninstallPluginFiles(options: { preinstalledDir?: string; userDir: string; id: string }): boolean {
  if (!SAFE_PLUGIN_ID.test(options.id)) {
    fail('INVALID_ARGUMENT', 'params.id', `Invalid plugin id: ${options.id}`,
      `【待产品定】插件 id 不合法：${options.id}。`);
  }
  const scan = scanPlugins(options);
  const userEntry = scan.user.get(options.id);
  const presentInUser = userEntry !== undefined;
  const presentInPreinstalled = scan.preinstalled.has(options.id);
  if (presentInPreinstalled && scan.uninstalledError) {
    fail('INVALID_ARGUMENT', scan.uninstalledError.location, scan.uninstalledError.reason, scan.uninstalledError.reason);
  }
  const activelyInstalled = scan.merged.has(options.id) && !scan.uninstalled.has(options.id);
  if (!activelyInstalled && !presentInUser) {
    fail('NOT_FOUND', 'params.id', `Plugin not installed: ${options.id}`,
      `【待产品定】插件未安装：${options.id}。`);
  }
  if (userEntry) {
    rmSync(userEntry.dir, { recursive: true, force: true });
  }
  if (presentInPreinstalled) {
    const next = new Set(scan.uninstalled);
    next.add(options.id);
    writeUninstalledIds(options.userDir, next);
  }
  return true;
}

export function restorePluginFiles(options: { preinstalledDir?: string; userDir: string; id: string }): DiscoveredPlugin {
  if (!SAFE_PLUGIN_ID.test(options.id)) {
    fail('INVALID_ARGUMENT', 'params.id', `Invalid plugin id: ${options.id}`,
      `【待产品定】插件 id 不合法：${options.id}。`);
  }
  const scan = scanPlugins(options);
  if (scan.uninstalledError) {
    fail('INVALID_ARGUMENT', scan.uninstalledError.location, scan.uninstalledError.reason, scan.uninstalledError.reason);
  }
  const preinstalled = scan.preinstalled.get(options.id);
  if (!preinstalled) {
    fail('NOT_FOUND', 'params.id', `Preinstalled plugin not found: ${options.id}`,
      `【待产品定】只有预装插件可以装回，找不到预装插件：${options.id}。`);
  }
  const next = new Set(scan.uninstalled);
  if (next.delete(options.id)) writeUninstalledIds(options.userDir, next);
  return scan.user.get(options.id) ?? preinstalled;
}
