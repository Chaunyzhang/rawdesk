import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { platformLayout, type InstanceAddress } from '@rawdesk/contracts/base';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import { connectLocal, engineAt, listenLocal, localFailure, localInstanceRoot, localIpcPath,
  readLocalIdentity, socketDirectory, socketPath } from '@rawdesk/device-transport/local';
import { replaceFile } from '@rawdesk/process-platform/files';
import { bootId, readProcessSnapshot } from '@rawdesk/process-platform/process-identity';
import { resolveGitTools, wrapperMarker } from '@rawdesk/system-integrations/git/resolve';
import { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import { directVendorProcess, hostSystemEnvironment, windowsVendorJobMembers } from './host-platform.js';
import { readInventory, type InventoryEntry } from './inventory.js';
import { installationRoot, launchAgent, registerInstanceRoot } from './launchd.js';
import { selectedDirectory } from './runtime/launcher.js';
import type { RuntimeSupervisor } from './runtime/rollback.js';
import { liveDatabase } from './runtime/select.js';
import { installLocalIdentity } from './start.js';
import { resolveWorkspace } from './start-tree.js';

type Program = 'supervisor' | 'desktop' | 'cli';

type StopTarget = { process: ProcessIdentity; group?: boolean; onGone?: () => void };

export function reportErrors(errors: unknown[]) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(error =>
    error instanceof Error ? error.message : JSON.stringify(error)).join(' | '));
}

function sameProcess(a: ProcessIdentity, b: ProcessIdentity | undefined) {
  return b && a.pid === b.pid && a.startedAtUnixMicros === b.startedAtUnixMicros && a.processGroupId === b.processGroupId;
}

// A group can outlive both the proxy and its leader. A replacement leader or an
// older member disproves ownership of that group on this boot.
function liveTarget(target: StopTarget, snapshot: ReadonlyMap<number, ProcessIdentity>) {
  const p = target.process;
  if (!p || !Number.isSafeInteger(p.pid) || p.pid <= 1 || !Number.isSafeInteger(p.parentPid) || p.parentPid < 0 ||
      !Number.isSafeInteger(p.processGroupId) || p.processGroupId <= 0 || !Number.isSafeInteger(p.startedAtUnixMicros) ||
      p.startedAtUnixMicros <= 0 || (target.group && p.processGroupId !== p.pid)) throw localFailure('INSTANCE_MISMATCH');
  const leader = snapshot.get(p.pid);
  if (leader && !sameProcess(p, leader)) return false;
  if (!target.group) return !!leader;
  const members = [...snapshot.values()].filter(member => member.processGroupId === p.pid);
  return members.length > 0 && members.every(member => member.startedAtUnixMicros >= p.startedAtUnixMicros);
}

export async function reapProcesses(version: string, targets: StopTarget[]) {
  if (!targets.length) return;
  const errors: unknown[] = [];
  let pending: StopTarget[] = [];
  function stillRunning(target: StopTarget, snapshot: ReadonlyMap<number, ProcessIdentity>) {
    const live = liveTarget(target, snapshot);
    if (!live) target.onGone?.();
    return live;
  }
  const snapshot = await readProcessSnapshot(version);
  for (const target of targets) {
    try {
      if (!stillRunning(target, snapshot)) continue;
      process.kill(target.group ? -target.process.pid : target.process.pid, 'SIGKILL');
      pending.push(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') pending.push(target);
      else errors.push(error);
    }
  }
  const deadline = performance.now() + 5000;
  while (pending.length && performance.now() < deadline) {
    await delay(25);
    const next = await readProcessSnapshot(version);
    pending = pending.filter(target => {
      try { return stillRunning(target, next); }
      catch (error) { errors.push(error); return false; }
    });
  }
  if (pending.length) errors.push(new Error('Timed out stopping instance processes ' + pending.map(t => t.process.pid).join(', ')));
  reportErrors(errors);
}

export async function waitForDevStop<T>(operation: Promise<T>, ms = 10000) {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for development stop')), ms);
    })]);
  } finally { clearTimeout(timer!); }
}

