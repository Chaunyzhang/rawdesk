import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import { posix, win32 } from 'node:path';
import type { AccountState } from '../generated/driver/types.js';
import type { AgentLoginLaunch, AgentModelTable, LocalAgent } from '../generated/harness/types.js';
import type { UsageBasis } from '../generated/round/types.js';

// Private probe IPC. A bound usage sample can identify a verified local login
// slot without providing a vendor subject. Login-only recovery says nothing about quota.
export interface LoginObservationCapabilities {
  boundUsageProbe?: boolean;
  loginOnlyRecovery?: boolean;
}

export interface AccountProbeResult {
  state?: AccountState;
  authenticated?: boolean;
  subjectId?: string;
  identitySource?: string;
  boundUsage?: boolean;
  ordinaryUsageAllowed?: boolean | null;
  credits?: { currency: string; balanceMicros: number; basis: UsageBasis };
  loginObservation?: LoginObservationCapabilities;
}

// Attach the result to this private sample, alongside the original evidence.
// Callers check the registration, subject, generation and observation time before recovery.
export function loginObservationFor(sample: AccountProbeResult, declaration = sample.loginObservation):
  LoginObservationCapabilities | undefined {
  if (!declaration || sample.authenticated !== true || !sample.state?.sourceRef ||
      sample.state.observedAtMs === undefined || sample.state.state === 'loginRequired') return;
  const bound = declaration.boundUsageProbe === true && sample.boundUsage === true;
  const login = declaration.loginOnlyRecovery === true && (bound || !!(sample.subjectId && sample.identitySource));
  if (bound || login) return { ...(bound && { boundUsageProbe: true }), ...(login && { loginOnlyRecovery: true }) };
}

export const localAgentNames = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' } as const;

// Let the official program locate its own login unless a different account directory was selected.
export function agentEnvironment(driver: string, configDir: string, personalHome: string, _root: string,
  platform = process.platform): Record<string, string> {
  const path = platform === 'win32' ? win32 : posix;
  const env: Record<string, string> = { HOME: personalHome };
  if (platform === 'win32') env.USERPROFILE = personalHome;
  if (driver === 'claude' && path.relative(configDir, path.join(personalHome, '.claude')) !== '')
    env.CLAUDE_CONFIG_DIR = configDir;
  if (driver === 'codex' && path.relative(configDir, path.join(personalHome, '.codex')) !== '')
    env.CODEX_HOME = configDir;
  return env;
}

export async function prepareAgentEnvironment(driver: string, configDir: string, personalHome: string, root: string,
  platform = process.platform) {
  return agentEnvironment(driver, configDir, personalHome, root, platform);
}

// agy reads --app-data-dir under the .gemini folder of the home it runs with, and refuses an absolute path
// ("must not be absolute"). Name the same directory relative to that home.
export function agyDataArguments(env: Record<string, string | undefined>, configDir: string, platform = process.platform) {
  const path = platform === 'win32' ? win32 : posix;
  const home = platform === 'win32' ? env.USERPROFILE ?? env.HOME : env.HOME;
  if (!home) throw Error('Antigravity needs a home directory to find its data directory');
  const base = path.join(home, '.gemini');
  if (path.relative(path.join(base, 'antigravity-cli'), configDir) === '') return [];
  const relative = path.relative(base, configDir);
  if (path.isAbsolute(relative)) throw Error(`数据目录和主目录不在同一个盘: ${configDir} (${home})`);
  return ['--app-data-dir', relative];
}

const testProfileEnv = new AsyncLocalStorage<Record<string, string | undefined>>();

export function runWithTestProfileEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  return testProfileEnv.run(env, fn);
}

export async function officialEnvironment(driver: string, configDir: string, instanceRoot: string, login = false) {
  const envSource = testProfileEnv.getStore();
  const readEnv = (key: string) => (envSource && Object.hasOwn(envSource, key) ? envSource[key] : process.env[key]);
  const personalHome = (envSource && Object.hasOwn(envSource, 'HOME') ? envSource.HOME : undefined) ?? os.homedir();
  const { username } = os.userInfo();
  const env: Record<string, string> = { USER: username, LOGNAME: username, TMPDIR: os.tmpdir() };
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY', 'LANG', 'TERM',
    'XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_DATA_DIRS', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    ...(login ? ['XDG_CURRENT_DESKTOP', 'XDG_SESSION_DESKTOP', 'XDG_SESSION_TYPE', 'BROWSER'] : [])]) {
    const value = readEnv(key);
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...await prepareAgentEnvironment(driver, configDir, personalHome, instanceRoot) };
}

export async function officialLogin(agent: Pick<LocalAgent, 'registration' | 'executable' | 'configDir'>,
  cwd: string): Promise<AgentLoginLaunch | undefined> {
  const { execution, driverId, authMode } = agent.registration;
  if (authMode !== 'subscription' || !Object.hasOwn(localAgentNames, driverId)) return;
  const env = await officialEnvironment(driverId, agent.configDir, cwd, true);
  const args = driverId === 'claude' ? ['auth', 'login'] : driverId === 'codex' ? ['login'] : ['acp', '--login', ...agyDataArguments(env, agent.configDir)];
  return { execution, executable: agent.executable, args, cwd, env };
}

export interface ProfileCapacitySpec {
  contextTokens: number;
  outputReserveTokens: number;
  estimateMarginTokens: number;
}

export interface ProfileCapacity extends ProfileCapacitySpec {
  model: string;
}

export function validCapacitySpec(value: unknown): value is ProfileCapacitySpec {
  if (!value || typeof value !== 'object') return false;
  const { contextTokens, outputReserveTokens, estimateMarginTokens } = value as ProfileCapacitySpec;
  return [contextTokens, outputReserveTokens, estimateMarginTokens].every(n => Number.isSafeInteger(n) && n >= 0);
}

// Resolve the target model, canonical model, and context capacity from execution.json and agent-models.json.
// When listed in agent-models.json, aliases resolve strictly through their canonical model so stale alias entries
// in execution.json are ignored after a model-list update without profile republication.
export function resolveProfileCapacity(
  profile: {
    model?: string | undefined;
    officialDefaultModel?: boolean | undefined;
    contextCapacity?: ProfileCapacity | undefined;
    contextCapacities?: Record<string, ProfileCapacitySpec> | undefined;
  },
  table?: AgentModelTable,
): { targetModel?: string; canonicalModel?: string; capacity?: ProfileCapacity } {
  const listedTable = table?.state === 'listed' ? table : undefined;
  const targetModel = profile.officialDefaultModel ? listedTable?.models.find(m => m.isDefault)?.model : profile.model;
  if (!targetModel) return {};
  const canonical = listedTable?.models.find(m => m.model === targetModel || m.aliases?.includes(targetModel))?.model;
  const canonicalModel = canonical ?? targetModel;
  const direct = profile.contextCapacity;
  if (direct && (canonical ? direct.model === canonical : direct.model === targetModel) && validCapacitySpec(direct)) {
    return { targetModel, canonicalModel, capacity: { ...direct, model: targetModel } };
  }
  const map = profile.contextCapacities;
  if (!map) return { targetModel, canonicalModel };
  const lower = canonicalModel.toLowerCase();
  const key = Object.keys(map).find(k => k.toLowerCase() === lower);
  const spec = key ? map[key] : undefined;
  if (spec && validCapacitySpec(spec)) {
    return { targetModel, canonicalModel, capacity: { model: targetModel, ...spec } };
  }
  return { targetModel, canonicalModel };
}
