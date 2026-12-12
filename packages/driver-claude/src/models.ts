import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { query, type ModelInfo, type SDKUserMessage, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { AgentModel } from '@rawdesk/contracts/harness';
export { claudePermissionModes } from './permission-modes.js';
import { sessionEnvironment } from './capabilities.js';

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => !!text(item)) : [];

export const claudeModelSpecs = [
  // Context window and maxOutputTokens verified against Claude Code 2.1.316 (SDK 0.3.316) result.modelUsage on 2026-12-10.
  { model: 'claude-opus-5-5', aliases: ['opus'], contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
  { model: 'claude-fable-5-2', aliases: [], contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
  { model: 'claude-sonnet-5-5', aliases: ['sonnet'], contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
  { model: 'claude-haiku-5-5', aliases: ['haiku'], contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
  { model: 'claude-fable-5-1', aliases: ['fable'], contextTokens: 1_000_000, outputReserveTokens: 64_000, estimateMarginTokens: 10_000 },
  { model: 'claude-sonnet-5', aliases: [], contextTokens: 1_000_000, outputReserveTokens: 64_000, estimateMarginTokens: 10_000 },
  { model: 'claude-opus-5', aliases: [], contextTokens: 1_000_000, outputReserveTokens: 64_000, estimateMarginTokens: 10_000 },
  { model: 'claude-fable-5', aliases: [], contextTokens: 1_000_000, outputReserveTokens: 64_000, estimateMarginTokens: 10_000 },
  { model: 'claude-opus-4-8', aliases: [], contextTokens: 1_000_000, outputReserveTokens: 64_000, estimateMarginTokens: 10_000 },
  { model: 'claude-opus-4-7', aliases: [], contextTokens: 1_000_000, outputReserveTokens: 64_000, estimateMarginTokens: 10_000 },
  { model: 'claude-opus-4-6', aliases: [], contextTokens: 200_000, outputReserveTokens: 64_000, estimateMarginTokens: 4_000 },
  { model: 'claude-sonnet-4-6', aliases: [], contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000 },
  { model: 'claude-haiku-4-5-20251001', aliases: ['claude-haiku-4-5'], contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000 },
] as const;

export type VerifiedModelSpec = {
  contextTokens: number;
  outputReserveTokens: number;
  estimateMarginTokens: number;
  aliases?: readonly string[];
};

export const claudeModelCapacities: Readonly<Record<string, VerifiedModelSpec>> = Object.fromEntries(
  claudeModelSpecs.map(({ model, aliases, contextTokens, outputReserveTokens, estimateMarginTokens }) => [
    model, { contextTokens, outputReserveTokens, estimateMarginTokens, ...(aliases.length && { aliases }) },
  ]),
);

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
  return withClaudeProbe(probe, async sdk => claudeModelTable(await sdk.supportedModels()));
}

export async function withClaudeProbe<Result>(probe: ClaudeModelProbe, run: (sdk: ReturnType<typeof query>) => Promise<Result>) {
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
    return await Promise.race([run(sdk), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('Claude control request timed out')), probe.timeoutMs);
    })]);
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
