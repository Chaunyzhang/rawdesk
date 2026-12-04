import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { RegisteredWorkspaceRoot, WorkspaceRef } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import type { ResolvedWorkspace } from '@rawdesk/contracts/driver';
import type { FrameHeader, InstanceAddress, TreeChallenge, TreeIdentityReport, TreeInput } from '@rawdesk/contracts/tree';
import { readProcessSnapshot, verifyTreeIdentity } from '@rawdesk/process-platform/darwin/process-identity';
import { challengeTree } from './control.js';
import { recordedIdentity, reserveLaunch, saveEntry } from './inventory.js';

const workspaceRefValid = baseValidator('#/definitions/WorkspaceRef');
export async function resolveWorkspace(instanceRoot: string, local: InstanceAddress, workspace: WorkspaceRef) {
  if (!workspaceRefValid(workspace) || workspace.ownerDeviceId !== local.deviceId) throw new Error('Wrong workspace holder or reference');
  const roots: RegisteredWorkspaceRoot[] = JSON.parse(await readFile(join(instanceRoot, 'workspace-roots.json'), 'utf8'));
  const mapping = roots.find(root => root.rootId === workspace.rootId && root.ownerDeviceId === local.deviceId);
  if (!mapping || !isAbsolute(mapping.localPath)) throw new Error('Unregistered workspace root');
  const root = await realpath(mapping.localPath);
  const cwd = await realpath(resolve(root, workspace.relativePath));
  const path = relative(root, cwd);
  if (path === '..' || path.startsWith('../') || isAbsolute(path)) throw new Error('Workspace resolves outside its root');
  const file = await stat(cwd, { bigint: true });
  if (!file.isDirectory()) throw new Error('Workspace is not a directory');
  const workspaceIdentity: ResolvedWorkspace = { workspace, volumeId: String(file.dev), fileId: String(file.ino) };
  return { cwd, workspaceIdentity };
}

// The authenticated supervisor link supplies the expected incoming header.
// Proxy arguments and readiness come from the installed native entry at Slice-2 assembly.
export async function startTree(request: TreeChallenge, expected: FrameHeader, host: {
  instanceRoot: string; versionRoot: string; executable: string; args: readonly string[];
  controlSocket: string; environment: NodeJS.ProcessEnv;
  ready(pid: number): Promise<void>;
  proxyHeader(requestId: string): FrameHeader;
}): Promise<TreeIdentityReport> {
  if (!isDeepStrictEqual(request.header, expected) || expected.protocolMajor !== 1) throw new Error('Wrong supervisor link');
  const boot = await promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
  const reservation = await reserveLaunch(host.instanceRoot, {
    tree: request.tree, execution: expected.receiver, controller: expected.sender,
    bootId: boot.stdout.trim(), controlSocket: host.controlSocket,
  }, host.executable);
  const entry = reservation.entry;
  if (reservation.created) {
    const child = spawn(host.executable, host.args, { detached: true, stdio: 'ignore', env: host.environment });
    await once(child, 'spawn');
    const pid = child.pid!;
    child.unref();
    const processes = await readProcessSnapshot(host.versionRoot);
    const proxy = processes.get(pid);
    if (!proxy || proxy.processGroupId !== pid) throw new Error('Cannot establish proxy process identity');
    entry.proxy = proxy;
    await saveEntry(host.instanceRoot, entry, false);
    await host.ready(pid);
  }
  const inventory = recordedIdentity(entry);
  const challenge: TreeChallenge = { kind: 'tree.challenge', tree: entry.tree, challenge: randomUUID(),
    header: host.proxyHeader(randomUUID()) };
  const reply = await challengeTree(entry.controlSocket, challenge);
  const snapshot = await readProcessSnapshot(host.versionRoot);
  const verified = verifyTreeIdentity(snapshot, inventory, challenge, reply);
  if (!verified) throw new Error('Proxy challenge or kernel process identity mismatch');
  if (verified.agent && !entry.agent) await saveEntry(host.instanceRoot, { ...entry, agent: verified.agent }, false);
  return { ...verified, challenge: request.challenge, header: { ...expected, sender: expected.receiver, receiver: expected.sender } };
}

// Construct on the holder for each open, using the SDK's actual spawn options
// on cold start and the existing launch on reuse. The pipe remains owned by the
// native proxy. No input, including the SDK initialization, can precede verification.
export function verifiedTreeWriter(tree: TreeChallenge['tree'], identity: Promise<TreeIdentityReport>,
  confirm: (report: TreeIdentityReport) => Promise<void>, write: (frame: TreeInput) => Promise<void>) {
  const ready = identity.then(report => {
    if (!report.agent || !isDeepStrictEqual(report.tree, tree)) throw new Error('Unexpected CLI tree');
    return confirm(report);
  });
  void ready.catch(() => {}); // The SDK observes this failure on its original pending write.
  return async (frame: TreeInput) => {
    if (!isDeepStrictEqual(frame.tree, tree)) throw new Error('Wrong input tree');
    await ready;
    await write(frame);
  };
}
