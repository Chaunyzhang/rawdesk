import { execFile } from 'node:child_process';
import { readPeerPid } from '../peer-pid.js';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { macOSLayout } from '@rawdesk/contracts/base';
import { liveProcessSamples, parseProcessSnapshotStates, type ProcessSnapshotStates } from '../tree-identity.js';

const execute = promisify(execFile);

export function socketPeerPid(versionRoot: string, socket: Socket) {
  return readPeerPid(join(versionRoot, 'bin/process-identity'), socket);
}

/** Collect once on the execution device, then share the snapshot across inventory entries. */
export async function readProcessSamples(versionRoot: string) {
  const { stdout } = await execute(join(versionRoot, macOSLayout.versionFiles.binaries, 'process-identity'), {
    encoding: 'utf8', maxBuffer: Infinity,
  });
  return liveProcessSamples(stdout);
}

export async function readProcessStates(versionRoot: string): Promise<ProcessSnapshotStates> {
  const { stdout } = await execute(join(versionRoot, macOSLayout.versionFiles.binaries, 'process-identity'), {
    encoding: 'utf8', maxBuffer: Infinity,
  });
  return parseProcessSnapshotStates(stdout);
}

export async function readProcessSnapshot(versionRoot: string) {
  const samples = await readProcessSamples(versionRoot);
  // Inventory stores stable identities. RSS belongs to this reading only.
  return new Map(Array.from(samples, ([pid, { rssBytes, ...identity }]) => [pid, identity]));
}

export { liveProcessSamples, parseProcessSnapshotStates, sameProcess, verifyTreeIdentity, verifyTreeProcessIdentity, type ProcessSnapshotStates, type TreeInventoryIdentity, type VerifiedTreeIdentity } from '../tree-identity.js';
