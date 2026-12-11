import { copyFile, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { directoryIdentity, type LocalInventory } from '../../src/cold-start.js';
import { deviceInventoryRoot, inventoryKey, readRecord } from '../../src/inventory.js';

export const tree = (launchId: string) => ({ launchId, treeId: 'tree-' + launchId, treeGeneration: 1 });
export const usage = (bytes: number) => ({ bytes, threads: 1, processes: 1, fileDescriptors: 1 });
export const ownProcess = (pid: number) => ({ pid, startedAtUnixMicros: 9, processGroupId: pid, parentPid: 1 });

export async function fixture(
  run: (root: string, a: LocalInventory, b: LocalInventory, processes: Map<number, ProcessIdentity>) => Promise<void>,
  options: { testInProcessLock?: boolean } = {},
) {
  // Keep the fixture socket below macOS's 104-byte limit.
  const root = await mkdtemp(join(tmpdir(), 'rd22-'));
  const processes = new Map([[process.pid, ownProcess(process.pid)]]);
  const local = (instanceId: string): LocalInventory => ({
    execution: { deviceId: 'device', instanceId }, instanceRoot: join(root, 'instances', instanceId),
    versionRoot: root, bootId: 'boot', processes: async () => processes,
    ...(options.testInProcessLock && { testInProcessLock: true }),
  });
  try {
    // The inventory lock runs the installed tree proxy from the version root.
    await mkdir(join(root, 'bin'));
    const source = nativeProgram();
    const target = nativeProgram(root);
    if (process.platform === 'win32') {
      await link(source, target).catch(error =>
        error.code === 'EXDEV' ? copyFile(source, target) : Promise.reject(error));
    } else {
      await symlink(source, target);
    }
    await writeFile(
      join(root, 'bin/driver-host.js'),
      `import(${JSON.stringify(new URL('../../../../apps/driver-host/target/src/main.js', import.meta.url).href)});\n`,
    );
    await run(root, local('a'), local('b'), processes);
  } finally { await rm(root, { recursive: true, force: true }); }
}

export function account(local: LocalInventory, driverId: string, accountRef: string,
  authMode: RegisteredAccount['registration']['authMode'] = 'subscription'): RegisteredAccount {
  return { version: 1, accountRef, registration: { driverId, configRef: accountRef,
    execution: local.execution, authMode } };
}

export async function coldHolder(local: LocalInventory, sharedRoot: string) {
  const key = inventoryKey([local.execution.deviceId, 'agy', ...await directoryIdentity(sharedRoot)]);
  return readRecord(join(deviceInventoryRoot(local.instanceRoot, local.execution.instanceId), 'agy-cold-start', key, 'holder.json'));
}

export const room = { bytes: 4_000, threads: 100, processes: 100, fileDescriptors: 100 };
export const generousCapacity = {
  measure: async () => ({ available: room, idleTree: usage(400), openRound: usage(120) }),
  hostSessions: () => 2,
};
export const hostRequest = (local: LocalInventory, id: string, driver = 'codex') =>
  ({ tree: tree(id), account: account(local, driver, driver + '-ref'), compatibilityVersion: '1' });

