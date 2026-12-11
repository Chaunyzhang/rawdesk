import { sessionEnvironment } from './capabilities.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { PassThrough, Readable, Writable } from 'node:stream';
import type { EventEmitter } from 'node:events';
import { query, type EffortLevel, type PermissionMode, type PermissionUpdate, type SdkPluginConfig, type SDKUserMessage, type SpawnedProcess, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
export type { PermissionUpdate };
import type * as Tree from '@rawdesk/contracts/tree';
import type { PreparedImage, ResolvedWorkspace } from '@rawdesk/contracts/driver';
import { launchableToolServers, toolServerRecord, toolServerValues, type LaunchToolServer } from '@rawdesk/contracts/tool-servers';
import { claudeMaxBudgetUsd, claudePromptDigest, type ClaudeApiBudget, type ClaudeLaunchEvidence } from './capabilities.js';
import type { PreToolUseHooks } from './pre-tool.js';

export const claudeSdkVersion: string = JSON.parse(readFileSync(
  new URL('./package.json', import.meta.resolve('@anthropic-ai/claude-agent-sdk')), 'utf8')).version;
export const claudeDriverVersion = claudeSdkVersion;

export interface SessionConfig {
  resumeSession?: boolean;
  executable: string;
  configDir: string;
  cwd: string;
  // Absent when the owner chose the official default: no --model is passed and Claude uses its own default.
  model?: string;
  // The selected effort. The SDK passes it to the CLI as --effort. A custom model can carry a level the SDK type
  // does not list; the CLI decides what to do with it.
  reasoningEffort?: string;
  // The role's chosen permission mode. Absent: Claude's own default, and RawDesk answers its questions.
  permissionMode?: string;
  systemPrompt: string;
  workspaceIdentity?: ResolvedWorkspace;
  apiBudget?: ClaudeApiBudget;
  // Already selected on the holder. Never inherit the shared host's environment.
  environment: Record<string, string>;
  plugins?: readonly SdkPluginConfig[];
  /** Test-only override for the SDK query entrypoint. Production callers leave this unset. */
  testQuery?: typeof query;
  /** Test-only override for the resolved home directory. Production callers use `os.homedir()`. */
  testHome?: string;
  // The role's MCP servers. Credentials stay in environment and are named by variable.
  toolServers?: LaunchToolServer[];
}

// The role's servers for --mcp-config. The SDK passes that config in argv, so a credential is written as
// ${VARIABLE}: Claude Code 2.1.316 expands it from its own environment in a stdio server's env and in an http
// server's headers (measured 12-11), and argv carries only the name. setMcpServers does not expand it in env.
export function claudeToolServers(servers: readonly LaunchToolServer[], environment: Readonly<Record<string, string>>) {
  const { ready } = launchableToolServers(servers, environment);
  const value = (variable: string, prefix: string) => prefix + '${' + variable + '}';
  return Object.fromEntries(ready.map(server => [server.name, server.transport === 'stdio'
    ? { type: 'stdio' as const, command: server.command, args: server.args, env: toolServerRecord(toolServerValues(server.env, value)) }
    : { type: 'http' as const, url: server.url, headers: toolServerRecord(toolServerValues(server.headers, value)) }]));
}

export interface ProxyChild {
  events: EventEmitter;
  output: AsyncIterable<Tree.TreeOutput>;
  readonly killed: boolean;
  readonly exitCode: number | null;
  kill(signal: NodeJS.Signals): boolean;
  endInput(): Promise<void>;
}

export interface TreeLaunch {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
}

export interface TreeProcessPort {
  tree: Tree.TreeRef;
  // Header and peer identity come from this authenticated proxy connection.
  header(requestId: string): Tree.FrameHeader;
  launch(options: TreeLaunch): ProxyChild;
  write(input: Tree.TreeInput): Promise<void>;
  acknowledge(frame: Tree.StreamACK): Promise<void>;
}

export interface PermissionCall {
  requestId: string;
  toolUseId: string;
  tool: string;
  input: Record<string, unknown>;
  suggestions?: PermissionUpdate[];
  blockedPath?: string;
  decisionReason?: string;
  title?: string;
  displayName?: string;
  description?: string;
  suppressAlwaysAllowRule?: boolean;
  agentId?: string;
  signal: AbortSignal;
}
export type PermissionDecision =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: PermissionUpdate[] }
  | { behavior: 'deny'; message: string; interrupt?: boolean };

interface SessionCallbacks {
  hooks?: PreToolUseHooks;
  // Persist protocol effects and the contiguous cursor before giving a record to the SDK.
  record(frame: Tree.TreeOutput): Promise<'new' | 'replayed'>;
  disconnected(): void;
  answered(requestId: string): Promise<void>;
  permission(call: PermissionCall): Promise<PermissionDecision>;
}

