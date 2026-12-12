import { fork, spawn, type SpawnOptions } from 'node:child_process';
import { homedir } from 'node:os';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import { sameProcess } from '@rawdesk/process-platform/process-identity';
import { basename, dirname } from 'node:path';
import { collectChildExit } from '@rawdesk/diagnostics/crash';
import { processDiagnostics } from '@rawdesk/diagnostics/log';

export function hostSystemEnvironment(platform: NodeJS.Platform = process.platform, inherited = process.env): NodeJS.ProcessEnv {
  const names = platform === 'win32'
    ? ['SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'ComSpec', 'PATHEXT']
    : platform === 'linux' ? ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] : [];
  const environment: NodeJS.ProcessEnv = {};
  if (['SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION', 'WSL_DISTRO_NAME', 'WSL_INTEROP'].some(key => inherited[key]) ||
      /^(1|true)$/i.test(inherited.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? '')) environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  for (const name of names) {
    const value = inherited[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

export function forkDriverHost(file: string, args: string[], environment: NodeJS.ProcessEnv, cwd?: string) {
  // The host writes its own diagnostics under the same instance root; the
  // supervisor collects its exit if it dies without being asked to.
  const diagnostics = processDiagnostics();
  const build = basename(cwd ?? dirname(dirname(file)));
  const options: SpawnOptions = { cwd, env: { ...hostSystemEnvironment(), HOME: homedir(), ...environment,
    ...(diagnostics && { RAWDESK_DIAGNOSTICS_ROOT: diagnostics.root, RAWDESK_BUILD: build }) }, detached: true,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'] };
  const child = process.platform === 'win32' ? spawn(process.execPath, [file, ...args], { ...options, windowsHide: true })
    : fork(file, args, { ...options, execArgv: [] });
  if (diagnostics) child.once('exit', (code, signal) => {
    const crashId = collectChildExit(diagnostics.root, { component: 'driver-host', pid: child.pid, build, exitCode: code, signal,
      collectedBy: 'supervisor', expected: child.killed });
    if (crashId) diagnostics.note({ kind: 'crash', segment: 'driver-host-exit', code: signal ?? 'exit-' + code, reason: crashId });
  });
  return child;
}

export function directVendorProcess(processes: ReadonlyMap<number, ProcessIdentity>, proxy: ProcessIdentity,
  platform: NodeJS.Platform = process.platform) {
  const live = processes.get(proxy.pid);
  if (!live || !sameProcess(live, proxy)) return;
  const children = [...processes.values()].filter(p => p.parentPid === proxy.pid &&
    (platform === 'win32' ? p.processGroupId === proxy.pid : p.pid === p.processGroupId));
  if (platform === 'win32' && children.length !== 1) return;
  return children[0];
}

export function vendorDescendants(processes: ReadonlyMap<number, ProcessIdentity>, proxy: ProcessIdentity,
  agent: ProcessIdentity, platform: NodeJS.Platform = process.platform) {
  const proxyNow = processes.get(proxy.pid);
  const agentNow = processes.get(agent.pid);
  const sameJob = agent.processGroupId === proxy.pid && (!proxyNow || sameProcess(proxyNow, proxy));
  const reusedParent = agentNow && !sameProcess(agentNow, agent) ? agentNow : undefined;
  return [...processes.values()].filter(p => {
    if (p.pid === proxy.pid || p.pid === agent.pid) return false;
    const beforeReuse = !reusedParent || p.startedAtUnixMicros < reusedParent.startedAtUnixMicros;
    if (p.parentPid === agent.pid && beforeReuse) return true;
    if (p.processGroupId !== agent.processGroupId) return false;
    if (platform === 'win32') return sameJob && p.startedAtUnixMicros >= proxy.startedAtUnixMicros;
    return agent.processGroupId !== agent.pid || beforeReuse;
  });
}

export function windowsVendorJobMembers(processes: ReadonlyMap<number, ProcessIdentity>, proxy: ProcessIdentity,
  agent?: ProcessIdentity) {
  const proxyNow = processes.get(proxy.pid);
  if (proxyNow && !sameProcess(proxyNow, proxy)) return [];
  return [...processes.values()].filter(p => p.pid !== proxy.pid && ((agent && sameProcess(p, agent)) ||
    (proxy.processGroupId === proxy.pid && p.processGroupId === proxy.pid && p.startedAtUnixMicros >= proxy.startedAtUnixMicros)));
}
