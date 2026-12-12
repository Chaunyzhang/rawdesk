import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { app, nativeImage, shell as desktopShell } from 'electron';
import type { CommandError } from '@rawdesk/contracts/base';
import type { AgentLoginLaunch } from '@rawdesk/contracts/harness';
import { agentChannels, type AgentIcons, type AgentLogin, type AgentModel, type AgentState } from '../preload/agents.js';
import type { Outcome } from '../preload/mail.js';
import { protocolMajor, type Shell } from './shell.js';

// Where each agent's icon lives on this Mac. A CLI-only install (claude, codex on PATH) has no icon, so only app
// bundles count; the first place that exists wins. Codex ships its own icon inside the ChatGPT app.
type Source = { app: string } | { file: string };
const roots = ['/Applications', join(homedir(), 'Applications')];
const sources: Record<keyof AgentIcons, Source[]> = {
  claude: roots.map(root => ({ app: join(root, 'Claude.app') })),
  codex: [
    ...roots.map(root => ({ app: join(root, 'Codex.app') })),
    ...roots.map(root => ({ file: join(root, 'ChatGPT.app/Contents/Resources/icon-codex-light.png') })),
  ],
  agy: roots.map(root => ({ app: join(root, 'Antigravity.app') })),
};

const run = promisify(execFile);

