import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { WorkspaceLocation } from '@rawdesk/contracts/work';
import { createWorkspaceFiles, type PlatformFiles, type Publish } from '../../src/files/conditional.js';

export const holder = { deviceId: 'desk', instanceId: 'editing' };
export const loc = (relativePath: string): WorkspaceLocation => ({ holder, rootId: 'office', relativePath });
export const encode = (text: string) => Buffer.from(text).toString('base64');
export const directory = (path: string) => {
  const st = statSync(path, { bigint: true });
  return { fileId: String(st.ino), volumeId: String(st.dev) };
};
const supervisor = createRequire(resolve('apps/supervisor/package.json'));
export const platform: PlatformFiles = await import(pathToFileURL(supervisor.resolve('@rawdesk/process-platform/files')).href);
const fastPlatform: PlatformFiles = { ...platform, syncDirectory: async () => {} };
export let versionRoot: string;
const allocatedVersionRoots = new Set<string>();

export async function ensureVersionRoot() {
  if (versionRoot && existsSync(versionRoot) && (process.platform !== 'darwin' || existsSync(join(versionRoot, 'bin/rawdesk-file-publish')))) {
    return versionRoot;
  }
  const dir = mkdtempSync(join(tmpdir(), 'rd-workspace-native-'));
  allocatedVersionRoots.add(dir);
  versionRoot = dir;
  if (process.platform === 'darwin') {
    mkdirSync(join(dir, 'bin'));
    const repo = fileURLToPath(new URL('../../../../', import.meta.url));
    const { cachedProgram } = await import(pathToFileURL(join(repo, 'apps/supervisor/test/support/approval-programs.ts')).href);
    copyFileSync(cachedProgram(repo, 'rawdesk-file-publish'), join(dir, 'bin/rawdesk-file-publish'));
  }
  return dir;
}

export function drainFileFixture(): void {
  for (const dir of [...allocatedVersionRoots]) {
    allocatedVersionRoots.delete(dir);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  versionRoot = undefined as unknown as string;
}

const g = globalThis as Record<symbol, Set<() => unknown> | undefined>;
(g[Symbol.for('rawdesk.testPoolCleanups')] ??= new Set()).add(drainFileFixture);

export async function fixture(run: (f: { wide: string; data: string; keys: string; vault: string;
  openFiles(publish?: Publish, filesPlatform?: PlatformFiles): ReturnType<typeof createWorkspaceFiles> }) => Promise<void>, local = holder) {
  await ensureVersionRoot();
  const wide = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-workspace-f01-')));
  const [data, keys, vault] = ['data', 'keys', 'vault'].map(n => join(wide, n)) as [string, string, string];
  const files: ReturnType<typeof createWorkspaceFiles>[] = [];
  try {
    for (const dir of [data, keys, vault]) mkdirSync(dir);
    function openFiles(publish?: Publish, filesPlatform?: PlatformFiles) {
      const f = createWorkspaceFiles({ instanceRoot: data, holder: local, platform: filesPlatform ?? fastPlatform, versionRoot, protectedRoots: [keys, vault],
        testSkipSync: true,
        async resolve(ref) {
          if (ref.ownerDeviceId !== local.deviceId || ref.rootId !== 'office' || ref.relativePath !== '.') throw Error('unregistered root');
          return { realPath: wide, identity: { workspace: ref, ...directory(wide) } };
        }, ...(publish && { publish }) });
      files.push(f);
      return f;
    }
    await run({ wide, data, keys, vault, openFiles });
  } finally {
    for (const f of files) f.close();
    rmSync(wide, { recursive: true, force: true });
  }
}
