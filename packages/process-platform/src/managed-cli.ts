import { existsSync } from 'node:fs';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export function managedCliPath(directory: string, platform: NodeJS.Platform = process.platform) {
  const path = platform === 'win32' ? win32 : posix;
  return path.join(directory, platform === 'win32' ? 'rawdesk.cmd' : 'rawdesk');
}

export function managedCliPathFromSearchPath(searchPath: string | undefined, platform: NodeJS.Platform = process.platform) {
  if (!searchPath) return undefined;
  const first = searchPath.split(platform === 'win32' ? ';' : ':').find(Boolean);
  return first ? managedCliPath(first, platform) : undefined;
}

export interface BuiltInSkillEntry {
  id: string;
  aliases: readonly string[];
  relativePath: string;
}

export const BUILT_IN_SKILLS: readonly BuiltInSkillEntry[] = [
  { id: 'rawdesk-batch', aliases: ['rawdesk-batch', '批量操作'], relativePath: 'rawdesk-batch/SKILL.md' },
];

export function resolveBuiltInSkill(nameOrAlias: string, fromUrl = import.meta.url,
  versionRoot = process.env.RAWDESK_VERSION_ROOT): { entry: BuiltInSkillEntry; filePath: string } | undefined {
  const entry = BUILT_IN_SKILLS.find(item => item.id === nameOrAlias || item.aliases.includes(nameOrAlias));
  if (!entry) return undefined;
  const candidates: string[] = [];
  if (versionRoot) candidates.push(resolve(versionRoot, 'skills', entry.relativePath));
  let cursor = dirname(fromUrl.startsWith('file://') ? fileURLToPath(fromUrl) : fromUrl);
  for (let depth = 0; depth < 6; depth++) {
    candidates.push(join(cursor, 'skills', entry.relativePath));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const filePath = candidates.find(candidate => existsSync(candidate));
  return filePath ? { entry, filePath } : undefined;
}
