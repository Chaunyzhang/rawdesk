import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { DriverCapabilities } from '@rawdesk/contracts/driver';
import type { RoundReport } from '@rawdesk/driver-claude/events';
import { CheckpointFile, enqueue } from '../../src/checkpoint.js';
import { EngineLink, type EngineConnection } from '../../src/engine-link.js';

it('replays unacknowledged reports across reconnect with all fields preserved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'driver-versions-'));
  try {
    const site = { instanceId: 'test', deviceId: 'mac' };
    const tree = { launchId: 'launch', treeGeneration: 1, treeId: 'tree' };
    const target = { vendorConnectionGeneration: 1, vendorSessionId: 'sdk', round: { sessionId: 's', roundId: 'r',
      occupancyGeneration: 1, attemptId: 'attempt', role: { ...site, roleId: 'worker', worldId: 'co' } } };
    const common = { sourceRef: 'sdk/result', target, toolCallId: 'tool' };
    const rich: RoundReport[] = [
      { ...common, kind: 'driver.toolResult', body: 'answer', activity: { kind: 'toolResult', toolCallId: 'tool' } },
      { kind: 'driver.activity', target, sourceRef: 'sdk/speech', body: 'hello', activity: { kind: 'speech' } },
      { kind: 'driver.toolProgress', target, reading: { body: '1', sourceSequence: 2, toolCallId: 'tool' } },
      { kind: 'driver.toolProgress', target, reading: { body: '2', sourceSequence: 2, toolCallId: 'tool' } },
      { ...common, kind: 'driver.approvalPending', vendorRequestId: 'approval', parameterDigest: 'hash', toolName: 'Read', input: { path: 'a' } },
      { kind: 'driver.terminal', target, sourceRef: 'sdk/end', state: 'completed', activityVersion: 1, finalText: 'done' },
    ];
    const store = await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1, undefined, { testSkipSync: true });
    await store.update(state => enqueue(state, rich));
    const queued = store.snapshot().reports;
    expect(queued).toHaveLength(5);
    let build = '';
    const link = new EngineLink(store, 'host', async () => ({ ...site, engineLaunchId: build }), () => true);
    const capabilities: DriverCapabilities = { permissionReply: false, formReply: false, interrupt: false, intervene: false,
      stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };
    async function attach(id: string, deliver: EngineConnection['deliver'], drained?: () => void) {
      build = id;
      await link.handshake({ local: site, peer: site, engineLaunchId: id, generation: 1, deliver, ...(drained && { drained }) },
        { kind: 'driver.handshake', challenge: 'challenge', tree, header: { sender: site, receiver: site, connectionGeneration: 1,
          engineLaunchId: id, protocolMajor: 1, requestId: 'checkpoint' } }, capabilities);
    }
    type Wire = Parameters<EngineConnection['deliver']>[0];
    const lost: Wire[] = [];
    const firstLost = Promise.withResolvers<void>();
    await attach('new', async frame => {
      if (frame.kind === 'driver.checkpoint') return {};
      lost.push(frame);
      firstLost.resolve();
      throw new Error('lost ACK');
    });
    await firstLost.promise;
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ activity: { kind: 'toolResult', toolCallId: 'tool' }, header: { requestId: queued[0]!.id } });
    const replayed: Wire[] = [];
    const drained = Promise.withResolvers<void>();
    await attach('next', async frame => { if (frame.kind !== 'driver.checkpoint') replayed.push(frame); }, () => drained.resolve());
    await drained.promise;
    expect(store.snapshot().reports).toEqual([]);
    const wireFacts = (frames: Wire[]) => frames.map(({ header, ...fact }) => fact);
    expect(wireFacts(replayed)).toEqual([rich[0], rich[1], rich[3], rich[4], rich[5]]);
    expect(replayed[0]!.header.requestId).toBe(lost[0]!.header.requestId);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
