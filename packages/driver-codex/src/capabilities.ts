import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HarnessCapabilities, RuntimeIdentity } from '@rawdesk/contracts/driver';

// Attach the measurement for this executable, login mode and configuration.
// In particular, a callback for one command does not establish full coverage.
export function codexCapabilities(runtime: RuntimeIdentity, runtimeSourceRef: string,
  measured: HarnessCapabilities['features'] = {}): HarnessCapabilities {
  const reference = runtime.driverId === 'codex' && runtime.platform === 'darwin-arm64' &&
    runtime.actualExecutableVersion === '0.171.0' && runtime.authMode === 'subscription';
  const sourceRef = 'fixtures/provider-streams/codex/README.md';
  const observed = { state: 'observedOnly', sourceRef } as const;
  const referenceFeatures: HarnessCapabilities['features'] = reference ? {
    open: observed, resume: observed, intervene: observed, interrupt: observed, settings: observed,
    preExecutionApproval: observed,
  } : {};
  return { runtime, runtimeSourceRef, features: { ...referenceFeatures, ...measured }, subagents: {
    start: { state: 'unknown' }, output: { state: 'unknown' }, terminal: { state: 'unknown' },
    independentStop: { state: 'unknown' }, preExecutionApproval: { state: 'unknown' },
  } };
}

// Read only TOML key paths. Skip string contents (including multiline examples),
// comments, arrays and scalar values. Inline tables can also define MCP servers.
export function globalMcpNames(config: string): string[] {
  const tokens = config.matchAll(/"""(?:\\[\s\S]|(?!""")[\s\S])*?"""+|'''[\s\S]*?'''+|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|\r?\n|[^\s\[\]{},.=#'"]+|[\[\]{},.=]/g);
  let next = tokens.next();
  const peek = () => next.value?.[0];
  const take = () => { const value = peek(); next = tokens.next(); return value; };
  const names = new Set<string>();
  function key(): string[] {
    const path: string[] = [];
    do {
      const part = take();
      if (!part || !/^(?:[A-Za-z0-9_-]+|".*"|'.*')$/.test(part)) throw Error('Invalid config.toml key');
      path.push(part.startsWith('"') ? JSON.parse(part) : part.startsWith("'") ? part.slice(1, -1) : part);
      if (peek() !== '.') break;
      take();
    } while (!next.done);
    return path;
  }
  function record(path: string[]) {
    if (path[0] === 'mcp_servers' && path[1] !== undefined) names.add(path[1]);
  }
  function trivia() {
    while (peek()?.startsWith('#') || peek()?.endsWith('\n')) take();
  }
  function assignment(parent: string[]) {
    const path = [...parent, ...key()];
    record(path);
    if (take() !== '=') throw Error('Invalid config.toml assignment');
    if (peek() === '{' && path.length === 1 && path[0] === 'mcp_servers') {
      take(); trivia();
      while (peek() !== '}' && !next.done) {
        assignment(path); trivia();
        if (peek() !== ',') break;
        take(); trivia();
      }
      if (take() !== '}') throw Error('Invalid MCP table');
    } else {
      let depth = 0;
      while (!next.done) {
        const token = peek()!;
        if (!depth && (token === ',' || token === '}' || token.startsWith('#') || token.endsWith('\n'))) break;
        if (token === '[' || token === '{') depth++;
        if (token === ']' || token === '}') depth--;
        take();
      }
    }
  }
  let table: string[] = [];
  trivia();
  while (!next.done) {
    if (peek() === '[') {
      take();
      const array = peek() === '[';
      if (array) take();
      table = key();
      if (take() !== ']' || (array && take() !== ']')) throw Error('Invalid config.toml table');
      record(table);
    } else assignment(table);
    trivia();
  }
  return [...names];
}

export async function codexLaunchArgs(configRoot: string, selected: readonly string[]): Promise<string[]> {
  const globalNames = await readGlobalMcpNames(configRoot);
  const args = ['app-server', '--stdio'];
  // Codex merges this table with the user's config. Quote each literal key
  // inside the TOML value so a dot in a server name stays part of the name.
  const disabled = globalNames.filter(name => !selected.includes(name))
    .map(name => JSON.stringify(name) + '={enabled=false}');
  if (disabled.length) args.push('-c', 'mcp_servers={' + disabled.join(',') + '}');
  return args;
}

async function readGlobalMcpNames(configRoot: string): Promise<string[]> {
  try { return globalMcpNames(await readFile(join(configRoot, 'config.toml'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

export const codexThreadPolicy = { sandbox: 'danger-full-access', approvalPolicy: 'untrusted', approvalsReviewer: 'user' } as const;

// Codex's three presets, named as Codex names them. A preset sets only the sandbox: approvalPolicy stays
// untrusted in every mode, so each untrusted command still reaches the engine's irreversible-list check.
// Full Access is what a role without a chosen mode runs.
export const codexPermissionModes = [
  { mode: 'read-only', displayName: 'Read Only', description: 'Read files and run safe commands; ask before editing or going further.', asks: true, sandbox: 'read-only' },
  { mode: 'auto', displayName: 'Auto', description: 'Edit and run commands in the working directory; ask before going beyond it.', asks: true, sandbox: 'workspace-write' },
  { mode: 'full-access', displayName: 'Full Access', description: 'Edit files and run commands anywhere without asking.', asks: false, isDefault: true, sandbox: 'danger-full-access' },
] as const;

export function codexSandbox(mode: string | undefined): (typeof codexPermissionModes)[number]['sandbox'] {
  return codexPermissionModes.find(row => row.mode === mode)?.sandbox ?? codexThreadPolicy.sandbox;
}

// Under a preset that asks, Codex's own request to go beyond its sandbox is put to the owner: a file change or
// a permission request, or a command that carries a reason (an escalation or a retry outside the sandbox).
// A plain untrusted-command check stays with the engine, which allows it unless the owner's list names it.
export function codexAsksOwner(mode: string | undefined, method: string, params: Record<string, unknown>): boolean {
  if (!codexPermissionModes.find(row => row.mode === mode)?.asks) return false;
  if (method !== 'item/commandExecution/requestApproval') return true;
  return (typeof params.reason === 'string' && params.reason.length > 0) || params.networkApprovalContext != null;
}
