import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ProcessIdentity, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { sameProcess } from '@rawdesk/process-platform/darwin/process-identity';
import type { HostRequest, Resources } from './host-pool.js';
import { inventoryKey, publishRecord, readRecord } from './inventory.js';

const exec = promisify(execFile);
type Sample = ProcessIdentity & { rssBytes: number | null; threads: number | null; fileDescriptors: number | null };

export function holderCapacity(instanceRoot: string, versionRoot: string) {
  const directory = join(instanceRoot, 'host-measurements');
  const helper = join(versionRoot, 'bin/process-identity');
  async function executableKey(request: HostRequest) {
    const file = await stat(request.executable!, { bigint: true });
    return join(directory, inventoryKey([request.account.registration.driverId, String(file.dev), String(file.ino),
      String(file.size), String(file.mtimeNs)]) + '.version');
  }
  const sampleFile = (driver: string, version: string) => join(directory, inventoryKey([driver, version]) + '.json');
  async function usage(tree: TreeIdentityReport): Promise<Resources> {
    const { stdout } = await exec(helper, ['--usage'], { maxBuffer: Infinity });
    const rows: Sample[] = JSON.parse(stdout);
    const members = new Set<number>();
    for (const identity of [tree.proxy, tree.agent]) {
      if (!identity || !rows.some(row => sameProcess(row, identity))) throw Error('Vendor tree changed during resource sampling');
      members.add(identity.pid);
    }
    const groups = [tree.proxy.processGroupId, tree.agent!.processGroupId];
    let before;
    do {
      before = members.size;
      for (const row of rows) if (members.has(row.parentPid) || groups.includes(row.processGroupId)) members.add(row.pid);
    } while (before !== members.size);
    const total = { bytes: 0, threads: 0, processes: 0, fileDescriptors: 0 };
    for (const row of rows.filter(row => members.has(row.pid))) {
      if (row.rssBytes === null || row.threads === null || row.fileDescriptors === null)
        throw Error('Incomplete vendor tree resource snapshot');
      total.bytes += row.rssBytes;
      total.threads += row.threads;
      total.processes++;
      total.fileDescriptors += row.fileDescriptors;
    }
    return total;
  }
  return {
    hostSessions: () => undefined,
    async measure(request: HostRequest) {
      const [limits, count, key] = await Promise.all([
        exec('/usr/sbin/sysctl', ['-n', 'kern.maxproc', 'kern.maxfiles', 'kern.num_files']),
        exec(helper, ['--count']), executableKey(request),
      ]);
      const [maxProc, maxFiles, usedFiles] = limits.stdout.trim().split(/\s+/).map(Number);
      const available = { bytes: freemem(), processes: maxProc! - Number(count.stdout), fileDescriptors: maxFiles! - usedFiles! };
      if (!Object.values(available).every(Number.isFinite)) throw Error('Incomplete holder capacity reading');
      const version = await readRecord<string>(key);
      const measured = version && await readRecord<{ idleTree: Resources; openRound: Resources }>(
        sampleFile(request.account.registration.driverId, version));
      return { available, ...(measured || {}) };
    },
    usage,
    async record(request: HostRequest, version: string, idleTree: Resources, hot: Resources) {
      const delta = (key: keyof Resources) => Math.max(0, hot[key] - idleTree[key]);
      const openRound = { bytes: delta('bytes'), processes: delta('processes'), threads: delta('threads'), fileDescriptors: delta('fileDescriptors') };
      await publishRecord(sampleFile(request.account.registration.driverId, version), { idleTree, openRound, version,
        driverId: request.account.registration.driverId, tree: request.tree }, true);
      await publishRecord(await executableKey(request), version);
    },
  };
}