// An app's own .icns (CFBundleIconFile), turned into a small PNG with the system's sips. app.getFileIcon is the
// fallback only: for apps whose icon lives in Assets.car (newer macOS icons) it returns a blank tile.
async function bundleIcon(bundle: string, harness: string): Promise<Electron.NativeImage> {
  const plist = join(bundle, 'Contents/Info.plist');
  const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleIconFile', 'raw', plist]);
  const name = stdout.trim();
  const icns = join(bundle, 'Contents/Resources', name.endsWith('.icns') ? name : `${name}.icns`);
  if (!name || !existsSync(icns)) return app.getFileIcon(bundle, { size: 'normal' });
  const dir = join(tmpdir(), 'rawdesk-agent-icons');
  mkdirSync(dir, { recursive: true });
  const png = join(dir, `${harness}.png`);
  await run('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '64', icns, '--out', png]);
  return nativeImage.createFromPath(png);
}

async function iconOf(source: Source, harness: string): Promise<string | undefined> {
  const path = 'app' in source ? source.app : source.file;
  if (!existsSync(path)) return undefined;
  const image = 'app' in source ? await bundleIcon(path, harness) : nativeImage.createFromPath(path).resize({ width: 64 });
  return image.isEmpty() ? undefined : image.toDataURL();
}

export async function agentIcons(): Promise<AgentIcons> {
  const icons: AgentIcons = {};
  for (const [harness, list] of Object.entries(sources) as [keyof AgentIcons, Source[]][]) {
    for (const source of list) {
      const icon = await iconOf(source, harness).catch(() => undefined);
      if (icon) {
        icons[harness] = icon;
        break;
      }
    }
  }
  return icons;
}

// The logins the engine can run, read from the instance's execution profile (execution.json). The Stage-1 format names
// one Claude Code subscription login (configDir); the newer one lists accounts by config ref. Only the driver, the
// directory and the sign-in mode leave this function; executables, prices and credentials stay here.
async function executionProfile(instanceRoot: string): Promise<Record<string, unknown> | undefined> {
  let document: unknown;
  try {
    document = JSON.parse(await readFile(join(instanceRoot, 'execution.json'), 'utf8'));
  } catch {
    return undefined;
  }
  return document && typeof document === 'object' && !Array.isArray(document) ? (document as Record<string, unknown>) : undefined;
}

// The agents the engine found on this machine (engine cd27a34 onward): each with its executable, login directory,
// registration and what the last scan read (available, loginRequired, ...).
interface LocalAgent {
  executable: string;
  configDir: string;
  driverId: string;
  configRef: string;
  authMode: AgentLogin['authMode'];
  state: AgentState;
}

const states: readonly AgentState[] = ['available', 'loginRequired', 'exhausted', 'unknown', 'unavailable'];

function localAgents(document: Record<string, unknown>): LocalAgent[] {
  if (!Array.isArray(document.localAgents)) return [];
  const found: LocalAgent[] = [];
  for (const entry of document.localAgents as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const { executable, configDir, state, registration } = entry as Record<string, unknown>;
    const { driverId, configRef, authMode } = (registration && typeof registration === 'object' ? registration : {}) as Record<string, unknown>;
    if (typeof executable !== 'string' || typeof configDir !== 'string' || typeof driverId !== 'string' || typeof configRef !== 'string') continue;
    found.push({
      executable, configDir, driverId, configRef,
      authMode: authMode === 'apiKey' ? 'apiKey' : 'subscription',
      state: states.includes(state as AgentState) ? (state as AgentState) : 'unknown',
    });
  }
  return found;
}

export async function agentLogins(instanceRoot: string): Promise<AgentLogin[]> {
  const document = await executionProfile(instanceRoot);
  if (!document) return [];
  const { configDir, accounts } = document;
  const logins: AgentLogin[] = localAgents(document).map(({ driverId, configRef, authMode, state }) => ({ driverId, configRef, authMode, state }));
  if (typeof configDir === 'string' && configDir) logins.push({ driverId: 'claude', configRef: configDir, authMode: 'subscription' });
  if (accounts && typeof accounts === 'object' && !Array.isArray(accounts)) {
    for (const [configRef, entry] of Object.entries(accounts as Record<string, { driverId?: unknown; authMode?: unknown }>)) {
      if (!entry || typeof entry.driverId !== 'string') continue;
      if (logins.some(l => l.driverId === entry.driverId && l.configRef === configRef)) continue;
      logins.push({ driverId: entry.driverId, configRef, authMode: entry.authMode === 'apiKey' ? 'apiKey' : 'subscription' });
    }
  }
  return logins;
}

// The models an agent offers, as the engine asked the agent itself on its last find (agent-models.json: Codex
// model/list, agy's model table, Claude's handshake). Like T3 Code, the list comes from the agent, not from us.
// A login the engine has listed wins: one that is signed in first. Nothing listed yields no models.
type TableModel = { model?: unknown; displayName?: unknown; aliases?: unknown; efforts?: unknown; isDefault?: unknown };
type TableEntry = { driverId?: unknown; table?: { state?: unknown; models?: TableModel[] } };

async function engineModels(instanceRoot: string, driverId: string): Promise<AgentModel[]> {
  const read = await readFile(join(instanceRoot, 'agent-models.json'), 'utf8').catch(() => '');
  let entries: TableEntry[] = [];
  try { entries = Object.values((JSON.parse(read || '{}') as { entries?: Record<string, TableEntry> }).entries ?? {}); }
  catch { return []; }
  const listed = entries.find(e => e.driverId === driverId && e.table?.state === 'listed' && e.table.models?.length);
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return (listed?.table?.models ?? []).flatMap(m => typeof m.model === 'string' && m.model ? [{
    id: m.model,
    name: typeof m.displayName === 'string' && m.displayName ? m.displayName : m.model,
    aliases: strings(m.aliases),
    efforts: strings(m.efforts),
    recommended: m.isDefault === true,
  }] : []);
}

// Claude Code's fallback when the engine has no list yet: it answers the stream-json initialize handshake with the
// models its account can use; no message is sent, so nothing is billed. Answers are kept ten minutes per executable
// and login directory.
const modelTtl = 10 * 60_000;
const modelCache = new Map<string, { at: number; models: Promise<AgentModel[]> }>();

export async function agentModels(instanceRoot: string, driverId: string): Promise<AgentModel[]> {
  const listed = await engineModels(instanceRoot, driverId);
  if (listed.length || driverId !== 'claude') return listed;
  const document = await executionProfile(instanceRoot);
  // The engine's own find first (signed in before not signed in); the Stage-1 profile names one Claude Code login.
  const found = localAgents(document ?? {}).filter(a => a.driverId === driverId && a.state !== 'unavailable')
    .sort((a, b) => Number(b.state === 'available') - Number(a.state === 'available'))[0];
  const { executable, configDir } = found ?? document ?? {};
  if (typeof executable !== 'string' || typeof configDir !== 'string' || !isAbsolute(executable) || !isAbsolute(configDir)) return [];
  const key = `${executable}\n${configDir}`;
  const kept = modelCache.get(key);
  if (kept && Date.now() - kept.at < modelTtl) return kept.models;
  const models = claudeModels(executable, configDir);
  modelCache.set(key, { at: Date.now(), models });
  void models.then((list) => list.length || modelCache.delete(key));
  return models;
}

function claudeModels(executable: string, configDir: string): Promise<AgentModel[]> {
  return new Promise((done) => {
    const env = { ...process.env };
    if (resolve(configDir) === resolve(homedir(), '.claude')) delete env.CLAUDE_CONFIG_DIR;
    else env.CLAUDE_CONFIG_DIR = configDir;
    const child = spawn(executable, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], {
      cwd: tmpdir(),
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buffer = '';
    let settled = false;
    const finish = (models: AgentModel[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      done(models);
    };
    const timer = setTimeout(() => finish([]), 15_000);
    child.on('error', () => finish([]));
    child.on('exit', () => finish([]));
    child.stdin.on('error', () => finish([]));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message: { type?: unknown; response?: { response?: { models?: unknown } } } | undefined;
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          continue;
        }
        if (message?.type !== 'control_response') continue;
        const models = message.response?.response?.models;
        finish(Array.isArray(models) ? modelList(models as ClaudeModel[]) : []);
      }
    });
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'rawdesk-models', request: { subtype: 'initialize' } })}\n`);
  });
}

type ClaudeModel = { value?: unknown; resolvedModel?: unknown; displayName?: unknown; description?: unknown; supportsEffort?: unknown; supportedEffortLevels?: unknown };

// One row per exact model, in the agent's order. An alias (opus, sonnet) becomes the model it resolves to; a value that
// already names its model (claude-fable-5-1[1m], the 1M-context variant) is kept as given. The "default" entry only
// marks which model is recommended (it is listed on its own only when no other entry names that model). The name is the agent's own ("Opus 5.5", from "Opus 5.5 · Best for …").
function modelList(raw: ClaudeModel[]): AgentModel[] {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const fallback = text(raw.find((m) => text(m.value) === 'default')?.resolvedModel);
  const list: AgentModel[] = [];
  const isDefault = (m: ClaudeModel) => text(m.value) === 'default';
  for (const m of [...raw.filter((m) => !isDefault(m)), ...raw.filter(isDefault)]) {
    const value = text(m.value);
    const exact = text(m.resolvedModel) || value;
    if (!value) continue;
    const id = value.includes(exact) ? value : exact;
    const aliases = [...new Set([...(value !== id ? [value] : []), ...(fallback && fallback === id ? ['default'] : [])])];
    const same = list.find((x) => x.id === id);
    if (same) {
      same.aliases.push(...aliases.filter((a) => !same.aliases.includes(a)));
      continue;
    }
    const levels = m.supportsEffort === true && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : [];
    list.push({
      id,
      name: text(m.description).split(' · ')[0]?.trim() || text(m.displayName) || id,
      aliases,
      efforts: levels.filter((l): l is string => typeof l === 'string'),
      recommended: Boolean(fallback) && fallback === id,
    });
  }
  return list;
}

// Signing an agent in runs the agent's own login (claude auth login, codex login) as the engine names it (agents.login).
// On macOS it runs in Terminal in a script that always leaves its exit status behind (including on cd failure, Ctrl+C,
// or closing the window), then scans local agents again (agents.rescan). On non-macOS it validates the launch and
// returns the vendor login command for manual execution in the user's terminal.
const loginWait = 15 * 60_000;
const envKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const driverIdPattern = /^[A-Za-z0-9._-]+$/;
const manualEnvKeys = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR'] as const;
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
const quotePowerShell = (text: string) => `'${text.replace(/'/g, `''`)}'`;
const hasNull = (text: string) => text.includes('\0');

