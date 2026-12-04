import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import type { TreeIdentityReport, TreeOutput } from '@rawdesk/contracts/tree';
import { attachClaude } from '@rawdesk/driver-claude/reattach';
import { sendClaudeMail } from '@rawdesk/driver-claude/control';
import { expect, it, vi } from 'vitest';
import { CheckpointFile } from '../../../src/checkpoint.js';
import { ClaudePermissions } from '../../../src/permission.js';
import { reattachSession } from '../../../src/reattach.js';

vi.mock('@rawdesk/driver-claude/reattach', async importOriginal => ({
  ...await importOriginal<typeof import('@rawdesk/driver-claude/reattach')>(),
  attachClaude: vi.fn(() => ({})),
}));

it('checkpoints an original approval and a proxy queue receipt on the attached pipe, once per sequence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rawdesk-claude-reattach-'));
  try {
    const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
    const store = await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1);
    const site = { deviceId: 'desk', instanceId: 'instance' };
    const role = { ...site, companyId: 'company', roleId: 'editor' };
    const round = { role, sessionId: 'rawdesk-session', occupancyGeneration: 2, roundId: 'round', attemptId: 'current' };
    const target = { round, vendorSessionId: store.snapshot().vendorSessionId, vendorConnectionGeneration: 1 };
    const previous = { ...target, round: { ...round, attemptId: 'previous' } };
    const header = (requestId: string) => ({ requestId, sender: site, receiver: site, protocolMajor: 1,
      engineLaunchId: 'engine', connectionGeneration: 1 });
    const promptId = '00000000-0000-4000-8000-000000000001';
    const batch = '00000000-0000-4000-8000-000000000002';
    await store.update(state => {
      state.active = { live: { target, consumptionId: 'charge', pendingRequests: [] }, openRequestId: 'open',
        promptId, messageIds: ['mail-1'], accepted: true, consumed: true, model: 'model', accountRef: 'account', usage: {} };
      Object.assign(state, { activityOwners: { calls: { '/call': { target: previous, name: 'Bash' } }, tasks: {} } });
    });
    const proc = { pid: 10, parentPid: 1, processGroupId: 10, startedAtUnixMicros: 1 };
    const verified: TreeIdentityReport = { kind: 'tree.identity', tree, activeRound: round, header: header('identity'), agent: proc,
      proxy: proc, bootId: 'boot', challenge: 'challenge', executableDigest: 'digest', fileDescriptorLimit: 1024,
      unconfirmedBytes: 0, positions: [] };
    const decide = vi.fn();
    const admit = vi.fn();
    const permissions = new ClaudePermissions(store, new AbortController().signal, admit, () => {});
    reattachSession(store, verified, {
      cwd: dir, tree, workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, fileId: '1', volumeId: '2' },
      accountRef: 'account', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316',
      executable: '/fixture/claude', model: 'model', systemPrompt: '',
    }, { tree, header, output: (async function* () {})(), write: async () => {}, acknowledge: async () => {},
      hasUnreadOutput: () => false, detach: async () => {},
    }, { hooks: permissions.hooks, decide, modelUsageDifferences, flush: () => {} });
    const callbacks = vi.mocked(attachClaude).mock.lastCall![3];
    const frame = (sequence: number, body: object): TreeOutput => ({
      kind: 'tree.output', tree, header: header('frame-' + sequence), stream: 'stdout',
      bytesBase64: Buffer.from(JSON.stringify(body) + '\n').toString('base64'), sequence, continued: false,
    });
    const hook = { hook_event_name: 'PreToolUse' as const, session_id: target.vendorSessionId, cwd: dir,
      transcript_path: '', tool_name: 'Bash', tool_use_id: 'call', tool_input: { command: 'echo fixture' } };
    const late = frame(1, { type: 'control_request', request_id: 'late-hook',
      request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'call', input: hook } });
    expect(await callbacks.record(late)).toHaveLength(1);
    expect(await callbacks.record(late)).toEqual([]);
    const [activity] = store.snapshot().reports.map(entry => entry.report);
    expect(activity).toMatchObject({ kind: 'driver.activity', target: previous, activity: { kind: 'approval', toolCallId: 'call' } });
    if (activity?.kind !== 'driver.activity') throw new Error('Missing attached approval activity');
    expect(JSON.parse(activity.body).vendorRequestId).toBe('late-hook');
    expect(store.snapshot().active?.live.pendingRequests).toEqual([]);
    const signal = new AbortController().signal;
    const response = await callbacks.hooks.PreToolUse[0].hooks[0]!(hook, 'call', { signal });
    expect(response).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await callbacks.permission({ requestId: 'late-hook', toolUseId: 'call', tool: 'Bash', input: hook.tool_input, signal }))
      .toBeNull();
    expect(decide).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();

    await callbacks.record(frame(2, { type: 'user', session_id: target.vendorSessionId, uuid: promptId, isReplay: true,
      message: { role: 'user', content: 'Start.' } }));
    await sendClaudeMail(store, () => ({ send: vi.fn() }), header('send'), { target, promptId: batch, inputs: [
      { messageId: 'mail-2', conversationId: 'owner/editor', body: 'Follow up.',
        sender: { ...site, companyId: 'company', kind: 'owner', subjectId: 'owner' } },
    ] });
    await callbacks.record(frame(3, { type: 'control_response',
      response: { subtype: 'success', request_id: 'tree-interrupt', response: { still_queued: [batch] } } }));
    const receipt = store.snapshot().reports.map(entry => entry.report).find(report =>
      report.kind === 'driver.activity' && report.activity.kind === 'interrupt');
    if (receipt?.kind !== 'driver.activity') throw new Error('Missing attached queue receipt');
    expect(receipt.target).toEqual(target);
    expect(JSON.parse(receipt.body)).toMatchObject({ requestId: 'tree-interrupt', inputs: [{ promptId: batch, state: 'stillQueued' }] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
