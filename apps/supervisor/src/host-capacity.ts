import { randomUUID } from 'node:crypto';
import { readHostCapacity } from '@rawdesk/diagnostics/host-capacity';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ProcessIdentity, TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import type { HostRequest, Resources } from './host-pool.js';
import type { Host } from './host-session.js';
import * as control from './control.js';
import { localFailure } from '@rawdesk/device-transport/local';
import { hostSystemEnvironment } from './host-platform.js';
import { inventoryKey, processIsLive, publishRecord, readLaunch, readRecord, recordedIdentity } from './inventory.js';
import * as probeProcess from './probe-process.js';
import { fault } from '@rawdesk/diagnostics/log';

type MacCapacity = {
  maxProc: number; processes: number; maxFiles: number; files: number;
  pressure?: number; free?: number; inactive?: number; fileBacked?: number; speculative?: number; pageSize?: number;
};

// A file-backed page can still be active or dirty. Treat the smaller of the
// two counters as an upper bound, discount it, and keep room for control IPC.
// Never treat compressed memory, swap or all inactive pages as available.
export function macLaunchBytes(sample: Partial<MacCapacity>, fallback: number) {
  const { pressure, free, inactive, fileBacked, speculative, pageSize } = sample;
  if (pressure === 4) return 0;
  if ((pressure !== 1 && pressure !== 2) || free === undefined || inactive === undefined ||
      fileBacked === undefined || speculative === undefined || !pageSize ||
      ![free, inactive, fileBacked, speculative, pageSize].every(n => Number.isSafeInteger(n) && n >= 0) ||
      speculative > free) return fallback;
  const cache = Math.min(inactive, Math.max(0, fileBacked - speculative));
  const credit = Math.floor(cache * (pressure === 1 ? 0.75 : 0.5));
  const bytes = (free + credit) * pageSize;
  return Number.isSafeInteger(bytes) ? Math.max(0, bytes - 64 * 1024 ** 2) : fallback;
}

type Sample = ProcessIdentity & { rssBytes: number | null; threads?: number | null; fileDescriptors?: number | null };

export function cliVersionProbe(executable: string, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv = {}) {
  const system = hostSystemEnvironment(platform);
  const env: NodeJS.ProcessEnv = { ...system, PATH: process.env.PATH };
  for (const [key, value] of Object.entries(environment)) {
    env[platform === 'win32' && key.toUpperCase() === 'PATH' ? 'PATH' : key] = value;
  }
  const options = { env, timeout: 5000, windowsHide: true };
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable)) {
    // Expand the path once, inside quotes, with delayed expansion disabled.
    // cmd receives its own quoting rather than the CRT argv convention.
    env.RAWDESK_VERSION_ENTRY = executable;
    return { program: system.ComSpec ?? 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', '""%RAWDESK_VERSION_ENTRY%" --version"'],
      options: { ...options, windowsVerbatimArguments: true } };
  }
  return { program: executable, args: ['--version'], options };
}

