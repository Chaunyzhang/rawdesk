import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import type { TreeIdentityReport, TreeOutput } from '@rawdesk/contracts/tree';
import { attachClaude } from '@rawdesk/driver-claude/reattach';
import { expect, it, vi } from 'vitest';
import { CheckpointFile } from '../../../src/checkpoint.js';
import { ClaudePermissions } from '../../../src/permission.js';
import { reattachSession } from '../../../src/reattach.js';
import { HostedSessions } from '../../../src/sessions.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

vi.mock('@rawdesk/driver-claude/reattach', async importOriginal => ({
  ...await importOriginal<typeof import('@rawdesk/driver-claude/reattach')>(),
  attachClaude: vi.fn(() => ({})),
}));

it('passes an approval change to a subagent callback that waits on an ended round', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'i27-changed-'));
  const { tree, seat, round, workspace } = setup('i27', 'v1');
  const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A');
  const promptId = '00000000-0000-4000-8000-000000000001';
  const target = { round, vendorSessionId: 'vendor-A', vendorConnectionGeneration: 1 };
  try {
    const changed = vi.fn();
    const admit = vi.fn(async () => ({ kind: 'unlisted' as const }));
    const engine = { owns: () => true, driverLaunchId: 'host', require: vi.fn() };
    const endpoint = await new HostedSessions('driver', 'v1', 'host').bind(store, seat, 1, { engine, encoders: {},
      approvalChanged: changed, prepareOpen: vi.fn(), io: (work: () => Promise<unknown>) => work(), releaseAtSafePoint: vi.fn() } as never,
    {} as never);
    await store.update(state => {
      state.active = { live: { target, consumptionId: 'charge-A', pendingRequests: [] }, openRequestId: 'open',
        promptId, messageIds: ['mail-1'], accepted: true, consumed: true, model: 'model', accountRef: 'account', usage: {} };
    });
    const proc = { pid: 10, parentPid: 1, processGroupId: 10, startedAtUnixMicros: 1 };
    const verified: TreeIdentityReport = { kind: 'tree.identity', tree, activeRound: round, header: header('identity'), agent: proc,
      proxy: proc, bootId: 'boot', challenge: 'challenge', executableDigest: 'digest', fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [] };
    const permissions = new ClaudePermissions(store, new AbortController().signal, admit, vi.fn());
    reattachSession(store, verified, {
      cwd: dir, tree, workspaceIdentity: { workspace, fileId: '1', volumeId: '2' },
      accountRef: 'account', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316',
      executable: '/fixture/claude', model: 'model', systemPrompt: '',
    }, { tree, header, output: (async function* () {})(), write: async () => {}, acknowledge: async () => {},
      hasUnreadOutput: () => false, detach: async () => {} }, {
      hooks: permissions.hooks, decide: async () => ({ behavior: 'allow' }), modelUsageDifferences, flush: vi.fn(),
    });
    const callbacks = vi.mocked(attachClaude).mock.lastCall![3];
    let sequence = 0;
    const record = (body: object) => callbacks.record({ kind: 'tree.output', tree, header: header('frame-' + ++sequence),
      stream: 'stdout', bytesBase64: Buffer.from(JSON.stringify({ session_id: 'vendor-A', ...body }) + '\n').toString('base64'),
      sequence, continued: false } as TreeOutput);

    const request = { kind: 'vendor' as const, target, vendorRequestId: 'hook-1', toolCallId: 'child-tool' };
    const connection = { local: device, peer: device, generation: 1, engineLaunchId: 'engine', deliver: vi.fn() };
    expect(() => endpoint.approvalChanged(connection, header('changed'), request)).toThrow('No matching live permission callback');

    // Run round A to spawn a background subagent, end round A, then receive a subagent PreToolUse callback.
    await record({ type: 'user', uuid: promptId, isReplay: true, message: { role: 'user', content: 'Start.' } });
    await record({ type: 'assistant', uuid: 'a-1', parent_tool_use_id: null, message: { id: 'm-1', model: 'model', role: 'assistant',
      content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'push', run_in_background: true } }] } });
    await record({ type: 'system', subtype: 'task_started', uuid: 's-1', task_id: 'task-1', tool_use_id: 'agent-call', description: 'push' });
    await record({ type: 'user', uuid: 'u-1', parent_tool_use_id: null, message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'agent-call', content: 'launched' }] }, tool_use_result: { status: 'async_launched', agentId: 'task-1' } });
    await record({ type: 'result', subtype: 'success', uuid: 'r-A', result: 'A done', usage: {},
      duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, total_cost_usd: 0, permission_denials: [] });
    const hook = { hook_event_name: 'PreToolUse' as const, session_id: 'vendor-A', cwd: dir, transcript_path: '',
      tool_name: 'Bash', tool_use_id: 'child-tool', tool_input: { command: 'git push' }, agent_id: 'task-1' };
    await record({ type: 'assistant', uuid: 'c-1', parent_tool_use_id: 'agent-call', message: { id: 'm-2', model: 'model', role: 'assistant',
      content: [{ type: 'tool_use', id: 'child-tool', name: 'Bash', input: hook.tool_input }] } });
    await record({ type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: 'hook',
      tool_use_id: 'child-tool', input: hook } });

    endpoint.approvalChanged(connection, header('changed'), request);
    expect(changed).toHaveBeenCalledWith(request);

    // Answered (admitted) callbacks no longer wait on a decision.
    await callbacks.hooks.PreToolUse[0].hooks[0]!(hook, 'child-tool', { signal: new AbortController().signal });
    expect(() => endpoint.approvalChanged(connection, header('changed'), request)).toThrow('No matching live permission callback');
  } finally {
    vi.mocked(attachClaude).mockClear();
    await store.release();
    await rm(dir, { recursive: true, force: true });
  }
});