export async function writeSdkInput(port: Pick<TreeProcessPort, 'write' | 'header' | 'tree'>, chunk: Buffer) {
  // Task-8 accepts newline-delimited frames up to 1 MiB, including JSON and base64.
  // Split bytes, preserving the SDK's single write completion for the entire record.
  const fragmentSize = 64 * 1024;
  for (let offset = 0; offset < chunk.length; offset += fragmentSize) {
    await port.write({ kind: 'tree.stdin', header: port.header(randomUUID()), tree: port.tree,
      bytesBase64: chunk.subarray(offset, offset + fragmentSize).toString('base64'),
      continued: offset + fragmentSize < chunk.length });
  }
}

function proxyProcess(options: SpawnOptions, port: TreeProcessPort, callbacks: SessionCallbacks, closed: () => void): SpawnedProcess {
  if (!options.cwd) throw new Error('Missing resolved Claude working directory');
  const child = port.launch({ ...options, cwd: options.cwd });
  child.events.once('exit', closed);
  child.events.once('error', closed);
  async function writeInput(chunk: Buffer) {
    await writeSdkInput(port, chunk);
    // ProcessTransport writes complete JSON lines. The response has now left this writer.
    for (const line of chunk.toString('utf8').trim().split('\n')) {
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'control_response') await callbacks.answered(msg.response.request_id);
    }
  }
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, done) { writeInput(chunk).then(() => done(), done); },
    final(done) { child.endInput().then(() => done(), done); },
  });
  async function* readFrames() {
    for await (const frame of child.output) {
      const header = port.header(frame.header.requestId);
      const status = await callbacks.record(frame);
      await port.acknowledge({ header, tree: port.tree, kind: 'tree.ack', position: {
        consumer: 'driverHost', stream: 'rawOutput', contiguousThrough: frame.sequence, gaps: [],
      } });
      if (status === 'new' && frame.stream === 'stdout') yield Buffer.from(frame.bytesBase64, 'base64');
    }
  }
  async function* output() {
    try { yield* readFrames(); }
    finally { closed(); }
  }
  return {
    stdin, stdout: Readable.from(output(), { objectMode: false }),
    get killed() { return child.killed; }, get exitCode() { return child.exitCode; },
    kill: signal => child.kill(signal),
    on: child.events.on.bind(child.events), once: child.events.once.bind(child.events), off: child.events.off.bind(child.events),
  };
}

export type ClaudeContent = SDKUserMessage['message']['content'];

// The round text first, then the owner's images as base64 image blocks. Without images the content stays the plain string.
export function claudeContent(text: string, images: readonly PreparedImage[] = []): ClaudeContent {
  if (!images.length) return text;
  return [{ type: 'text', text }, ...images.map(image => {
    if (image.data === undefined) throw new Error('Claude image input requires base64 data');
    return { type: 'image' as const,
      source: { type: 'base64' as const, media_type: image.mediaType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: image.data } };
  })];
}