export type ValidatedLoginLaunch = Pick<AgentLoginLaunch, 'executable' | 'args' | 'cwd' | 'env'>;

export function validateLoginLaunch(value: unknown, platform: NodeJS.Platform = process.platform): ValidatedLoginLaunch | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const abs = platform === 'win32' ? win32.isAbsolute : posix.isAbsolute;
  const executable = raw['executable'];
  const cwd = raw['cwd'];
  const args = raw['args'];
  const env = raw['env'];
  if (typeof executable !== 'string' || !executable || hasNull(executable) || !abs(executable)) return undefined;
  if (typeof cwd !== 'string' || !cwd || hasNull(cwd) || !abs(cwd)) return undefined;
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string' || hasNull(a))) return undefined;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const cleanEnv: Record<string, string> = {};
  for (const [key, val] of Object.entries(env as Record<string, unknown>)) {
    if (!envKeyPattern.test(key) || typeof val !== 'string' || hasNull(val)) return undefined;
    cleanEnv[key] = val;
  }
  return { executable, cwd, args: [...(args as string[])], env: cleanEnv };
}

export function manualLoginCommand(launch: ValidatedLoginLaunch, platform: NodeJS.Platform = process.platform): string {
  const valid = validateLoginLaunch(launch, platform);
  if (!valid) throw new Error('Invalid agent login launch');
  if (platform === 'win32') {
    const envs = manualEnvKeys
      .filter(k => Object.hasOwn(valid.env, k) && valid.env[k] !== '')
      .map(k => `$env:${k}=${quotePowerShell(valid.env[k]!)}`);
    const invoke = `& ${[quotePowerShell(valid.executable), ...valid.args.map(quotePowerShell)].join(' ')}`;
    return envs.length ? `${envs.join('; ')}; ${invoke}` : invoke;
  }
  const envs = manualEnvKeys
    .filter(k => Object.hasOwn(valid.env, k) && valid.env[k] !== '')
    .map(k => `${k}=${quote(valid.env[k]!)}`);
  const invoke = [quote(valid.executable), ...valid.args.map(quote)].join(' ');
  return envs.length ? `${envs.join(' ')} ${invoke}` : invoke;
}

