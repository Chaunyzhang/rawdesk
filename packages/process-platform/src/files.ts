import { execFile } from 'node:child_process';
import { lstat, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { nativeProgram } from './process-identity.js';
const execute = promisify(execFile);

// The publisher syncs the written file before closing it on every OS.
export async function syncDirectory(directory: string) {
  if (process.platform === 'win32') return;
  const fd = await open(directory, 'r');
  try { await fd.sync(); } finally { await fd.close(); }
}

// Input is a closed, synced temporary on the destination volume.
export async function replaceFile(staged: string, destination: string, versionRoot?: string) {
  if (process.platform === 'win32') {
    await execute(nativeProgram(versionRoot), ['--replace-file', staged, destination], { windowsHide: true });
  } else {
    await rename(staged, destination);
    await syncDirectory(dirname(destination));
  }
}

export type FileIdentity = { device: bigint; inode: bigint };
export type ExchangeResult = { state: 'exchanged'; previous: string } | { state: 'separate'; copy: string };

// Both files are in the locked holder directory. The displaced inode stays
// available to the caller for its journal and content verification.
export async function exchangeFile(staged: string, target: string, expected: FileIdentity): Promise<ExchangeResult> {
  if (dirname(staged) !== dirname(target) || staged === target) throw new Error('Expected two files in the holder directory');
  const old = await lstat(target, { bigint: true });
  const stagedFile = await open(staged, 'r+');
  try { await stagedFile.sync(); } finally { await stagedFile.close(); }
  if (process.platform === 'linux' && old.isFile() && old.dev === expected.device && old.ino === expected.inode) {
    const { stdout } = await execute(nativeProgram(), ['--exchange', staged, target], { windowsHide: true });
    if (stdout.trim() === 'exchanged') {
      await syncDirectory(dirname(target));
      const displaced = await lstat(staged, { bigint: true });
      if (displaced.dev !== expected.device || displaced.ino !== expected.inode) {
        throw Object.assign(new Error('Displaced file differs from expected identity'), { code: 'WRITE_CONFLICT', previous: staged, target });
      }
      return { state: 'exchanged', previous: staged };
    }
    if (stdout.trim() !== 'unsupported') throw new Error('Unknown native file exchange outcome');
  }
  // The staged file is already an independently synced, exclusively created
  // copy. Keep its name so a retry can reconcile it with the holder journal.
  await syncDirectory(dirname(staged));
  return { state: 'separate', copy: staged };
}