export function startClaude(config: SessionConfig, sessionId: string, port: TreeProcessPort, callbacks: SessionCallbacks): {
  nativeSetup?(): Promise<{ sessionId: string; cliVersion: string; sourceRef: string } | undefined>;
  finished: Promise<void>; launchEvidence(): ClaudeLaunchEvidence | undefined; publishRawdeskMcp(url: string): Promise<void>;
  send(uuid: ReturnType<typeof randomUUID>, body: ClaudeContent): void; stopTask?(id: string): Promise<void>;
  // Writes the CLI's control_request interrupt, the same frame the tree proxy writes for an owner interrupt.
  interrupt?(): Promise<void>;
} {
  if (![config.executable, config.configDir, config.cwd].every(isAbsolute)) {
    throw new Error('Claude requires resolved local paths');
  }
  const { username } = userInfo();
  const home = config.testHome ?? homedir();
  const env: Record<string, string> = { ...config.environment, HOME: home, USER: username,
    LOGNAME: username, ...sessionEnvironment };
  if (relative(config.configDir, join(home, '.claude')) === '') delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = config.configDir;
  const input = new PassThrough({ objectMode: true });
  let launch: ClaudeLaunchEvidence | undefined;
  let nativeSessionId: string | undefined;
  const maxBudgetUsd = claudeMaxBudgetUsd(config.apiBudget);
  const permissionMode = (config.permissionMode ?? 'bypassPermissions') as PermissionMode;
  const sdk = (config.testQuery ?? query)({ prompt: input, options: {
    ...(config.resumeSession ? { resume: sessionId } : { sessionId }), cwd: config.cwd, pathToClaudeCodeExecutable: config.executable,
    ...(callbacks.hooks && { hooks: callbacks.hooks }),
    env,
    // The append belongs to this query. To change it, reopen at a round
    // boundary with the new settings and resume the original session.
    ...(config.model && { model: config.model }), ...(config.reasoningEffort && { effort: config.reasoningEffort as EffortLevel }),
    // Omitted permissionMode defaults to bypassPermissions (Full Access); PreToolUse still checks the owner's irreversible list first.
    permissionMode,
    ...(permissionMode === 'bypassPermissions' && { allowDangerouslySkipPermissions: true }),
    systemPrompt: { type: 'preset', preset: 'claude_code', append: config.systemPrompt },
    tools: { type: 'preset', preset: 'claude_code' }, disallowedTools: ['AskUserQuestion'], mcpServers: claudeToolServers(config.toolServers ?? [], env), strictMcpConfig: true, settingSources: [],
    ...(config.plugins?.length && { plugins: [...config.plugins] }),
    settings: { autoMemoryEnabled: false }, includePartialMessages: true,
    ...(maxBudgetUsd !== undefined && { maxBudgetUsd }),
    extraArgs: { 'system-prompt-snapshot': 'off', 'replay-user-messages': null },
    canUseTool: (tool, args, ctx) => callbacks.permission({
      tool, input: args, requestId: ctx.requestId, toolUseId: ctx.toolUseID,
      ...(ctx.suggestions !== undefined && { suggestions: ctx.suggestions }),
      ...(ctx.blockedPath !== undefined && { blockedPath: ctx.blockedPath }),
      ...(ctx.decisionReason !== undefined && { decisionReason: ctx.decisionReason }),
      ...(ctx.title !== undefined && { title: ctx.title }),
      ...(ctx.displayName !== undefined && { displayName: ctx.displayName }),
      ...(ctx.description !== undefined && { description: ctx.description }),
      ...(ctx.suppressAlwaysAllowRule !== undefined && { suppressAlwaysAllowRule: ctx.suppressAlwaysAllowRule }),
      ...(ctx.agentID !== undefined && { agentId: ctx.agentID }),
      signal: ctx.signal,
    }),
    spawnClaudeCodeProcess: options => {
      const cwd = options.cwd;
      if (!cwd) throw new Error('Missing resolved Claude working directory');
      if (config.workspaceIdentity) {
        const stat = statSync(cwd, { bigint: true });
        if (!stat.isDirectory() || String(stat.dev) !== config.workspaceIdentity.volumeId ||
          String(stat.ino) !== config.workspaceIdentity.fileId) throw new Error('Claude working directory identity changed before launch');
      }
      // The SDK may put the full system prompt in argv. Keep only the actual
      // setting switches from this spawn and refer to the prompt by digest.
      const args = options.args.flatMap((arg, index) => {
        if (['--strict-mcp-config', '--replay-user-messages', '--allow-dangerously-skip-permissions'].includes(arg)) return [arg];
        if (['--setting-sources=', '--max-budget-usd=', '--effort=', '--permission-mode=', '--disallowedTools='].some(flag => arg.startsWith(flag))) return [arg];
        if (['--setting-sources', '--system-prompt-snapshot', '--max-budget-usd', '--settings', '--permission-mode'].includes(arg))
          return [arg, options.args[index + 1] ?? ''];
        return [];
      });
      const option = config.resumeSession ? '--resume' : '--session-id';
      if (options.args.some((arg, index) => arg === option + '=' + sessionId ||
          (arg === option && options.args[index + 1] === sessionId))) nativeSessionId = sessionId;
      launch = { sdkVersion: claudeSdkVersion, cwd, args, promptDigest: claudePromptDigest(config.systemPrompt) };
      return proxyProcess(options, port, callbacks, () => {
        callbacks.disconnected();
        input.end();
      });
    },
  } });
  // Drive the SDK and its live control callbacks. Reports are correlated at the
  // byte boundary above, where the proxy's exact durable sequence is still available.
  const finished = (async () => { for await (const _message of sdk) { /* consumed on the wire */ } })();
  return {
    finished,
    launchEvidence: () => launch,
    async nativeSetup() {
      const initialized = await sdk.initializationResult();
      if (!nativeSessionId || !initialized.claude_code_version) return;
      return { sessionId: nativeSessionId, cliVersion: initialized.claude_code_version, sourceRef: port.tree.launchId + '/initialize/' + nativeSessionId };
    },
    stopTask: (id: string) => sdk.stopTask(id),
    async interrupt() { await sdk.interrupt(); },
    async publishRawdeskMcp(url: string): Promise<void> {
      await sdk.initializationResult();
      const result = await sdk.setMcpServers({ rawdesk: { type: 'http', url } });
      if (Object.hasOwn(result.errors, 'rawdesk') || !result.added.includes('rawdesk')) {
        throw new Error('Claude did not add the RawDesk MCP server');
      }
    },
    send(uuid: ReturnType<typeof randomUUID>, body: ClaudeContent) {
      input.write({ type: 'user', uuid, session_id: sessionId, parent_tool_use_id: null,
        message: { role: 'user', content: body } } satisfies SDKUserMessage);
    },
  };
}
