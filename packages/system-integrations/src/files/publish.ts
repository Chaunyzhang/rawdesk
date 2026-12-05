import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { link, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { directoryEntry } from './directory-entry.js';
import type { OpenObject } from './guard.js';
import type { FileIdentity } from '@rawdesk/contracts/work';

// Pass the public @rawdesk/process-platform/files functions at assembly.
export interface PlatformFiles {
  syncDirectory(directory: string): Promise<void>;
  exchangeFile(staged: string, target: string, expected: { device: bigint; inode: bigint }):
    Promise<{ state: 'exchanged'; previous: string } | { state: 'separate'; copy: string }>;
}

export interface Publication {
  parent: OpenObject;
  name: string;
  stagedDirectory: number | undefined;
  stage: string;
  base?: FileIdentity;
  proposed: FileIdentity;
}
export type Publish = (input: Publication) => Promise<'published' | 'separate' | 'changed'>;

function macProgram(versionRoot?: string) {
  if (versionRoot) return join(versionRoot, 'bin', 'rawdesk-file-publish');
  const moduleRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const pkg = basename(moduleRoot) === 'target' ? dirname(moduleRoot) : moduleRoot;
  const installed = join(pkg, '../../bin/rawdesk-file-publish');
  if (existsSync(installed)) return installed;
  return join(pkg, 'target/native/macos/rawdesk-file-publish');
}

export function nativePublish(platform: PlatformFiles, versionRoot?: string): Publish {
  return async ({ parent, name, stagedDirectory, stage, base, proposed }) => {
    try { parent.verify(); } catch (error) { throw Object.assign(error as Error, { unpublished: true }); }
    if (process.platform === 'linux') {
      // The native child resolves this descriptor in the holding process.
      const pinned = '/proc/' + process.pid + '/fd/' + parent.fd;
      const target = join(pinned, name);
      if (base) {
        try {
          const result = await platform.exchangeFile(join(pinned, basename(stage)), target, {
            device: BigInt(base.volumeId), inode: BigInt(base.fileId),
          });
          return result.state === 'exchanged' ? 'published' : 'separate';
        } catch (error) {
          // Task-4 reports a mismatching displaced inode *after* exchange.
          if ((error as { previous?: string }).previous === join(pinned, basename(stage))) return 'published';
          throw error;
        }
      }
      try { await link(stage, target); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return 'changed';
        if (['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(code ?? '')) return 'separate';
        throw error;
      }
      await unlink(stage);
      await platform.syncDirectory(dirname(stage));
      await platform.syncDirectory(pinned);
      return 'published';
    }
    const mac = process.platform === 'darwin' ? macProgram(versionRoot) : undefined;
    if (!mac || !existsSync(mac)) {
      if (base) return 'separate';
      try { await directoryEntry(parent, 'create', name, dirname(stage) === parent.path ? basename(stage) : stage); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'WRITE_CONFLICT') return 'changed';
        if (['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(code ?? '')) return 'separate';
        throw error;
      }
      await platform.syncDirectory(parent.path);
      return 'published';
    }
    if (stagedDirectory === undefined || parent.fd === undefined) throw new Error('Missing publication directory');
    const child = spawn(mac, [base ? 'exchange' : 'create', basename(stage), name,
      proposed.volumeId, proposed.fileId, base?.volumeId ?? '', base?.fileId ?? ''],
      { stdio: ['ignore', 'ignore', 'ignore', stagedDirectory, parent.fd] });
    let code: number | null;
    try { [code] = await once(child, 'close') as [number | null]; }
    catch (error) { throw Object.assign(error as Error, { unpublished: true }); }
    if (code === 2) return 'separate';
    if (code === 3) return 'changed';
    if (code === 1) throw Object.assign(new Error('Workspace publication refused'), { unpublished: true, code: 'EIO' });
    if (code !== 0) throw new Error('Workspace publication could not be confirmed');
    return 'published';
  };
}