export function loginScript(launch: ValidatedLoginLaunch, status: string): string {
  const valid = validateLoginLaunch(launch, 'darwin');
  if (!valid) throw new Error('Invalid agent login launch');
  if (typeof status !== 'string' || !status || hasNull(status)) throw new Error('Invalid status path');
  const env = Object.entries(valid.env).map(([key, value]) => quote(`${key}=${value}`));
  const envArgs = env.length ? `${env.join(' ')} ` : '';
  const argv = [quote(valid.executable), ...valid.args.map(quote)].join(' ');
  const tmpStatus = `${status}.tmp`;
  return [
    '#!/bin/sh',
    'wrote=0',
    `finish() { [ "$wrote" = 1 ] && return; wrote=1; printf '%s\\n' "$1" > ${quote(tmpStatus)} && mv -f ${quote(tmpStatus)} ${quote(status)}; }`,
    `trap 'finish 129; exit 129' HUP`,
    `trap 'finish 130; exit 130' INT`,
    `trap 'finish 143; exit 143' TERM`,
    `trap 'finish $?' EXIT`,
    `cd ${quote(valid.cwd)} || exit 1`,
    `set -- ${argv}`,
    'if [ -n "${TERM:-}" ]; then',
    `  /usr/bin/env -i -- ${envArgs}"TERM=$TERM" /bin/sh -c 'exec "$@"' _ "$@"`,
    'else',
    `  /usr/bin/env -i -- ${envArgs}/bin/sh -c 'exec "$@"' _ "$@"`,
    'fi',
    'code=$?',
    'finish "$code"',
    'exit "$code"',
    '',
  ].join('\n');
}

type Client = { query(request: never): Promise<unknown>; command(request: never): Promise<unknown> };

type LoginFlow = { flowId: string; status: 'pending' | 'completed' | 'failed'; url?: string };

