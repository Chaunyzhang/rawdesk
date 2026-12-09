import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { expect, it, onTestFinished, vi } from 'vitest';
import { translateClaudeControlLine } from '../../../src/control.js';
import { claudeAsksOwner, type AppliedConfig, type ClaudeRound } from '../../../src/events.js';
import { claudePermissionModes } from '../../../src/models.js';
import { startClaude } from '../../../src/sdk.js';

const { queries } = vi.hoisted(() => ({ queries: [] as { close(): void }[] }));
vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...sdk, query: (request: Parameters<typeof sdk.query>[0]) => {
    const live = sdk.query(request);
    queries.push(live);
    return live;
  } };
});

const site = { deviceId: 'desk', instanceId: 'instance' };
const role = { ...site, worldId: 'world', roleId: 'editor' };
const target = { round: { role, sessionId: 'seat-session', occupancyGeneration: 1, roundId: 'round', attemptId: 'original' },
  vendorSessionId: 'claude-session', vendorConnectionGeneration: 1 };
const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
const header = (requestId: string) => ({ requestId, sender: site, receiver: site, protocolMajor: 1,
  connectionGeneration: 1, engineLaunchId: 'engine' });
const config: AppliedConfig = { cwd: '/work', tree,
  workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, fileId: 'f', volumeId: 'v' },
  accountRef: 'account', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316' };
const active = (): ClaudeRound => ({ live: { target, consumptionId: 'charge', pendingRequests: [] }, openRequestId: 'open',
  promptId: 'prompt', messageIds: ['mail'], model: 'main-model', accountRef: 'account', accepted: true, consumed: true, usage: {} });
const ask = JSON.stringify({ type: 'control_request', request_id: 'ask', request: {
  subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-call', input: { file_path: '/work/a.txt', content: 'a' } } });

async function launchClaude(permissionMode?: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'rawdesk-pm-claude-'));
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('USERPROFILE', cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const output = new PassThrough({ objectMode: true });
  let sequence = 0;
  const events = new EventEmitter();
  const exit = () => { setImmediate(() => events.emit('exit', 0, null)); return true; };
  const child = vi.fn((_options: { args: string[] }) => ({ events, output: output as AsyncIterable<TreeOutput>,
    killed: false, exitCode: null, kill: exit, endInput: async () => { exit(); } }));
  const initRequests: Record<string, unknown>[] = [];
  const hook = vi.fn(async () => ({}));
  const session = startClaude({ cwd, configDir: cwd, executable: process.execPath, environment: {}, systemPrompt: 'prompt',
    ...(permissionMode && { permissionMode }) },
    '00000000-0000-4000-8000-000000000034', {
      tree, header, launch: child, acknowledge: async () => {},
      async write(frame) {
        const message = JSON.parse(Buffer.from(frame.bytesBase64, 'base64').toString('utf8'));
        const subtype = message.request?.subtype;
        if (subtype === 'initialize') initRequests.push(message.request);
        if (subtype !== 'initialize' && subtype !== 'mcp_set_servers') return;
        const response = subtype === 'initialize'
          ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: [] }
          : { added: ['rawdesk'], removed: [], errors: {} };
        const line = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
        output.write({ kind: 'tree.output', tree, header: header(message.request_id), stream: 'stdout',
          bytesBase64: Buffer.from(line + '\n').toString('base64'), sequence: ++sequence, continued: false } satisfies TreeOutput);
      },
    }, { hooks: { PreToolUse: [{ hooks: [hook] }] }, record: async () => 'new', disconnected: () => {}, answered: async () => {},
      permission: async () => ({ behavior: 'deny', message: 'test transport' }) });
  const drained = session.finished.catch(() => {});
  try {
    await session.publishRawdeskMcp('http://127.0.0.1:1234/mcp');
    return { argv: child.mock.calls[0]![0].args, evidence: session.launchEvidence()!.args, init: initRequests[0]! };
  } finally {
    queries.pop()!.close();
    output.end();
    await drained;
  }
}

it('offers the modes that keep the owner in charge, and one that never asks', () => {
  expect(claudePermissionModes.map(row => [row.mode, row.asks])).toEqual([
    ['default', true], ['acceptEdits', true], ['plan', true], ['bypassPermissions', false]]);
  expect(claudePermissionModes.filter(row => row.isDefault).map(row => row.mode)).toEqual(['default']);
});

it('puts can_use_tool to the owner only under a chosen mode that asks', () => {
  expect(claudeAsksOwner(undefined)).toBe(false);
  expect(claudeAsksOwner('bypassPermissions')).toBe(false);
  expect(claudeAsksOwner('default')).toBe(true);
  expect(claudeAsksOwner('acceptEdits')).toBe(true);
  // A mode a later Claude adds asks until RawDesk knows otherwise.
  expect(claudeAsksOwner('someNewMode')).toBe(true);
});

it('marks the question for the owner unless already owner-approved in PreToolUse (S10)', () => {
  const [asked] = translateClaudeControlLine(active(), { ...config, permissionMode: 'default' }, ask, 1, 1000);
  expect(asked).toMatchObject({ kind: 'driver.approvalPending', vendorRequestId: 'ask', toolCallId: 'tool-call',
    toolName: 'Write', ownerAsk: true, brakeChecked: true });
  const [alreadyApproved] = translateClaudeControlLine(active(),
    { ...config, permissionMode: 'default', ownerApproved: () => true }, ask, 1, 1000);
  expect(alreadyApproved).toMatchObject({ kind: 'driver.approvalPending', vendorRequestId: 'ask' });
  expect(alreadyApproved).not.toHaveProperty('ownerAsk');
  expect(alreadyApproved).not.toHaveProperty('brakeChecked');
  const [legacy] = translateClaudeControlLine(active(), config, ask, 1, 1000);
  expect(legacy).toMatchObject({ kind: 'driver.approvalPending', vendorRequestId: 'ask' });
  expect(legacy).not.toHaveProperty('ownerAsk');
  expect(legacy).not.toHaveProperty('brakeChecked');
});

it('passes --permission-mode and opt-in only when chosen, keeps PreToolUse under bypassPermissions, and stays unchanged without a mode', async () => {
  const none = await launchClaude(undefined);
  expect(none.argv.some(arg => arg.startsWith('--permission-mode'))).toBe(false);
  expect(none.argv).not.toContain('--allow-dangerously-skip-permissions');
  expect(none.evidence.some(arg => arg.startsWith('--permission-mode'))).toBe(false);
  expect(none.evidence).not.toContain('--allow-dangerously-skip-permissions');

  const askMode = await launchClaude('default');
  expect(askMode.argv.join(' ')).toMatch(/--permission-mode[= ]default/);
  expect(askMode.argv).not.toContain('--allow-dangerously-skip-permissions');
  expect(askMode.evidence.join(' ')).toMatch(/--permission-mode[= ]default/);

  const bypass = await launchClaude('bypassPermissions');
  expect(bypass.argv.join(' ')).toMatch(/--permission-mode[= ]bypassPermissions/);
  expect(bypass.argv).toContain('--allow-dangerously-skip-permissions');
  expect(bypass.evidence.join(' ')).toMatch(/--permission-mode[= ]bypassPermissions/);
  expect(bypass.evidence).toContain('--allow-dangerously-skip-permissions');
  // The irreversible PreToolUse hook is still registered in initialize under bypassPermissions.
  expect((bypass.init.hooks as { PreToolUse?: unknown[] } | undefined)?.PreToolUse?.length).toBeGreaterThan(0);
});