export function holderCapacity(instanceRoot: string, versionRoot: string,
  { platform = process.platform, availableBytes }: { platform?: NodeJS.Platform; availableBytes?: () => number } = {}) {
  const directory = join(instanceRoot, 'host-measurements');
  const helper = join(versionRoot, 'bin/process-identity');
  async function executableKey(request: HostRequest) {
    const file = await stat(request.executable!, { bigint: true });
    return join(directory, inventoryKey([request.account.registration.driverId, String(file.dev), String(file.ino),
      String(file.size), String(file.mtimeNs)]) + '.version');
  }
  const sampleFile = (driver: string, version: string) => join(directory, inventoryKey([driver, version]) + '.json');
  async function usage(tree: TreeIdentityReport): Promise<Resources | undefined> {
    const rows: Sample[] = platform === 'darwin'
      ? JSON.parse((await probeProcess.runExecFile(helper, ['--usage'], { maxBuffer: Infinity })).stdout)
      : [...(await processIdentity.readProcessSamples(versionRoot)).values()];
    const members = new Set<number>();
    for (const identity of [tree.proxy, tree.agent]) {
      if (!identity || !rows.some(row => processIdentity.sameProcess(row, identity))) throw Error('Vendor tree changed during resource sampling');
      members.add(identity.pid);
    }
    // Windows uses 1 when a process has no identifiable tree Job.
    const groups = [tree.proxy.processGroupId, tree.agent!.processGroupId]
      .filter(id => platform !== 'win32' || id > 1);
    let before;
    do {
      before = members.size;
      for (const row of rows) if (members.has(row.parentPid) || groups.includes(row.processGroupId)) members.add(row.pid);
    } while (before !== members.size);
    const total = { bytes: 0, threads: 0, processes: 0, fileDescriptors: 0 };
    for (const row of rows.filter(row => members.has(row.pid))) {
      if (row.rssBytes === null || row.threads == null || row.fileDescriptors == null)
        return;
      total.bytes += row.rssBytes;
      total.threads += row.threads;
      total.processes++;
      total.fileDescriptors += row.fileDescriptors;
    }
    return total;
  }
  const declarations = new Map<string, Promise<{ actualHostBuild?: string; actualDriverVersion?: string; sdkVersion?: string; environment?: NodeJS.ProcessEnv }>>();
  const cliVersions = new Map<string, Promise<string>>();
  function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>) {
    const prior = cache.get(key);
    if (prior) return prior;
    const pending = load().catch(error => { cache.delete(key); throw error; });
    cache.set(key, pending);
    return pending;
  }
  return {
    async availableBytes() {
      // Diagnostics can be requested before the native helper is installed.
      // Admission itself must still pass the full kernel probe in measure().
      if (platform !== 'darwin' || !existsSync(helper)) return (availableBytes ?? freemem)();
      return (await availableKernelResources()).bytes;
    },
    async hostSessions(driverId: string, compatibilityVersion: string, request: HostRequest) {
      const file = join(versionRoot, 'sdk-capacity.json');
      if (!request.sessionConfiguration || !request.executable || !existsSync(file)) return;
      try {
        const driver = await cached(declarations, driverId, async () => {
          const installed = await probeProcess.runExecFile(process.execPath, [join(versionRoot, 'bin/driver-host.js'), '--session-version', driverId],
            { env: hostSystemEnvironment(platform), timeout: 5000, windowsHide: true });
          return JSON.parse(installed.stdout);
        });
        if (!driver.actualHostBuild || !driver.actualDriverVersion || !driver.sdkVersion) return;
        const cliVersion = await cached(cliVersions, await executableKey(request), async () => {
          const probe = cliVersionProbe(request.executable!, platform, driver.environment);
          const cli = await probeProcess.runExecFile(probe.program, probe.args, probe.options);
          return cli.stdout.trim().split(/\s+/).find(part => /^\d+[.]/.test(part)) ?? cli.stdout.trim();
        });
        const build = { source: 'realSdk' as const, driverId, compatibilityVersion, sdkVersion: driver.sdkVersion,
          cliVersion, authMode: request.account.registration.authMode, hostBuild: driver.actualHostBuild,
          sessionConfiguration: request.sessionConfiguration };
        const sessions = await readHostCapacity(file, build);
        if (sessions !== undefined) return { sessions, cohort: JSON.stringify(build) };
      } catch (error) {
        fault(error, { segment: 'host-capacity', callId: driverId });
      }
    },
    async measure(request: HostRequest) {
      const [available, key] = await Promise.all([availableKernelResources(), executableKey(request)]);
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

  async function availableKernelResources() {
    if (platform !== 'darwin') return { bytes: (availableBytes ?? freemem)() };
    const { stdout } = await probeProcess.runExecFile(helper, ['--capacity'], { maxBuffer: 8 * 1024 ** 2 });
    const sample: MacCapacity | unknown[] = JSON.parse(stdout);
    // An older, still-pinned helper returns its normal process listing for an
    // unknown flag. Keep the original count probe and conservative byte limit.
    if (Array.isArray(sample)) {
      const [limits, count] = await Promise.all([
        probeProcess.runExecFile('/usr/sbin/sysctl', ['-n', 'kern.maxproc', 'kern.maxfiles', 'kern.num_files']),
        probeProcess.runExecFile(helper, ['--count']),
      ]);
      const [maxProc, maxFiles, usedFiles] = limits.stdout.trim().split(/\s+/).map(Number);
      return { bytes: (availableBytes ?? freemem)(), processes: maxProc! - Number(count.stdout), fileDescriptors: maxFiles! - usedFiles! };
    }
    const { maxProc, processes, maxFiles, files } = sample;
    if (![maxProc, processes, maxFiles, files].every(n => Number.isSafeInteger(n) && n >= 0))
      throw Error('Invalid kernel capacity sample');
    return { bytes: availableBytes?.() ?? macLaunchBytes(sample, freemem()),
      processes: Math.floor(maxProc * 0.7) - processes, fileDescriptors: Math.floor(maxFiles * 0.7) - files };
  }
}

export async function sampleActiveTrees(hosts: ReadonlyMap<string, Host>, instanceRoot: string, versionRoot: string) {
  const current = (host: Host) => host.verified && !host.closing && host.child.connected && hosts.get(host.tree.launchId) === host;
  const live = [...hosts.values()].filter(current);
  if (!live.length) return [];
  const samples = await Promise.all(live.map(async host => {
    const entry = await readLaunch(instanceRoot, host.tree.launchId);
    const request: TreeChallenge = { tree: host.tree, kind: 'tree.challenge', challenge: randomUUID(),
      header: { ...host.header, requestId: randomUUID() } };
    const reply = entry?.proxy && current(host)
      ? await control.challengeTree(entry.controlSocket, request).catch(() => undefined) : undefined;
    return { host, entry, request, reply };
  }));
  // Sample after the challenges so a CLI that exited during its probe can be identified.
  const processes = await processIdentity.readProcessSnapshot(versionRoot);
  return samples.flatMap(({ host, entry, request, reply }) => {
    if (!current(host)) return [];
    if (!entry?.proxy || !isDeepStrictEqual(entry.tree, host.tree)) throw localFailure('EFFECT_UNKNOWN');
    if (!processIsLive(processes, entry.proxy) || (entry.agent && !processIsLive(processes, entry.agent))) return [];
    const identity = reply && processIdentity.verifyTreeIdentity(processes, recordedIdentity(entry), request, reply);
    if (!identity) throw localFailure('EFFECT_UNKNOWN');
    return [identity];
  });
}