function loginFlow(value: unknown): LoginFlow | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { flowId, status, url } = value as Record<string, unknown>;
  if (typeof flowId !== 'string' || !flowId) return undefined;
  if (status !== 'pending' && status !== 'completed' && status !== 'failed') return undefined;
  // Only open what is a web page; anything else is left for the agent's own retry.
  const page = typeof url === 'string' && /^https:\/\//.test(url) ? url : undefined;
  return { flowId, status, ...(page && { url: page }) };
}

export type AgentLoginError = CommandError & { command?: string; platform?: NodeJS.Platform };

export interface AgentLoginDeps {
  platform?: NodeJS.Platform;
  openTerminal?: (script: string) => Promise<unknown>;
  openUrl?: (url: string) => Promise<unknown>;
  pollMs?: number;
  waitMs?: number;
  wait?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
  activeDirs?: Set<string>;
  inFlight?: Map<string, Promise<Outcome<true>>>;
}

function validWorldTarget(value: unknown): value is { deviceId: string; instanceId: string; worldId: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return (
    typeof o['deviceId'] === 'string' && o['deviceId'].length > 0 && !hasNull(o['deviceId']) &&
    typeof o['instanceId'] === 'string' && o['instanceId'].length > 0 && !hasNull(o['instanceId']) &&
    typeof o['worldId'] === 'string' && o['worldId'].length > 0 && !hasNull(o['worldId'])
  );
}

export function agentLogin(
  shell: Pick<Shell, 'client'> & Partial<Pick<Shell, 'instance'>>,
  target: unknown,
  driverId: unknown,
  quit: AbortSignal,
  deps: AgentLoginDeps = {},
): Promise<Outcome<true>> {
  // One id for the whole login: the engine read, the failure the page sees and the logs share it.
  const requestId = randomUUID();
  const error = (code: CommandError['code'], retry: CommandError['retry'], extra?: { command?: string; platform?: NodeJS.Platform }): AgentLoginError =>
    ({ code, retry, location: 'desktop.agents', correlationId: requestId, ...extra });
  const failed = (code: CommandError['code'], retry: CommandError['retry'], extra?: { command?: string; platform?: NodeJS.Platform }): Outcome<true> =>
    ({ ok: false, error: error(code, retry, extra) });

  if (!validWorldTarget(target) || typeof driverId !== 'string' || !driverIdPattern.test(driverId)) {
    return Promise.resolve(failed('INVALID_ARGUMENT', 'correctInput'));
  }
  if (shell.instance && target.instanceId !== shell.instance.instanceId) {
    return Promise.resolve(failed('INSTANCE_MISMATCH', 'none'));
  }

  const inFlight = deps.inFlight;
  const existing = inFlight?.get(driverId);
  if (existing) return existing;

  const task = runAgentLogin(shell, target, driverId, quit, deps, requestId, error, failed);
  if (!inFlight) return task;
  inFlight.set(driverId, task);
  void task.finally(() => {
    if (inFlight.get(driverId) === task) inFlight.delete(driverId);
  });
  return task;
}

