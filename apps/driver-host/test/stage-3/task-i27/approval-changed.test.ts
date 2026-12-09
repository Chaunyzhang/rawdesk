import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CheckpointFile, childRequestKey, claudeRequests } from '../../../src/checkpoint.js';
import { HostedSessions } from '../../../src/sessions.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

// Review 2a #6.1: the owner's decision wakes a background subagent's PreToolUse after its round ended.
it('passes an approval change to a subagent callback that waits on an ended round', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'i27-changed-'));
  const { tree, seat, round } = setup('i27', 'v1');
  const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A');
  try {
    const changed = vi.fn();
    const engine = { owns: () => true, driverLaunchId: 'host', require: vi.fn() };
    const endpoint = await new HostedSessions('driver', 'v1', 'host').bind(store, seat, 1, { engine, encoders: {}, approvalChanged: changed,
      prepareOpen: vi.fn(), io: (work: () => Promise<unknown>) => work(), releaseAtSafePoint: vi.fn() } as never, {} as never);
    const target = { round, vendorSessionId: 'vendor-A', vendorConnectionGeneration: 1 };
    const request = { kind: 'vendor' as const, target, vendorRequestId: 'hook-1', toolCallId: 'child-tool' };
    const connection = { local: device, peer: device, generation: 1, engineLaunchId: 'engine', deliver: vi.fn() };
    expect(() => endpoint.approvalChanged(connection, header('changed'), request)).toThrow('No matching live permission callback');
    await store.update(state => {
      state.childPermissions = { [childRequestKey(target, 'hook-1')]: { kind: 'claudePreToolUse', state: 'waiting', target,
        vendorRequestId: 'hook-1', toolCallId: 'child-tool', toolName: 'Bash', parameterDigest: 'd', child: { taskId: 'task-1', taskGeneration: 1 } } };
    });
    endpoint.approvalChanged(connection, header('changed'), request);
    expect(changed).toHaveBeenCalledWith(request);
    // Answered (admitted) callbacks no longer wait on a decision.
    await store.update(state => { claudeRequests(state)[0]![1].state = 'admitted'; });
    expect(() => endpoint.approvalChanged(connection, header('changed'), request)).toThrow('No matching live permission callback');
  } finally {
    await store.release();
    await rm(dir, { recursive: true, force: true });
  }
});
