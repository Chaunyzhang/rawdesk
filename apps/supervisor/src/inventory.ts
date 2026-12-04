import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { link, mkdir, open, readFile, rename, unlink, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { InstanceAddress, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import type { TreeInventoryIdentity } from '@rawdesk/process-platform/darwin/process-identity';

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

function entryFile(root: string, launchId: string) {
  return join(root, 'tree-inventory', createHash('sha256').update(launchId).digest('hex') + '.json');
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
export async function saveEntry(root: string, entry: InventoryEntry, create: boolean) {
  const file = entryFile(root, entry.tree.launchId);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  const fd = await open(temp, 'wx', 0o600);
  try {
    try { await fd.writeFile(JSON.stringify(entry)); await fd.sync(); }
    finally { await fd.close(); }
    if (create) {
      try { await link(temp, file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing: InventoryEntry = JSON.parse(await readFile(file, 'utf8'));
        return { created: false, entry: existing };
      }
    } else await rename(temp, file);
    const directory = await open(dirname(file), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
    return { created: create, entry };
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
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
