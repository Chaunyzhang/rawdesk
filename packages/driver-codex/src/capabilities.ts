import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ResumeEvidence } from '@rawdesk/contracts/session-resume';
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

export function codexResumeEvidence(work: object, args: readonly string[], observed: {
  sourceRef: string; model: unknown; cwd: unknown; sandbox: unknown; approvalPolicy: unknown; approvalsReviewer: unknown;
}): ResumeEvidence {
  const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
  return { version: 1, sourceRef: observed.sourceRef,
    executionDigest: digest({ work, model: observed.model, cwd: observed.cwd,
      options: args.filter((arg, i) => arg !== '--stdio' && arg !== '-c' && args[i - 1] !== '-c') }),
    authorizationDigest: digest({ config: args.filter((_, i) => args[i - 1] === '-c'), mcp: 'rawdesk',
      requested: codexThreadPolicy, sandbox: observed.sandbox,
      approvalPolicy: observed.approvalPolicy, approvalsReviewer: observed.approvalsReviewer }) };
}
