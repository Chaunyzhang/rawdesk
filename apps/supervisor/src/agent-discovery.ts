import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { LocalAgent } from '@rawdesk/contracts/harness';
import { installedAccountStatus } from './account-probe.js';
import { driverDeclaration } from './driver-declaration.js';
import { hostSystemEnvironment } from './host-platform.js';

const names = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' } as const;
type Driver = keyof typeof names;
export type SearchLocation = { platform: NodeJS.Platform; home: string; env: NodeJS.ProcessEnv };
const run = promisify(execFile);

export function agentPaths(driver: Driver, { platform, home, env }: SearchLocation) {
  const windows = platform === 'win32';
  const bin = windows ? driver + '.exe' : driver;
  const directories = (env.PATH ?? env.Path ?? '').split(windows ? ';' : ':')
    .map(path => path.replace(/^"(.*)"$/, '$1')).filter(path => isAbsolute(path));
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
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
      const pkg = join(dir, 'node_modules', '@openai', 'codex');
      const native = join('vendor', triple, 'codex', bin);
      candidates.add(join(pkg, 'node_modules', '@openai', 'codex-win32-' + arch, native));
      candidates.add(join(dir, 'node_modules', '@openai', 'codex-win32-' + arch, native));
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

async function firstExecutable(candidates: Set<string>) {
  for (const path of candidates) {
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch { /* Continue to the next installation location. */ }
  }
}

export async function discoverAgents(root: string, versionRoot: string, execution: InstanceAddress,
  location: SearchLocation = { platform: process.platform, home: homedir(), env: process.env }) {
  const found = await Promise.all((Object.keys(names) as Driver[]).map(async driverId => {
    const { candidates, configDir } = agentPaths(driverId, location);
    const executable = await firstExecutable(candidates);
    if (!executable) return;
    const configRef = 'local-agent-' + createHash('sha256').update(JSON.stringify([driverId, configDir])).digest('hex');
    const agent: LocalAgent = { name: names[driverId], executable, configDir, state: 'unknown',
      registration: { execution, driverId, configRef, authMode: 'subscription' } };
    const [version, declaration] = await Promise.all([
      run(executable, ['--version'], { cwd: root, timeout: 3000, windowsHide: true,
        env: { ...hostSystemEnvironment(location.platform, location.env), HOME: location.home, PATH: location.env.PATH } })
        .then(({ stdout }) => /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.exec(stdout)?.[0]).catch(() => undefined),
      driverDeclaration(versionRoot, driverId).catch(() => undefined),
    ]);
    if (version) agent.version = version;
    if (declaration && 'actualDriverVersion' in declaration && typeof declaration.actualDriverVersion === 'string') {
      agent.driverVersion = declaration.actualDriverVersion;
    }
    let windowIds: string[] | undefined;
    if (!version || !agent.driverVersion) {
      agent.state = 'unavailable';
      agent.reason = !version ? '找到程序了，但读不到它的版本。' : '当前版本的工作台无法启动这个 Agent。';
    } else {
      const reading = await installedAccountStatus(root, versionRoot, { driverId, configDir, executable, accountRef: configRef })
        .catch(() => undefined);
      if (reading?.state?.windows) windowIds = [...new Set(reading.state.windows.map(w => w.windowId))];
      if (reading?.authenticated === true) agent.authenticated = true;
      if (reading?.state?.state === 'loginRequired') {
        agent.state = 'loginRequired';
        agent.authenticated = false;
        agent.reason = '请先在这个 Agent 里登录，再重新查找。';
      } else if (reading?.state?.state === 'exhausted') {
        agent.state = 'exhausted';
        agent.reason = '这个 Agent 的常规额度已用完。';
      } else if (reading?.authenticated && (driverId === 'claude' || reading.state?.state === 'available')) {
        agent.state = 'available';
      } else {
        agent.reason = reading?.authenticated ? '这个 Agent 已登录，暂时查不到可用额度。' : '找到程序了，但还无法确认这个 Agent 的登录状态。';
      }
    }
    return { agent, windowIds };
  }));
  return found.filter(entry => entry !== undefined);
}