async function runAgentLogin(
  shell: Pick<Shell, 'client'> & Partial<Pick<Shell, 'instance'>>,
  target: { deviceId: string; instanceId: string; worldId: string },
  driverId: string,
  quit: AbortSignal,
  deps: AgentLoginDeps,
  requestId: string,
  error: (code: CommandError['code'], retry: CommandError['retry'], extra?: { command?: string; platform?: NodeJS.Platform }) => AgentLoginError,
  failed: (code: CommandError['code'], retry: CommandError['retry'], extra?: { command?: string; platform?: NodeJS.Platform }) => Outcome<true>,
): Promise<Outcome<true>> {
  const platform = deps.platform ?? process.platform;
  const local = await shell.client();
  if ('code' in local) return { ok: false, error: local };
  if (local.instance.instanceId !== target.instanceId || local.instance.deviceId !== target.deviceId) {
    return failed('INSTANCE_MISMATCH', 'none');
  }
  const client = local as unknown as Client;
  const carried = (reason: unknown) => (reason as { error?: CommandError } | undefined)?.error;
  let rawLaunch: unknown;
  try {
    rawLaunch = await client.query({ protocolMajor, commandId: requestId, method: 'agents.login', target,
      params: { agent: { driverId, execution: local.instance } } } as never);
  } catch (reason) {
    return { ok: false, error: carried(reason) ?? error('HOST_OFFLINE', 'sameCommand') };
  }
  // Codex and Claude Code sign in through their own browser flow (engine-started, like T3 Code): open the page,
  // then ask again with the flowId until the agent reports completed or failed. Only agy still runs in a terminal.
  const flow = loginFlow(rawLaunch);
  if (flow) {
    const pollMs = deps.pollMs ?? 1500;
    const until = (deps.now ?? Date.now)() + (deps.waitMs ?? loginWait);
    const wait = deps.wait ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }));
    if (flow.url) await (deps.openUrl ?? ((url: string) => desktopShell.openExternal(url)))(flow.url).catch(() => {});
    let status = flow.status;
    while (status === 'pending' && (deps.now ?? Date.now)() < until && !quit.aborted) {
      await wait(pollMs, quit).catch(() => {});
      try {
        const next = loginFlow(await client.query({ protocolMajor, commandId: randomUUID(), method: 'agents.login', target,
          params: { agent: { driverId, execution: local.instance }, flowId: flow.flowId } } as never));
        status = next?.status ?? 'failed';
      } catch {
        status = 'failed';
      }
    }
    await client.command({ protocolMajor, commandId: randomUUID(), method: 'agents.rescan', target, params: {} } as never).catch(() => {});
    return status === 'completed' ? { ok: true, value: true } : failed('ACCOUNT_LOGIN_REQUIRED', 'loginAgain');
  }
  const launch = validateLoginLaunch(rawLaunch, platform);
  if (!launch) return failed('INVALID_ARGUMENT', 'correctInput');

  if (platform !== 'darwin') {
    return failed('PROTOCOL_UNSUPPORTED', 'none', { command: manualLoginCommand(launch, platform), platform });
  }

  const dir = await mkdtemp(join(tmpdir(), 'rawdesk-login-'));
  deps.activeDirs?.add(dir);
  const pollMs = deps.pollMs ?? 1000;
  const waitMs = deps.waitMs ?? loginWait;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }));
  const openTerminal = deps.openTerminal ?? ((script: string) => run('/usr/bin/open', ['-a', 'Terminal', script]));
  try {
    const status = join(dir, 'status');
    const script = join(dir, 'login.command');
    await writeFile(script, loginScript(launch, status), { mode: 0o700 });
    await openTerminal(script);
    const readCode = () => readFile(status, 'utf8').then(text => text.trim() || undefined, () => undefined);
    let code = await readCode();
    for (const until = now() + waitMs; code === undefined && now() < until && !quit.aborted;) {
      await wait(pollMs, quit).catch(() => {});
      code = await readCode();
    }
    // Scan again either way: the owner may have signed in some other way meanwhile.
    await client.command({ protocolMajor, commandId: randomUUID(), method: 'agents.rescan', target, params: {} } as never).catch(() => {});
    return code === '0' ? { ok: true, value: true } : failed('ACCOUNT_LOGIN_REQUIRED', 'loginAgain');
  } finally {
    deps.activeDirs?.delete(dir);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function mountAgents(shell: Pick<Shell, 'handle' | 'instance' | 'client'>, deps: Omit<AgentLoginDeps, 'activeDirs' | 'inFlight'> = {}): void {
  const quit = new AbortController();
  const activeDirs = new Set<string>();
  const inFlight = new Map<string, Promise<Outcome<true>>>();
  app.once('will-quit', () => {
    quit.abort();
    for (const dir of activeDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort sync cleanup on app exit.
      }
    }
    activeDirs.clear();
  });
  shell.handle(agentChannels.icons, () => agentIcons());
  shell.handle(agentChannels.logins, () => agentLogins(shell.instance.instanceRoot));
  shell.handle(agentChannels.models, (_, driverId: string) => agentModels(shell.instance.instanceRoot, String(driverId)));
  shell.handle(agentChannels.login, (_, target: unknown, driverId: unknown) =>
    agentLogin(shell, target, driverId, quit.signal, { ...deps, activeDirs, inFlight }));
}
