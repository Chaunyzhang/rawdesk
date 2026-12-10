import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { link, mkdir, open, readFile, rename, unlink, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { InstanceAddress, ProcessIdentity, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import { nativeProgram, type TreeInventoryIdentity } from '@rawdesk/process-platform/process-identity';
import { syncDirectory } from '@rawdesk/process-platform/files';

export type InventoryEntry = {
  tree: TreeRef;
  execution: InstanceAddress;
  controller: InstanceAddress;
  executableDigest: string;
  bootId: string;
  controlSocket: string;
  proxy?: TreeIdentityReport['proxy'];
  agent?: TreeIdentityReport['agent'];
};

export function inventoryKey(parts: readonly string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function entryFile(root: string, launchId: string) {
  return join(root, 'tree-inventory', createHash('sha256').update(launchId).digest('hex') + '.json');
}

export async function readRecord<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function readLaunch(root: string, launchId: string) {
  return readRecord<InventoryEntry>(entryFile(root, launchId));
}

export async function readInventory(root: string): Promise<InventoryEntry[]> {
  const directory = join(root, 'tree-inventory');
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return Promise.all(names.filter(name => name.endsWith('.json')).map(async name =>
    JSON.parse(await readFile(join(directory, name), 'utf8')) as InventoryEntry));
}

// Publish a fully persisted launch reservation before spawn. A second caller or
// a recovering supervisor must inspect that exact launch rather than fork again.
export function saveEntry(root: string, entry: InventoryEntry, create: boolean, skipSync = false) {
  return publishRecord(entryFile(root, entry.tree.launchId), entry, create, skipSync);
}

export async function publishRecord<T>(file: string, entry: T, create = false, skipSync = false) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  const fd = await open(temp, 'wx', 0o600);
  try {
    try { await fd.writeFile(JSON.stringify(entry)); if (!skipSync) await fd.sync(); }
    finally { await fd.close(); }
    if (create) {
      try { await link(temp, file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = JSON.parse(await readFile(file, 'utf8')) as T;
        return { created: false, entry: existing };
      }
    } else await rename(temp, file);
    if (!skipSync) await syncDirectory(dirname(file));
    return { created: create, entry };
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

const validInstanceId = (id: string) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id);

export function deviceInventoryRoot(instanceRoot: string, instanceId: string) {
  // Use the registered path (possibly a symlink), as installLocalIdentity does.
  if (!validInstanceId(instanceId) || basename(instanceRoot) !== instanceId) throw new Error('INSTANCE_MISMATCH');
  return join(dirname(dirname(instanceRoot)), 'device-inventory');
}

export function instanceInventoryRoot(instanceRoot: string, local: InstanceAddress, execution: InstanceAddress) {
  if (execution.deviceId !== local.deviceId || !validInstanceId(execution.instanceId)) throw new Error('INSTANCE_MISMATCH');
  return join(dirname(instanceRoot), execution.instanceId);
}

export function processIsLive(processes: ReadonlyMap<number, ProcessIdentity>, identity: ProcessIdentity) {
  return processes.get(identity.pid)?.startedAtUnixMicros === identity.startedAtUnixMicros;
}

// A kernel lock follows the native helper's file handle. Closing the input
// (including on guardian death) releases it without a stale PID lockfile.
const inProcessLocks = new Map<string, Promise<unknown>>();

export async function withInventoryLock<T>(
  directory: string,
  run: () => Promise<T>,
  lockOptions?: string | { versionRoot?: string; inProcess?: boolean },
): Promise<T> {
  const inProcess = typeof lockOptions === 'object' ? Boolean(lockOptions.inProcess) : false;
  const versionRoot = typeof lockOptions === 'string' ? lockOptions : lockOptions?.versionRoot;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (inProcess) {
    const key = resolve(directory);
    const previous = inProcessLocks.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(run);
    inProcessLocks.set(key, pending);
    try { return await pending; }
    finally { if (inProcessLocks.get(key) === pending) inProcessLocks.delete(key); }
  }
  const path = join(directory, 'write.lock');
  if (process.platform !== 'win32') {
    // flock follows the open file description inherited from this process.
    const fd = await open(path, 'a', 0o600);
    try {
      const lock = spawn(nativeProgram(versionRoot), ['--lock-fd'], { stdio: [fd.fd, 'ignore', 'ignore'] });
      const [status] = await once(lock, 'close');
      if (status !== 0) throw new Error('Could not lock device inventory');
      return await run();
    } finally { await fd.close(); }
  }
  const child = spawn(nativeProgram(versionRoot), ['--lock', path], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  void closed.catch(() => {});
  let completed = false;
  try {
    const acquired = await Promise.race([once(child.stdout, 'data').then(([byte]) => String(byte) === '1'),
      closed.then(() => false)]);
    if (!acquired) throw new Error('Could not lock device inventory');
    const result = await run();
    completed = true;
    return result;
  } finally {
    child.stdin.end();
    if (completed) {
      const [status] = await closed;
      if (status !== 0) throw new Error('Device inventory lock holder failed');
    } else await closed.catch(() => {});
  }
}

export async function reserveLaunch(root: string, launch: Omit<InventoryEntry, 'proxy' | 'agent' | 'executableDigest'>,
  executable: string) {
  let reservation: { created: boolean; entry: InventoryEntry };
  try {
    const entry: InventoryEntry = JSON.parse(await readFile(entryFile(root, launch.tree.launchId), 'utf8'));
    reservation = { created: false, entry };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(executable)) hash.update(chunk);
    reservation = await saveEntry(root, { ...launch, executableDigest: hash.digest('hex') }, true);
  }
  // saveEntry can return the winner of a concurrent reservation. In either
  // reuse path the running proxy must answer for that original executable.
  const { entry } = reservation;
  if (!isDeepStrictEqual(entry.tree, launch.tree) || !isDeepStrictEqual(entry.execution, launch.execution) ||
      !isDeepStrictEqual(entry.controller, launch.controller) || entry.bootId !== launch.bootId ||
      entry.controlSocket !== launch.controlSocket) throw new Error('Existing launch identity differs');
  return reservation;
}

export function recordedIdentity(entry: InventoryEntry): TreeInventoryIdentity {
  if (!entry.proxy) throw new Error('Launch is pending identity reconciliation');
  return { tree: entry.tree, bootId: entry.bootId, executableDigest: entry.executableDigest,
    proxy: entry.proxy, ...(entry.agent && { agent: entry.agent }) };
}
