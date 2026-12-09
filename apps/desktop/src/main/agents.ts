import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { app, nativeImage } from 'electron';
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

// The models an agent offers for the instance's login, asked from the agent itself. Claude Code answers the
// stream-json initialize handshake with the models its account can use; no message is sent, so nothing is billed.
// Answers are kept ten minutes per executable and login directory; an agent that cannot be asked yields no models
// (the UI then takes a typed model name). Codex and Antigravity are not asked yet.
const modelTtl = 10 * 60_000;
const modelCache = new Map<string, { at: number; models: Promise<AgentModel[]> }>();

export async function agentModels(instanceRoot: string, driverId: string): Promise<AgentModel[]> {
  if (driverId !== 'claude') return [];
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
// It opens the browser and may ask for the code shown there, so it runs in Terminal, in a script that leaves its exit
// status behind when it ends. Then the engine scans the local agents again (agents.rescan), so the new sign-in shows.
// macOS only for now; a login left open is given up after a quarter of an hour.
const loginWait = 15 * 60_000;
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

export function loginScript(launch: Pick<AgentLoginLaunch, 'executable' | 'args' | 'cwd' | 'env'>, status: string): string {
  const env = Object.entries(launch.env).map(([key, value]) => quote(`${key}=${value}`));
  return [
    '#!/bin/sh',
    `cd ${quote(launch.cwd)} || exit 1`,
    `/usr/bin/env -i "TERM=$TERM" ${[...env, quote(launch.executable), ...launch.args.map(quote)].join(' ')}`,
    'code=$?',
    `echo "$code" > ${quote(status)}`,
    'exit "$code"',
    '',
  ].join('\n');
}

type Client = { query(request: never): Promise<unknown>; command(request: never): Promise<unknown> };

async function agentLogin(shell: Pick<Shell, 'client'>, target: unknown, driverId: unknown, quit: AbortSignal): Promise<Outcome<true>> {
  const error = (code: CommandError['code'], retry: CommandError['retry']): CommandError =>
    ({ code, retry, location: 'desktop.agents', correlationId: randomUUID() });
  const failed = (code: CommandError['code'], retry: CommandError['retry']): Outcome<true> => ({ ok: false, error: error(code, retry) });
  if (process.platform !== 'darwin') return failed('PROTOCOL_UNSUPPORTED', 'none');
  if (!target || typeof target !== 'object' || typeof driverId !== 'string') return failed('INVALID_ARGUMENT', 'correctInput');
  const local = await shell.client();
  if ('code' in local) return { ok: false, error: local };
  const client = local as unknown as Client;
  const carried = (reason: unknown) => (reason as { error?: CommandError } | undefined)?.error;
  let launch: AgentLoginLaunch;
  try {
    launch = (await client.query({ protocolMajor, commandId: randomUUID(), method: 'agents.login', target,
      params: { agent: { driverId, execution: local.instance } } } as never)) as AgentLoginLaunch;
  } catch (reason) {
    return { ok: false, error: carried(reason) ?? error('HOST_OFFLINE', 'sameCommand') };
  }
  const dir = await mkdtemp(join(tmpdir(), 'rawdesk-login-'));
  try {
    const status = join(dir, 'status');
    const script = join(dir, 'login.command');
    await writeFile(script, loginScript(launch, status), { mode: 0o700 });
    await run('/usr/bin/open', ['-a', 'Terminal', script]);
    let code: string | undefined;
    for (const until = Date.now() + loginWait; code === undefined && Date.now() < until && !quit.aborted;) {
      await delay(1000, undefined, { signal: quit }).catch(() => {});
      code = await readFile(status, 'utf8').then(text => text.trim(), () => undefined);
    }
    // Scan again either way: the owner may have signed in some other way meanwhile.
    await client.command({ protocolMajor, commandId: randomUUID(), method: 'agents.rescan', target, params: {} } as never).catch(() => {});
    return code === '0' ? { ok: true, value: true } : failed('ACCOUNT_LOGIN_REQUIRED', 'loginAgain');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function mountAgents(shell: Pick<Shell, 'handle' | 'instance' | 'client'>): void {
  const quit = new AbortController();
  app.once('will-quit', () => quit.abort());
  shell.handle(agentChannels.icons, () => agentIcons());
  shell.handle(agentChannels.logins, () => agentLogins(shell.instance.instanceRoot));
  shell.handle(agentChannels.models, (_, driverId: string) => agentModels(shell.instance.instanceRoot, String(driverId)));
  shell.handle(agentChannels.login, (_, target: unknown, driverId: unknown) => agentLogin(shell, target, driverId, quit.signal));
}
