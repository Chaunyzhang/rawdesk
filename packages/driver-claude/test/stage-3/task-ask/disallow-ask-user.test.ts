import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { Options, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { expect, it, onTestFinished, vi } from 'vitest';
import { translateLine, type AppliedConfig, type ClaudeRound } from '../../../src/events.js';
import { allowPreToolUse, claudeVendorQuestionTool, preToolUseHooks } from '../../../src/pre-tool.js';
import { attachClaude } from '../../../src/reattach.js';
import { startClaude } from '../../../src/sdk.js';

const { queries } = vi.hoisted(() => ({ queries: [] as { options: Options }[] }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn((request: { prompt: AsyncIterable<unknown>; options: Options }) => {
    queries.push(request);
    return {
      initializationResult: vi.fn(async () => ({})),
      setMcpServers: vi.fn(async () => ({ added: ['rawdesk'], errors: {} })),
      async *[Symbol.asyncIterator]() {},
    };
  }),
}));

const site = { deviceId: 'desk', instanceId: 'instance' };
const role = { ...site, worldId: 'world', roleId: 'raw' };
const target = {
  round: { role, sessionId: 'seat', occupancyGeneration: 1, roundId: 'round', attemptId: 'attempt' },
  vendorSessionId: 'claude-session', vendorConnectionGeneration: 1,
};
const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
const header = (requestId: string) => ({
  requestId, sender: site, receiver: site, protocolMajor: 1, connectionGeneration: 1, engineLaunchId: 'engine',
});

it('denies AskUserQuestion in startClaude and attachClaude canUseTool without asking owner permission', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'rawdesk-claude-ask-'));
  onTestFinished(() => { rmSync(cwd, { recursive: true, force: true }); });
  const permission = vi.fn(async () => ({ behavior: 'allow' as const }));
  const port = {
    tree,
    launch: vi.fn(() => ({ events: new EventEmitter(), output: (async function* () {})(),
      killed: false, exitCode: null, kill: vi.fn(), endInput: async () => {} })),
    header, write: vi.fn(), acknowledge: vi.fn(),
  };

  startClaude({ cwd, configDir: cwd, executable: '/fixture/claude', environment: {}, systemPrompt: 'prompt' },
    'session-1', port, { record: vi.fn(), disconnected: vi.fn(), answered: vi.fn(), permission });
  const sdkCanUseTool = queries.at(-1)!.options.canUseTool!;
  const signal = new AbortController().signal;

  const askDeny = await sdkCanUseTool(claudeVendorQuestionTool, { questions: [] }, {
    signal, toolUseID: 'tool-ask', requestId: 'req-ask-1', decisionReason: 'question',
  });
  expect(askDeny).toEqual({ behavior: 'deny', message: expect.stringContaining('inbox_ask') });
  expect(permission).not.toHaveBeenCalled();

  await sdkCanUseTool('Bash', { command: 'echo ok' }, { signal, toolUseID: 'tool-bash', requestId: 'req-bash-1' });
  expect(permission).toHaveBeenCalledTimes(1);

  const reattachPermission = vi.fn(async () => ({ behavior: 'allow' as const }));
  const output = new PassThrough({ objectMode: true });
  attachClaude({ cwd, executable: '/fixture/claude', systemPrompt: 'prompt' }, 'session-2', {
    tree, header, output: output as AsyncIterable<TreeOutput>, write: async () => {}, acknowledge: async () => {},
    detach: async () => { output.end(); }, hasUnreadOutput: () => false,
  }, {
    hooks: preToolUseHooks(async () => allowPreToolUse()),
    record: async () => [], permission: reattachPermission, answered: async () => {}, disconnected: () => {}, io: work => work(),
  });
  const reattachCanUseTool = queries.at(-1)!.options.canUseTool!;
  const reattachDeny = await reattachCanUseTool(claudeVendorQuestionTool, { questions: [] }, {
    signal, toolUseID: 'tool-ask-2', requestId: 'req-ask-2',
  });
  expect(reattachDeny).toEqual({ behavior: 'deny', message: expect.stringContaining('inbox_ask') });
  expect(reattachPermission).not.toHaveBeenCalled();
});

it('denies AskUserQuestion in PreToolUse hook and emits no driver.approvalPending card', async () => {
  const decide = vi.fn(async () => allowPreToolUse());
  const hooks = preToolUseHooks(decide);
  const input: PreToolUseHookInput = {
    session_id: target.vendorSessionId, cwd: '/work', transcript_path: '/fixture/transcript',
    hook_event_name: 'PreToolUse', tool_use_id: 'call-ask', tool_name: claudeVendorQuestionTool,
    tool_input: { questions: [{ question: '选哪个？' }] }, permission_mode: 'default',
  };
  const signal = new AbortController().signal;
  const hookAnswer = await hooks.PreToolUse[0].hooks[0]!(input, 'call-ask', { signal });
  expect(hookAnswer).toMatchObject({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('inbox_ask'),
    },
  });
  expect(decide).not.toHaveBeenCalled();

  const round: ClaudeRound = {
    live: { target, consumptionId: 'c', pendingRequests: [] },
    openRequestId: 'open', promptId: 'p', messageIds: ['m'], model: 'm', accountRef: 'a', accepted: true, consumed: true, usage: {},
  };
  const cfg: AppliedConfig = {
    cwd: '/work', tree, permissionMode: 'default',
    workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, fileId: 'f', volumeId: 'v' },
    accountRef: 'a', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316',
  };
  expect(translateLine(round, cfg, JSON.stringify({
    type: 'control_request', request_id: 'req-pre',
    request: { subtype: 'hook_callback', callback_id: 'cb', tool_use_id: 'call-ask', input },
  }), 1, 1000)).toEqual([]);
  expect(translateLine(round, cfg, JSON.stringify({
    type: 'control_request', request_id: 'req-can',
    request: { subtype: 'can_use_tool', tool_name: claudeVendorQuestionTool, tool_use_id: 'call-ask', input: input.tool_input },
  }), 2, 1001)).toEqual([]);
  expect(round.live.pendingRequests).toEqual([]);
});
