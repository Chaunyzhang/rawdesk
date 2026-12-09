import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { query, type ModelInfo, type SDKUserMessage, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { AgentModel } from '@rawdesk/contracts/harness';
export { claudePermissionModes } from './permission-modes.js';
import { sessionEnvironment } from './capabilities.js';

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => !!text(item)) : [];

// The initialize reply lists the choices the CLI offers. An alias row names the exact
// model in resolvedModel. The row whose value is "default" names Claude's recommended model.
export function claudeModelTable(rows: readonly Partial<ModelInfo>[]): AgentModel[] {
  const table = new Map<string, AgentModel>();
  let recommended: string | undefined;
  for (const row of rows) {
    const value = text(row.value);
    if (!value) continue;
    const model = text(row.resolvedModel) ?? value;
    if (value === 'default') {
      // Without resolvedModel the default row names no model.
      if (!text(row.resolvedModel)) continue;
      recommended = model;
    }
    const efforts = row.supportsEffort === false ? [] : strings(row.supportedEffortLevels);
    const entry = table.get(model) ?? { model, efforts: [] };
    for (const effort of efforts) if (!entry.efforts.includes(effort)) entry.efforts.push(effort);
    if (value !== 'default') {
      if (value !== model) entry.aliases = [...new Set([...entry.aliases ?? [], value])];
      const displayName = text(row.displayName), description = typeof row.description === 'string' ? row.description : undefined;
      if (displayName && !entry.displayName) entry.displayName = displayName;
      if (description !== undefined && entry.description === undefined) entry.description = description;
    }
    table.set(model, entry);
  }
  if (recommended) table.get(recommended)!.isDefault = true;
  return [...table.values()];
}

export interface ClaudeModelProbe {
  executable: string;
  cwd: string;
  // Built by the caller from officialEnvironment, so CLAUDE_CONFIG_DIR is set only for a non-default directory.
  environment: Record<string, string>;
  timeoutMs: number;
}

// Initialize only: no user message, no session file, no MCP servers, no personal settings or memory.
export async function listClaudeModels(probe: ClaudeModelProbe): Promise<AgentModel[]> {
  const input = new PassThrough({ objectMode: true });
  let child: ChildProcess | undefined;
  const abort = new AbortController();
  const sdk = query({ prompt: input as AsyncIterable<SDKUserMessage>, options: {
    cwd: probe.cwd, pathToClaudeCodeExecutable: probe.executable, env: { ...probe.environment, ...sessionEnvironment },
    settingSources: [], strictMcpConfig: true, mcpServers: {}, settings: { autoMemoryEnabled: false },
    persistSession: false, abortController: abort,
    spawnClaudeCodeProcess: options => {
      child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'] });
      return child as unknown as SpawnedProcess;
    },
  } });
  let timer: NodeJS.Timeout | undefined;
  try {
    const rows = await Promise.race([sdk.supportedModels(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('Claude model list timed out')), probe.timeoutMs);
    })]);
    return claudeModelTable(rows);
  } finally {
    clearTimeout(timer);
    input.end();
    sdk.close();
    abort.abort();
    const running = child?.pid && child.exitCode === null && child.signalCode === null ? child : undefined;
    if (running) {
      const exited = once(running, 'exit');
      running.kill('SIGKILL');
      await exited;
    }
  }
}
