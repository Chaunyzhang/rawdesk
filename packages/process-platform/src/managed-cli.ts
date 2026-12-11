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

const BUILT_IN_SKILLS: Record<string, string> = {
  'rawdesk-batch': 'rawdesk-batch/SKILL.md',
};

export function resolveBuiltInSkill(name: string, fromUrl = import.meta.url,
  versionRoot = process.env.RAWDESK_VERSION_ROOT): { id: string; filePath: string } | undefined {
  const relativePath = BUILT_IN_SKILLS[name];
  if (!relativePath) return undefined;
  const candidates: string[] = [];
  if (versionRoot) candidates.push(resolve(versionRoot, 'skills', relativePath));
  let cursor = dirname(fromUrl.startsWith('file://') ? fileURLToPath(fromUrl) : fromUrl);
  for (let depth = 0; depth < 6; depth++) {
    candidates.push(join(cursor, 'skills', relativePath));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const filePath = candidates.find(candidate => existsSync(candidate));
  return filePath ? { id: name, filePath } : undefined;
}
