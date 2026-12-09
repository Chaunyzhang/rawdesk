import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readPeerPid } from './peer-pid.js';
import * as darwin from './darwin/process-identity.js';
import { liveProcessSamples, parseProcessSnapshotStates, type ProcessSnapshotStates } from './tree-identity.js';
export { liveProcessSamples, parseProcessSnapshotStates, verifyTreeIdentity, verifyTreeProcessIdentity, sameProcess, type ProcessSnapshotStates, type TreeInventoryIdentity, type VerifiedTreeIdentity } from './tree-identity.js';

const execute = promisify(execFile);
export function nativeProgram(versionRoot?: string) {
  const name = process.platform === 'win32' ? 'rawdesk-tree-proxy.exe' : 'rawdesk-tree-proxy';
  if (versionRoot) return join(versionRoot, 'bin', name);
  // Workspace package links may be materialized in a Windows payload.
  // The installed Node executable keeps its target layout in either case.
  const nodeDirectory = dirname(process.execPath);
  const runtime = process.platform === 'win32' ? nodeDirectory : dirname(nodeDirectory);
  if (basename(runtime) === 'runtime') return join(dirname(runtime), 'bin', name);
  const installed = fileURLToPath(new URL('../../../../bin/' + name, import.meta.url));
  return existsSync(installed) ? installed :
    fileURLToPath(new URL('../../../../apps/tree-proxy/target/release/' + name, import.meta.url));
}

export async function bootId(versionRoot: string) {
  if (process.platform === 'linux') return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const { stdout } = process.platform === 'darwin'
    ? await execute('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])
    : await execute(nativeProgram(versionRoot), ['--boot-id'], { windowsHide: true });
  return stdout.trim();
}

export async function readProcessSamples(versionRoot: string) {
  if (process.platform === 'darwin') return darwin.readProcessSamples(versionRoot);
  const { stdout } = await execute(nativeProgram(versionRoot), ['--usage'], { maxBuffer: Infinity, windowsHide: true });
  return liveProcessSamples(stdout);
}
export async function readProcessStates(versionRoot: string): Promise<ProcessSnapshotStates> {
  if (process.platform === 'darwin') return darwin.readProcessStates(versionRoot);
  const { stdout } = await execute(nativeProgram(versionRoot), ['--snapshot'], { maxBuffer: Infinity, windowsHide: true });
  return parseProcessSnapshotStates(stdout);
}
export async function readProcessSnapshot(versionRoot: string) {
  if (process.platform === 'darwin') return darwin.readProcessSnapshot(versionRoot);
  return (await readProcessStates(versionRoot)).live;
}

export async function socketPeerPid(versionRoot: string, socket: Socket) {
  return process.platform === 'darwin' ? darwin.socketPeerPid(versionRoot, socket) :
    readPeerPid(nativeProgram(versionRoot), socket);
}

export async function spawnProxy(versionRoot: string, file: string, args: readonly string[], environment: NodeJS.ProcessEnv) {
  if (process.platform === 'darwin') {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', env: environment });
    await once(child, 'spawn');
    child.unref();
    return child.pid!;
  }
  const linux = process.platform === 'linux';
  const program = linux ? '/usr/bin/systemd-run' : nativeProgram(versionRoot);
  const prefix = linux ? ['--user', '--scope', '--quiet', '--property=Delegate=yes',
    '--unit=rawdesk-tree-' + randomUUID(), '--'] : ['--spawn-proxy'];
  const child = spawn(program, [...prefix, file, ...args], { detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      SystemRoot: process.env.SystemRoot, ...environment, RAWDESK_GUARDIAN_JOB: process.env.RAWDESK_GUARDIAN_JOB, RAWDESK_REPORT_PROXY_PID: '1' } });
  const lines = createInterface({ input: child.stdout });
  const firstLine = lines[Symbol.asyncIterator]().next();
  try {
    await once(child, 'spawn');
    const line = await firstLine;
    const pid = Number(line.value);
    if (line.done || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('Proxy did not report its kernel PID');
    return pid;
  } finally { lines.close(); child.stdout.destroy(); child.unref(); }
}
