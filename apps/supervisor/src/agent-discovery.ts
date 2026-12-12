import * as probeProcess from './probe-process.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, stat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { directoryIdentity, subscriptionDirectory } from './cold-start.js';
import { readRecord } from './inventory.js';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import { loginObservationFor, prepareAgentEnvironment, type LoginObservationCapabilities, localAgentNames as names, type LocalAgent } from '@rawdesk/contracts/harness';
import * as accountProbe from './account-probe.js';
import * as driverDeclarationMod from './driver-declaration.js';
import { hostSystemEnvironment } from './host-platform.js';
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
    driver === 'codex' ? env.CODEX_HOME || join(home, '.codex') : env.CLAUDE_CONFIG_DIR || join(home, '.claude');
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

// A device already serving an agy subscription keeps that official data directory.
// Compare directory identities only. The private customization home is independent.
async function existingAgyDirectory(root: string, execution: InstanceAddress, managed: string, personal: string) {
  const pin = await readRecord(join(subscriptionDirectory(root, execution, 'agy'), 'source.json'));
  if (!pin) return managed;
  const document = await readRecord<{ accounts?: Record<string, { driverId?: string; configDir?: string }> }>(join(root, 'execution.json'));
  const candidates = [managed, ...Object.values(document?.accounts ?? {}).filter(p => p?.driverId === 'agy').map(p => p.configDir), personal];
  for (const dir of new Set(candidates)) {
    if (dir && isDeepStrictEqual(pin, await directoryIdentity(dir).catch(() => undefined))) return dir;
  }
}

export async function discoverAgents(root: string, versionRoot: string, execution: InstanceAddress,
  signal: AbortSignal, location: SearchLocation = { platform: process.platform, home: homedir(), env: process.env }) {
  const found = await Promise.all((Object.keys(names) as Driver[]).map(async driverId => {
    const { candidates, configDir: personal } = agentPaths(driverId, location);
    const executable = await firstExecutable(candidates, signal);
    if (!executable || signal.aborted) return;
    const privateHome = join(root, 'agent-homes', driverId);
    const managed = driverId === 'agy' ? join(subscriptionDirectory(root, execution, driverId), 'official-data') :
      driverId === 'codex' ? join(privateHome, '.codex') : personal;
    const selected = driverId === 'agy' ? await existingAgyDirectory(root, execution, managed, personal) : managed;
    const configDir = selected ?? managed;
    if (selected && driverId !== 'claude') {
      await mkdir(configDir, { recursive: true, mode: 0o700 });
    }
    const configRef = 'local-agent-' + createHash('sha256').update(JSON.stringify([driverId, configDir])).digest('hex');
    const agent: LocalAgent = { name: names[driverId], executable, configDir, state: 'unknown',
      registration: { execution, driverId, configRef, authMode: 'subscription' } };
    const pathEnv = location.env.PATH ?? location.env.Path;
    let environmentError = false;
    const prepared = await prepareAgentEnvironment(driverId, configDir, location.home, root, location.platform).catch(error => {
      environmentError = true;
      fault(error, { segment: 'agent-environment', callId: driverId, category: 'vendor' });
      return undefined;
    });
    const env = { ...hostSystemEnvironment(location.platform, location.env), HOME: location.home,
      ...(location.platform === 'win32' && { USERPROFILE: location.env.USERPROFILE ?? location.home }),
      ...(pathEnv !== undefined && { PATH: pathEnv }), ...prepared };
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
    let balance: Pick<NonNullable<Awaited<ReturnType<typeof accountProbe.installedAccountStatus>>>, 'ordinaryUsageAllowed' | 'credits'> | undefined;
    let loginObservation: LoginObservationCapabilities | undefined;
    let windowIds: string[] | undefined;
    let subject: { subjectId: string; sourceRef: string } | undefined;
    let modelCapacities = declaration?.modelCapacities;
    if (!selected || !version || !agent.driverVersion) {
      agent.state = 'unavailable';
      modelCapacities = undefined;
      agent.reason = !selected ? '这台设备已有 Antigravity 登录，但找不到原来的配置目录。' : !version ? '找到程序了，但读不到它的版本。' : '当前版本的工作台无法启动这个 Agent。';
    } else {
      const reading = environmentError ? undefined : await accountProbe.installedAccountStatus(root, versionRoot, { driverId, configDir, executable, accountRef: configRef }, signal, location.home)
        .catch(error => {
          if (!signal.aborted) fault(error, { segment: 'agent-account-status', callId: driverId, category: 'login' });
          return undefined;
        });
      if (signal.aborted) return;
      if (reading) loginObservation = loginObservationFor(reading);
      if (reading?.subjectId && reading.identitySource) subject = { subjectId: reading.subjectId, sourceRef: reading.identitySource };
      if (reading?.credits || typeof reading?.ordinaryUsageAllowed === 'boolean')
        balance = { ...(typeof reading.ordinaryUsageAllowed === 'boolean' && { ordinaryUsageAllowed: reading.ordinaryUsageAllowed }),
          ...(reading.credits && { credits: reading.credits }) };
      if (reading?.state) agent.observation = reading.state;
      if (reading?.state?.windows?.length) windowIds = [...new Set(reading.state.windows.map(w => w.windowId))];
      if (reading?.authenticated === true) agent.authenticated = true;
      if (reading?.state?.state === 'loginRequired') {
        agent.state = 'loginRequired';
        agent.authenticated = false;
        agent.reason = 'Agent 没登录。在官方程序登录后重新查找。';
      } else if (reading?.state?.state === 'exhausted') {
        agent.state = 'exhausted';
        agent.reason = '这个 Agent 的常规额度已用完。';
      } else if (reading?.authenticated && (loginObservation?.loginOnlyRecovery || reading.state?.state === 'available')) {
        agent.state = 'available';
      } else {
        agent.reason = reading?.authenticated ? '这个 Agent 已登录，暂时查不到可用额度。' : '找到程序了，但还无法确认这个 Agent 的登录状态。';
      }
    }
    return { agent, windowIds, subject, balance, loginObservation, ...(modelCapacities && { modelCapacities }) };
  }));
  signal.throwIfAborted();
  return found.filter(entry => entry !== undefined);
}