// Only a missing instance or a non-directory path component is an addressing error.
function requireInstancePath<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw localFailure('INSTANCE_MISMATCH');
    throw error;
  }
}

function endpoint(home: string, instanceId: string) {
  if (!isAbsolute(home) || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) throw localFailure('INSTANCE_MISMATCH');
  const instanceRoot = localInstanceRoot(home, instanceId);
  // Callers verify the persisted identity before using this address.
  if (!requireInstancePath(() => statSync(instanceRoot).isDirectory() &&
      (basename(realpathSync.native(instanceRoot)) === instanceId || lstatSync(instanceRoot).isSymbolicLink()))) {
    throw localFailure('INSTANCE_MISMATCH');
  }
  return { instanceId, instanceRoot };
}

function sameInstance(a: InstanceAddress, b: InstanceAddress) {
  return a.instanceId === b.instanceId && a.deviceId === b.deviceId;
}

// The native launcher and Electron both derive their paths from this home and the explicit ID.
export function allocateDevInstance(home = homedir(), customRoot?: string) {
  if (!isAbsolute(home)) throw localFailure('INVALID_ARGUMENT');
  const instanceId = 'dev-' + randomUUID();
  const instanceRoot = localInstanceRoot(home, instanceId);
  if (process.platform !== 'darwin') {
    if (customRoot) throw new Error('A custom development root requires the macOS installer');
    mkdirSync(dirname(instanceRoot), { recursive: true });
    mkdirSync(instanceRoot, { mode: 0o700 });
    return installLocalIdentity({ instanceId, instanceRoot });
  }
  const root = installationRoot(instanceId, home, customRoot ?? instanceRoot);
  mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
  if (customRoot && existsSync(root)) {
    if (!statSync(root).isDirectory() || readdirSync(root).length) throw new Error('Choose an empty development instance directory');
    chmodSync(root, 0o700);
  } else mkdirSync(root, { mode: 0o700 });
  const address = registerInstanceRoot(instanceId, home, root);
  try { return installLocalIdentity(address); }
  catch (error) {
    if (lstatSync(address.instanceRoot).isSymbolicLink()) unlinkSync(address.instanceRoot);
    throw error;
  }
}

function childEnvironment(inherited: NodeJS.ProcessEnv, home: string, instanceId: string, supervisor = false) {
  // The supervisor needs the owner's Codex directory for discovery. Do not inherit
  // instance selection, vendor session tokens, MCP credentials or executable preloads.
  const env: Record<string, string> = { HOME: home, RAWDESK_INSTANCE_ID: instanceId };
  if (supervisor && inherited.CODEX_HOME) env.CODEX_HOME = inherited.CODEX_HOME;
  for (const name of Object.keys(inherited)) {
    if (['LANG', 'TZ', 'TERM', 'USER', 'LOGNAME', '__CF_USER_TEXT_ENCODING'].includes(name) || name.startsWith('LC_')) {
      const value = inherited[name];
      if (value !== undefined) env[name] = value;
    }
  }
  Object.assign(env, hostSystemEnvironment(process.platform, inherited));
  env.PATH = (inherited.PATH ?? '').split(delimiter)
    .filter(directory => isAbsolute(directory) &&
      lstatSync(join(directory, wrapperMarker), { throwIfNoEntry: false }) === undefined).join(delimiter);
  return env;
}

