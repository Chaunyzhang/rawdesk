import * as probeProcess from './probe-process.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, win32 } from 'node:path';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import { agentEnvironment, type AccountProbeResult, localAgentNames as names, type LocalAgent } from '@rawdesk/contracts/harness';
import * as accountProbe from './account-probe.js';
import * as driverDeclarationMod from './driver-declaration.js';
import { hostSystemEnvironment } from './host-platform.js';
import { readRecord } from './inventory.js';
import { fault } from '@rawdesk/diagnostics/log';

type Driver = keyof typeof names;
export type SearchLocation = { platform: NodeJS.Platform; home: string; arch?: string; env: NodeJS.ProcessEnv };

export function agentPaths(driver: Driver, { platform, home, env, arch = process.arch }: SearchLocation) {
  const windows = platform === 'win32';
  const { join, isAbsolute } = windows ? win32 : posix;
  const bin = windows ? driver + '.exe' : driver;
  const directories = (env.PATH ?? env.Path ?? '').split(windows ? ';' : ':')
    .map(path => path.trim().replace(/^"(.*)"$/, '$1')).filter(path => isAbsolute(path));
  directories.push(join(home, '.local', 'bin'));
  if (windows) {
    const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    if (driver === 'codex') directories.push(join(local, 'Programs', 'OpenAI', 'Codex', 'bin'));
    directories.push(join(local, driver, 'bin'), join(local, 'Programs', driver), join(local, 'Microsoft', 'WinGet', 'Links'),
      join(home, 'scoop', 'shims'), join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm'));
  } else {
    directories.push(join(home, '.npm-global', 'bin'), join(home, '.volta', 'bin'), join(home, '.cargo', 'bin'));
    if (platform === 'darwin') directories.push('/opt/homebrew/bin');
    directories.push('/usr/local/bin', '/usr/bin');
  }
  const candidates = new Set<string>();
  for (const dir of directories) {
    candidates.add(join(dir, bin));
    if (windows && driver === 'codex') {
      // npm's .cmd is a shell wrapper. Launch its official native payload directly.
      const packageArch = arch === 'arm64' ? 'arm64' : 'x64';
      const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
      const pkg = join(dir, 'node_modules', '@openai', 'codex');
      const native = join('vendor', triple, 'codex', bin);
      candidates.add(join(pkg, 'node_modules', '@openai', 'codex-win32-' + packageArch, native));
      candidates.add(join(dir, 'node_modules', '@openai', 'codex-win32-' + packageArch, native));
      candidates.add(join(pkg, native));
    }
  }
  if (driver === 'codex' && platform === 'darwin') {
    candidates.add('/Applications/Codex.app/Contents/Resources/codex');
    candidates.add(join(home, 'Applications/Codex.app/Contents/Resources/codex'));
  }
  const configDir = driver === 'agy' ? join(home, '.gemini', 'antigravity-cli') :
    driver === 'codex' ? env.CODEX_HOME || join(home, '.codex') : join(home, '.claude');
  return { candidates, configDir };
}

async function firstExecutable(candidates: Set<string>, signal: AbortSignal) {
  for (const path of candidates) {
    if (signal.aborted) return;
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch { /* Continue to the next installation location. */ }
  }
}

export async function discoverAgents(root: string, versionRoot: string, execution: InstanceAddress,
  signal: AbortSignal, location: SearchLocation = { platform: process.platform, home: homedir(), env: process.env }) {
  const profiles = await readRecord<{ accounts?: Record<string, { driverId?: string; authMode?: string; executable?: string;
    configDir?: string; discovered?: boolean }> }>(join(root, 'execution.json'));
  async function readLogin(agent: LocalAgent) {
    const { registration: { driverId, configRef }, executable, configDir, version } = agent;
    let balance: Pick<NonNullable<Awaited<ReturnType<typeof accountProbe.installedAccountStatus>>>, 'ordinaryUsageAllowed' | 'credits'> | undefined;
    let details: Pick<AccountProbeResult, 'email' | 'resetCredits' | 'resetsAt'> | undefined;
    let windowIds: string[] | undefined;
    let subject: { subjectId: string; sourceRef: string } | undefined;
    if (!version || !agent.driverVersion) {
      agent.state = 'unavailable';
      agent.reason = !version ? '找到程序了，但读不到它的版本。' : '当前版本的工作台无法启动这个 Agent。';
    } else {
      const reading = await accountProbe.installedAccountStatus(root, versionRoot, { driverId, configDir, executable, version, accountRef: configRef }, signal, location.home)
        .catch(error => {
          if (!signal.aborted) fault(error, { segment: 'agent-account-status', callId: driverId, category: 'login' });
          return undefined;
        });
      signal.throwIfAborted();
      if (reading) {
        const { email, resetCredits, resetsAt } = reading;
        details = { ...(email && { email }), ...(resetCredits && { resetCredits }), ...(resetsAt && { resetsAt }) };
      }
      if (reading?.subjectId && reading.identitySource) subject = { subjectId: reading.subjectId, sourceRef: reading.identitySource };
      if (reading?.credits || typeof reading?.ordinaryUsageAllowed === 'boolean')
        balance = { ...(typeof reading.ordinaryUsageAllowed === 'boolean' && { ordinaryUsageAllowed: reading.ordinaryUsageAllowed }),
          ...(reading.credits && { credits: reading.credits }) };
      agent.observation = reading?.state ?? { accountRef: configRef, state: 'unknown', observedAtMs: Date.now(), sourceRef: `${driverId}/probe/${randomUUID()}` };
      if (reading?.state?.windows?.length) windowIds = [...new Set(reading.state.windows.map(w => w.windowId))];
      if (reading?.authenticated === true) agent.authenticated = true;
      if (reading?.state?.state === 'loginRequired') {
        agent.state = 'loginRequired';
        agent.authenticated = false;
        agent.reason = 'Agent 未登录，请登录。';
      } else if (reading?.state?.state === 'exhausted') {
        agent.state = 'exhausted';
        agent.reason = '这个 Agent 的常规额度已用完。';
      } else if (reading?.state?.state === 'available') {
        agent.state = 'available';
      } else {
        agent.reason = reading?.authenticated ? '额度查询失败，请刷新。' : '登录状态未知，请刷新。';
      }
    }
    return { agent, windowIds, subject, balance, ...(details && { details }) };
  }
  const found = await Promise.all((Object.keys(names) as Driver[]).map(async driverId => {
    const { candidates, configDir } = agentPaths(driverId, location);
    const executable = await firstExecutable(candidates, signal);
    if (!executable || signal.aborted) return;
    const configRef = 'local-agent-' + createHash('sha256').update(JSON.stringify([driverId, configDir])).digest('hex');
    const agent: LocalAgent = { name: names[driverId], executable, configDir, state: 'unknown',
      registration: { execution, driverId, configRef, authMode: 'subscription' } };
    const pathEnv = location.env.PATH ?? location.env.Path;
    const env = { ...hostSystemEnvironment(location.platform, location.env),
      ...(pathEnv !== undefined && { PATH: pathEnv }), ...agentEnvironment(driverId, configDir, location.home, root, location.platform) };
    const [version, declaration] = await Promise.all([
      probeProcess.probeOutput(executable, ['--version'], { cwd: root, timeout: 3000, env, signal })
        .then(stdout => /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.exec(stdout)?.[0]).catch(() => undefined),
      driverDeclarationMod.driverDeclaration(versionRoot, driverId, signal).catch(() => undefined),
    ]);
    if (signal.aborted) return;
    if (version) agent.version = version;
    if (declaration && 'actualDriverVersion' in declaration && typeof declaration.actualDriverVersion === 'string') {
      agent.driverVersion = declaration.actualDriverVersion;
    }
    const alternatives: LocalAgent[] = [];
    if (version && agent.driverVersion && driverId !== 'agy') {
      for (const [key, profile] of Object.entries(profiles?.accounts ?? {})) {
        if (!profile || profile.discovered || profile.driverId !== driverId || profile.executable !== executable ||
            (profile.authMode ?? 'subscription') !== 'subscription' || typeof profile.configDir !== 'string' ||
            !isAbsolute(profile.configDir) || profile.configDir === configDir || key === configRef) continue;
        alternatives.push({ ...agent, configDir: profile.configDir, registration: { ...agent.registration, configRef: key } });
      }
    }
    const [primary, alternates] = await Promise.all([readLogin(agent), Promise.all(alternatives.map(readLogin))]);
    const modelCapacities = version && agent.driverVersion && declaration?.modelCapacities;
    return { ...primary, ...(alternates.length && { alternates }), ...(modelCapacities && { modelCapacities }) };
  }));
  signal.throwIfAborted();
  return found.filter(entry => entry !== undefined);
}