export function openDevInstance(instanceId: string, home = homedir()) {
  if (instanceId.toLowerCase() === 'prod') throw localFailure('INSTANCE_MISMATCH');
  const own = Object.freeze(endpoint(home, instanceId));
  const { instanceRoot } = own;
  const instance = Object.freeze(requireInstancePath(() => readLocalIdentity(own)).instance);
  const wrappers = join(instanceRoot, 'wrappers');
  const sessions = join(instanceRoot, 'sessions');

  function sessionDirectory(sessionId: string) {
    const dir = join(sessions, 'session-' + encodeURIComponent(sessionId));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  function target(explicit: string = instanceId) {
    if (explicit !== instanceId && explicit !== 'prod') throw localFailure('INSTANCE_MISMATCH');
    const selected = endpoint(home, explicit);
    requireInstancePath(() => readLocalIdentity(selected));
    return selected;
  }

  const root = realpathSync.native(instanceRoot);
  const layout = platformLayout();
  const agent = layout.serviceManager === 'launchd' ? launchAgent(instanceId, home, root) : undefined;
  const keyLabel = 'com.rawdesk.keyagent.' + createHash('sha256').update(instanceId).digest('hex');
  const keyService = agent && { service: agent.domain + '/' + keyLabel, plist: join(root, keyLabel + '.plist') };
  function scheduledTask() {
    const system = join(process.env.SystemRoot!, 'System32');
    const user = execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'],
      { encoding: 'utf8', windowsHide: true });
    const sid = /,"(S-\d+(?:-\d+)+)"\s*$/i.exec(user)?.[1];
    if (!sid) throw localFailure('ACCESS_DENIED');
    return { program: join(system, 'schtasks.exe'), task: 'RawDesk-' + sid + '-' + instanceId };
  }
  function windowsTaskActive(task: string) {
    // Task Scheduler COM reports locale-independent task states, including queued.
    const ps = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const query = [
      "$ErrorActionPreference = 'Stop'",
      "$scheduler = New-Object -ComObject 'Schedule.Service'",
      '$scheduler.Connect()',
      "$folder = $scheduler.GetFolder('\\')",
      'foreach ($task in $folder.GetTasks(1)) {',
      '  if ($task.Name -eq $env:RAWDESK_QUERY_TASK) { [int]$task.State; return }',
      '}',
      "'absent'",
    ].join('\n');
    const state = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', query], {
      env: { ...hostSystemEnvironment(), RAWDESK_QUERY_TASK: task }, encoding: 'utf8', timeout: 5000, windowsHide: true,
    }).trim();
    if (state === '2' || state === '4') return true;
    if (state === 'absent' || state === '1' || state === '3') return false;
    throw new Error('Unknown scheduled task state: ' + state);
  }
  async function stopNativeService() {
    if (layout.serviceManager === 'systemdUser') {
      const unit = 'rawdesk-' + instanceId + '.service';
      const state = execFileSync('/usr/bin/systemctl', ['--user', 'show', '-p', 'LoadState', '-p', 'ActiveState', unit],
        { encoding: 'utf8', timeout: 5000 });
      if (/^LoadState=not-found$/m.test(state) || /^ActiveState=(inactive|failed)$/m.test(state)) return;
      execFileSync('/usr/bin/systemctl', ['--user', 'stop', unit], { timeout: 15000 });
      return;
    }
    const { program, task } = scheduledTask();
    if (!windowsTaskActive(task)) return;
    try { execFileSync(program, ['/End', '/TN', task], { timeout: 15000, windowsHide: true }); }
    catch (error) {
      if (windowsTaskActive(task)) throw error;
      return;
    }
    const deadline = performance.now() + 5000;
    while (windowsTaskActive(task)) {
      if (performance.now() >= deadline) throw new Error('Scheduled task still active: ' + task);
      await delay(50);
    }
  }
  function serviceState(service: string) {
    const result = spawnSync('/bin/launchctl', ['print', service], { encoding: 'utf8', timeout: 5000 });
    if (result.error) throw result.error;
    if (result.status === 113) return undefined; // launchd's "Could not find service"
    if (result.status !== 0) throw new Error('launchctl print ' + service + ': ' + (result.stderr.trim() || result.signal));
    return result.stdout;
  }
  function startServices() {
    if (layout.serviceManager === 'systemdUser') {
      execFileSync('/usr/bin/systemctl', ['--user', 'start', 'rawdesk-' + instanceId + '.service'], { stdio: 'inherit' });
      return;
    }
    if (!agent || !keyService) {
      const task = scheduledTask();
      execFileSync(task.program, ['/Run', '/TN', task.task], { stdio: 'inherit', windowsHide: true });
      return;
    }
    for (const job of [keyService, agent]) {
      if (serviceState(job.service) === undefined) execFileSync('/bin/launchctl', ['bootstrap', agent.domain, job.plist], { stdio: 'inherit' });
    }
  }
  const current = join(root, layout.instanceFiles.current);
  const versionRoot = async () => process.platform === 'win32' ? join(root, await selectedDirectory(root)) : current;
  const hostDirectory = join(root, 'dev-driver-hosts');
  const serviceDirectory = join(root, 'dev-service-processes');
  const stopService = 'dev-stop';
  let boot: string | undefined;
  const bootSession = async (directory?: string) => boot ??= agent
    ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim()
    : await bootId(directory ?? await versionRoot());

  // Keep the identity across concurrent stops and retries. Once bootout has
  // removed a job, launchctl can no longer identify its still-exiting group.
  async function rememberService(service: 'supervisor' | 'keyagent', p: ProcessIdentity, version?: string) {
    mkdirSync(serviceDirectory, { recursive: true, mode: 0o700 });
    const mark = [service, p.pid, p.processGroupId, p.startedAtUnixMicros].join('.');
    writeFileSync(join(serviceDirectory, mark), await bootSession(version), { mode: 0o600 });
  }

  // Key agents and earlier guardians only publish their PID through launchd.
  // Bracket the kernel snapshot with the job's PID so a replacement is observed.
  async function rememberRunningJob(name: 'supervisor' | 'keyagent', service: string, state: string) {
    const jobPid = (output: string) => /^\s*pid = (\d+)$/m.exec(output)?.[1];
    const deadline = performance.now() + 5000;
    for (;;) {
      const pid = jobPid(state);
      if (!pid) {
        if (/^\s*state = running$/m.test(state)) throw new Error('Missing running PID for ' + service);
        return;
      }
      const p = (await readProcessSnapshot(await versionRoot())).get(Number(pid));
      const next = serviceState(service);
      if (next === undefined) return;
      if (jobPid(next) === pid) {
        if (!p) throw new Error('Missing kernel identity for ' + service + ' pid=' + pid);
        await rememberService(name, p);
        return;
      }
      if (performance.now() >= deadline) throw new Error('Changing PID while stopping ' + service);
      state = next;
    }
  }

  async function waitForServicesToExit() {
    const deadline = performance.now() + 10000;
    let bootStartMicros: number | undefined;
    async function matchesBoot(recordedBoot: string, start: number) {
      if (recordedBoot) return recordedBoot === await bootSession();
      if (!agent) return false;
      // Empty markers from earlier versions carry only the kernel start timestamp.
      if (bootStartMicros === undefined) {
        const time = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' });
        const parts = /\bsec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)/.exec(time);
        if (!parts) throw new Error('Cannot read macOS boot time: ' + time.trim());
        bootStartMicros = Number(parts[1]) * 1_000_000 + Number(parts[2]);
      }
      return start >= bootStartMicros;
    }
    for (;;) {
      const marks = await readdir(serviceDirectory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      if (!marks.length) return;
      let snapshot: Awaited<ReturnType<typeof readProcessSnapshot>> | undefined;
      const remaining: string[] = [];
      for (const mark of marks) {
        const match = /^(supervisor|keyagent)\.(\d+)\.(\d+)\.(\d+)$/.exec(mark);
        if (!match) throw new Error('Invalid development service identity: ' + mark);
        const [, service, pidText, groupText, startText] = match;
        const pid = Number(pidText), group = Number(groupText), start = Number(startText);
        const file = join(serviceDirectory, mark);
        const recordedBoot = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined; // A concurrent stop already cleared it.
        });
        if (recordedBoot === undefined) continue;
        if (!await matchesBoot(recordedBoot, start)) {
          await rm(file, { force: true });
          continue;
        }
        snapshot ??= await readProcessSnapshot(await versionRoot());
        const live = snapshot.get(pid);
        // launchd gives each job its own group. Engines can outlive their guardian.
        // A directly started guardian can share its caller's group.
        const groupMembers = group === pid && (!live || live.startedAtUnixMicros === start)
          ? [...snapshot.values()].filter(p => p.processGroupId === group) : [];
        const members = groupMembers.some(p => p.startedAtUnixMicros < start) ? [] : groupMembers;
        if (live?.startedAtUnixMicros === start && !members.includes(live)) members.push(live);
        if (!members.length) await rm(file, { force: true });
        for (const p of members) remaining.push(service + ' pid=' + p.pid + ' pgid=' + p.processGroupId + ' start=' + p.startedAtUnixMicros);
      }
      if (remaining.length) {
        if (performance.now() >= deadline) throw new Error('Timed out stopping ' + instanceId + ': ' + remaining.join(', '));
        await delay(50);
      }
    }
  }

  async function stopServices() {
    const errors: unknown[] = [];
    // Ask the live guardian while its kernel-authenticated proxy connection still exists.
    try {
      const receipt = await waitForDevStop(engineAt(own, stopService).command({ commandId: randomUUID(),
        method: 'dev.stop', protocolMajor: 1, target: instance, params: {} }), 15000);
      if (receipt.status !== 'applied' || receipt.errors?.length) errors.push(new Error(
        receipt.errors?.join(' | ') || 'Development guardian stop was not acknowledged'));
    } catch (error) {
      if ((error as { error?: { code: string } }).error?.code !== 'HOST_OFFLINE') errors.push(error);
    }
    if (agent && keyService) {
      for (const [job, name] of [[agent, 'supervisor'], [keyService, 'keyagent']] as const) {
        try {
          const state = serviceState(job.service);
          if (state === undefined) continue;
          try { await rememberRunningJob(name, job.service, state); } catch (error) { errors.push(error); }
          try { execFileSync('/bin/launchctl', ['bootout', job.service], { timeout: 15000 }); }
          catch (error) { if (serviceState(job.service) !== undefined) throw error; }
        } catch (error) { errors.push(error); }
      }
      try { await waitForServicesToExit(); } catch (error) { errors.push(error); }
      try { await reconcileTrees(errors); } catch (error) { errors.push(error); }
      for (const job of [agent, keyService]) {
        try { if (serviceState(job.service) !== undefined) throw new Error('Service still registered: ' + job.service); }
        catch (error) { errors.push(error); }
      }
    } else {
      try { await stopNativeService(); } catch (error) { errors.push(error); }
      try { await waitForServicesToExit(); } catch (error) { errors.push(error); }
      try { await reconcileTrees(errors); } catch (error) { errors.push(error); }
    }
    reportErrors(errors);
  }

  async function reconcileTrees(errors: unknown[]) {
    // A draining guardian can still publish detached processes after bootout.
    const entries = (await readInventory(root).catch(error => { errors.push(error); return []; }))
      .filter(entry => sameInstance(entry.execution, instance));
    const files = (await readdir(hostDirectory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') errors.push(error);
      return [];
    })).filter(name => name.endsWith('.json'));
    if (entries.some(e => e.proxy || e.agent) || files.length) {
      const version = await versionRoot();
      const [boot, snapshot] = await Promise.all([bootSession(version), readProcessSnapshot(version)]);
      const targets: StopTarget[] = [];
      for (const entry of entries) {
        if (entry.bootId !== boot) continue;
        if (entry.controlSocket !== localIpcPath(join(socketDirectory(own), entry.tree.launchId), 'control.sock')) {
          errors.push(new Error('INSTANCE_MISMATCH: control socket for ' + entry.tree.launchId)); continue;
        }
        const proxy = entry.proxy;
        const vendor = entry.agent ?? (proxy && directVendorProcess(snapshot, proxy));
        if (proxy && process.platform === 'win32') {
          for (const member of windowsVendorJobMembers(snapshot, proxy, vendor)) targets.push({ process: member });
        } else if (vendor) targets.push({ process: vendor, group: process.platform !== 'win32' });
        if (proxy) targets.push({ process: proxy });
      }
      for (const name of files) {
        try {
          const file = join(hostDirectory, name);
          const saved = JSON.parse(await readFile(file, 'utf8'));
          if (!sameInstance(saved.instance, instance) || typeof saved.bootId !== 'string' || !saved.bootId)
            throw localFailure('INSTANCE_MISMATCH');
          if (saved.bootId === boot) {
            targets.push({ process: saved.host, onGone: () => rmSync(file, { force: true }) });
          } else await rm(file, { force: true });
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(error); }
      }
      try { await reapProcesses(version, targets); }
      catch (error) { errors.push(error); }
    }
  }

  async function launch(program: Program, args: string[] = [], explicit?: string, inherited = process.env) {
    const selected = target(explicit);
    if ((program === 'supervisor' && selected.instanceId !== instanceId) ||
        args.some(arg => /^--instance(?:-root)?(?:=|$)/.test(arg))) throw localFailure('INSTANCE_MISMATCH');
    if (program !== 'cli' && args.length) throw localFailure('INVALID_ARGUMENT');
    const env = childEnvironment(inherited, home, selected.instanceId, program === 'supervisor');
    if (program === 'supervisor') {
      mkdirSync(wrappers, { recursive: true, mode: 0o700 });
      writeFileSync(join(wrappers, wrapperMarker), '', { flag: 'a', mode: 0o600 });
      const tools = await resolveGitTools(env.PATH);
      env.RAWDESK_GIT = tools.git;
      env.RAWDESK_GH = tools.gh;
      env.PATH = [wrappers, env.PATH].filter(Boolean).join(delimiter);
      env.RAWDESK_SESSION_DIR = sessions;
    }
    return { file: join(selected.instanceRoot, layout.instanceFiles.launcher),
      args: ['--instance=' + selected.instanceId, program, ...args], env };
  }

  return {
    instance, instanceRoot, target, launch,
    connect: async (explicit?: string) => connectLocal(target(explicit)),
    get service() { return agent?.label ?? (layout.serviceManager === 'systemdUser' ? 'rawdesk-' + instanceId + '.service' : scheduledTask().task); },
    startServices, stopServices,
    async reapTree(entry: InventoryEntry, guardianVersion?: string) {
      if (!sameInstance(entry.execution, instance) || entry.bootId !== await bootSession(guardianVersion) ||
          entry.controlSocket !== localIpcPath(join(socketDirectory(own), entry.tree.launchId), 'control.sock')) throw localFailure('INSTANCE_MISMATCH');
      const version = guardianVersion ?? await versionRoot();
      const targets = entry.proxy && process.platform === 'win32'
        ? windowsVendorJobMembers(await readProcessSnapshot(version), entry.proxy, entry.agent).map(process => ({ process }))
        : entry.agent ? [{ process: entry.agent, group: process.platform !== 'win32' }] : [];
      return reapProcesses(version, [...targets,
        ...(entry.proxy ? [{ process: entry.proxy }] : [])]);
    },
    async recordHost(pid: number, guardianVersion?: string) {
      const version = guardianVersion ?? await versionRoot();
      const currentBoot = await bootSession(version);
      const host = (await readProcessSnapshot(version)).get(pid);
      if (!host || host.parentPid !== process.pid ||
          (process.platform !== 'win32' && host.processGroupId !== pid)) throw localFailure('INSTANCE_MISMATCH');
      mkdirSync(hostDirectory, { recursive: true, mode: 0o700 });
      const file = join(hostDirectory, pid + '-' + host.startedAtUnixMicros + '.json');
      const temp = file + '.' + randomUUID();
      try {
        await writeFile(temp, JSON.stringify({ instance, bootId: currentBoot, host }), { flag: 'wx', mode: 0o600, flush: true });
        if (process.platform === 'win32') await replaceFile(temp, file, version);
        else await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
      return () => rm(file, { force: true });
    },
    async serveStop(stop: () => Promise<void>, shutdown: () => void, guardianVersion?: string) {
      const version = guardianVersion ?? await versionRoot();
      const guardian = (await readProcessSnapshot(version)).get(process.pid);
      if (!guardian) throw new Error('Missing kernel identity for development guardian ' + process.pid);
      await rememberService('supervisor', guardian, version);
      if (process.platform !== 'win32' && process.env.RAWDESK_SUPERVISOR_LOCK_FD !== undefined) {
        rmSync(socketPath(own, stopService), { force: true });
      }
      return listenLocal(own, stopService, async function* ({ kind, request }) {
        if (kind !== 'command' || request.method !== 'dev.stop') throw localFailure('INVALID_ARGUMENT');
        let errors: string[] = [];
        try { await stop(); }
        catch (error) { errors = [error instanceof Error ? error.message : JSON.stringify(error)]; }
        // listenLocal writes this receipt before resuming the generator. A directly
        // launched guardian must also close its engines after acknowledging stop.
        try { yield { status: 'applied', errors }; }
        finally { if (!agent || serviceState(agent.service) === undefined) shutdown(); }
      });
    },
    firstInstall(repository: string, commit: string, source?: string) {
      if (!agent) throw new Error('Install the signed native build before starting a development instance');
      const script = 'packages/system-integrations/native/macos/key-agent/install.sh';
      const checkout = resolve(import.meta.dirname, '../../../..');
      const installer = join(existsSync(join(checkout, script)) ? checkout : resolve(source ?? process.cwd()), script);
      execFileSync(installer, ['first-install', instanceId, root, repository, commit, 'simulated', ...(source ? [resolve(source)] : [])],
        { env: childEnvironment(process.env, home, instanceId, true), stdio: 'inherit' });
    },
    async requestCandidate(worldId: string, reference: string) {
      if (!worldId || !reference) throw localFailure('INVALID_ARGUMENT');
      const path = join(root, devCandidateFile);
      const temp = path + '.' + randomUUID();
      try {
        await writeFile(temp, JSON.stringify({ instanceId, worldId, reference }), { flag: 'wx', mode: 0o600, flush: true });
        if (process.platform === 'win32') await replaceFile(temp, path);
        else await rename(temp, path);
      } finally { await rm(temp, { force: true }); }
    },
    current: join(instanceRoot, layout.instanceFiles.current),
    userData: join(instanceRoot, 'desktop'),
    logs: join(instanceRoot, 'logs'),
    backups: join(instanceRoot, 'baselines'),
    get sockets() { return socketDirectory(own); },
    loopback: { host: '127.0.0.1', port: 0 } as const,
    wrappers,
    sessionDirectory,
    // The authenticated tree reports the OS-assigned port after binding. Keep the bearer
    // path in the session transport; only the public socket address belongs in this file.
    async recordSessionEndpoint(peer: InstanceAddress, sessionId: string, port: number) {
      if (!sameInstance(peer, instance)) throw localFailure('INSTANCE_MISMATCH');
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw localFailure('INVALID_ARGUMENT');
      const file = join(sessionDirectory(sessionId), 'endpoint.json');
      const temp = file + '.' + randomUUID();
      try {
        const windows = process.platform === 'win32';
        await writeFile(temp, JSON.stringify({ ...instance, host: '127.0.0.1', port }),
          { flag: 'wx', mode: 0o600, ...(windows && { flush: true }) });
        if (windows) await replaceFile(temp, file);
        else await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
    },
    database: (worldId: string) => liveDatabase(instanceRoot, { ...instance, worldId }),
    // Task-36 provisions one control key and one build key per instance.
    ownerKeyTag: (_controlId?: string) => keyLabel + '/control',
    buildKeyTag: keyLabel + '/build',
    worktreeHolder(env: NodeJS.ProcessEnv) {
      if (env.RAWDESK_INSTANCE_ID !== instanceId) throw localFailure('INSTANCE_MISMATCH');
      const { RAWDESK_GIT: git, RAWDESK_GH: gh } = env;
      if (!git || !gh || !isAbsolute(git) || !isAbsolute(gh)) throw localFailure('INVALID_ARGUMENT');
      return createWorktreeHolder(instanceRoot, instance, { git, gh }, resolveWorkspace, env);
    },
    selectCandidate(runtime: RuntimeSupervisor, prepared: Parameters<RuntimeSupervisor['select']>[0]) {
      if (!sameInstance(runtime.instance, instance) ||
          !requireInstancePath(() => statSync(runtime.root).isDirectory() &&
            realpathSync.native(runtime.root) === realpathSync.native(instanceRoot))) {
        throw localFailure('INSTANCE_MISMATCH');
      }
      return runtime.select(prepared);
    },
    // Resolve a live handle through the tree owner (including after reconnection).
    // A stale inventory PID or a handle for a different launch must never receive a signal.
    async stopTrees(attach: (entry: InventoryEntry) => Promise<{
      execution: InstanceAddress; tree: InventoryEntry['tree']; stopAndWait(): Promise<void>;
    }>) {
      const entries = await readInventory(instanceRoot);
      const owned = entries.filter(entry => sameInstance(entry.execution, instance));
      const stops = await Promise.allSettled(owned.map(async entry => {
        const handle = await attach(entry);
        if (!sameInstance(handle.execution, instance) || !isDeepStrictEqual(handle.tree, entry.tree)) {
          throw localFailure('INSTANCE_MISMATCH');
        }
        await handle.stopAndWait();
      }));
      reportErrors(stops.flatMap(result => result.status === 'rejected' ? [result.reason] : []));
    },
  };
}

export const devCandidateFile = 'dev-candidate.json';

export function requestedDevCandidate(root: string, instanceId: string) {
  try {
    const choice = JSON.parse(readFileSync(join(root, devCandidateFile), 'utf8'));
    if (choice.instanceId !== instanceId) throw localFailure('INSTANCE_MISMATCH');
    return choice as { worldId: string; reference: string };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function installedInstanceId(file: string, home: string) {
  const instances = dirname(localInstanceRoot(home, 'prod'));
  if (!existsSync(instances)) return;
  const versions = resolve(dirname(file), '../../../../..');
  const record = join(dirname(versions), 'updater-installation.json');
  if (basename(versions) === 'versions' && existsSync(record)) {
    const payload = JSON.parse(Buffer.from(JSON.parse(readFileSync(record, 'utf8')).payload, 'base64').toString('utf8'));
    const own = endpoint(home, payload.instanceId);
    if (realpathSync.native(own.instanceRoot) !== dirname(versions)) throw localFailure('INSTANCE_MISMATCH');
    return own.instanceId;
  }
  const path = relative(realpathSync.native(instances), file);
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) {
    const [id, directory, entry] = path.split(sep);
    if (directory === 'versions' && entry) return id;
  }
}

// From a checkout: allocate once, install a build for that ID, then reuse the ID on each run.
// dev-instance.js <dev-id> [--instance=prod] supervisor|desktop|cli [arguments ...]
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === 'allocate' && args.length <= 2) {
    process.stdout.write(allocateDevInstance(homedir(), args[1]).instanceId + '\n');
  } else {
    // An installed development package knows its ID from its versions directory.
    const id = installedInstanceId(import.meta.filename, homedir()) ?? args.shift();
    let explicit: string | undefined;
    if (args[0] === '--instance') {
      args.shift();
      explicit = args.shift() ?? '';
    } else if (args[0]?.startsWith('--instance=')) {
      explicit = args.shift()!.slice('--instance='.length);
    }
    const program = args.shift();
    if (!id || explicit === '') throw localFailure('INSTANCE_MISMATCH');
    const dev = openDevInstance(id);
    if (['first-install', 'start', 'stop', 'select-candidate'].includes(program ?? '')) {
      if (explicit !== undefined && explicit !== id) throw localFailure('INSTANCE_MISMATCH');
      if (program === 'first-install' && (args.length === 2 || args.length === 3)) dev.firstInstall(args[0]!, args[1]!, args[2]);
      else if (program === 'start' && !args.length) dev.startServices();
      else if (program === 'stop' && !args.length) await dev.stopServices();
      else if (program === 'select-candidate' && args.length === 2) await dev.requestCandidate(args[0]!, args[1]!);
      else throw localFailure('INVALID_ARGUMENT');
    } else {
      if (program !== 'supervisor' && program !== 'desktop' && program !== 'cli') {
        throw new Error('Expected allocate [ABS_ROOT] or ID first-install|start|stop|select-candidate|supervisor|desktop|cli');
      }
      const command = await dev.launch(program, args, explicit);
      if (process.platform !== 'win32') process.execve!(command.file, [command.file, ...command.args], command.env);
      else {
        const child = spawn(command.file, command.args, { env: command.env, stdio: 'inherit' });
        const [code] = await once(child, 'exit');
        process.exitCode = code ?? 1;
      }
    }
  }
}
