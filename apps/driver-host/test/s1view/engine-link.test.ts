import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { DriverHandshakeACK } from '@rawdesk/contracts/driver';
import type { RoundReport } from '@rawdesk/driver-claude/events';
import { CheckpointFile, enqueue } from '../../src/checkpoint.js';
import { EngineLink, type EngineConnection } from '../../src/engine-link.js';

it('renegotiates after a lost ACK and drains approval and terminal through the old report shapes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'driver-versions-'));
  try {
    const site = { instanceId: 'test', deviceId: 'mac' };
    const tree = { launchId: 'launch', treeGeneration: 1, treeId: 'tree' };
    const target = { vendorConnectionGeneration: 1, vendorSessionId: 'sdk', round: { sessionId: 's', roundId: 'r',
      occupancyGeneration: 1, attemptId: 'attempt', role: { ...site, roleId: 'worker', companyId: 'co' } } };
    const common = { sourceRef: 'sdk/result', target, toolCallId: 'tool' };
    const rich: RoundReport[] = [
      { ...common, kind: 'driver.toolResult', body: 'answer', activity: { kind: 'toolResult', toolCallId: 'tool' } },
      { kind: 'driver.activity', target, sourceRef: 'sdk/speech', body: 'hello', activity: { kind: 'speech' } },
      { kind: 'driver.toolProgress', target, reading: { body: '1', sourceSequence: 2, toolCallId: 'tool' } },
      { kind: 'driver.toolProgress', target, reading: { body: '2', sourceSequence: 2, toolCallId: 'tool' } },
      { ...common, kind: 'driver.approvalPending', vendorRequestId: 'approval', parameterDigest: 'hash', toolName: 'Read', input: { path: 'a' } },
      { kind: 'driver.terminal', target, sourceRef: 'sdk/end', state: 'completed', activityVersion: 1, finalText: 'done' },
    ];
    const store = await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1);
    await store.update(state => enqueue(state, rich));
    const queued = store.snapshot().reports;
    expect(queued).toHaveLength(5);
    const versions: DriverHandshakeACK = { kind: 'driver.handshakeAck', reportVersions: {
      'driver.activity': 1, 'driver.toolProgress': 1, 'driver.toolResult': 2, 'driver.approvalPending': 2, 'driver.terminal': 2,
    } };
    let build = '';
    const link = new EngineLink(store, 'host', async () => ({ ...site, engineLaunchId: build }), () => true);
    async function attach(id: string, deliver: EngineConnection['deliver']) {
      build = id;
      await link.handshake({ local: site, peer: site, engineLaunchId: id, generation: 1, deliver }, { kind: 'driver.handshake',
        challenge: 'challenge', tree, header: { sender: site, receiver: site, connectionGeneration: 1,
          engineLaunchId: id, protocolMajor: 1, requestId: 'checkpoint' } });
    }
    type Wire = Parameters<EngineConnection['deliver']>[0];
    const lost: Wire[] = [];
    await attach('new', async frame => {
      if (frame.kind === 'driver.checkpoint') return versions;
      lost.push(frame);
      throw new Error('lost ACK');
    });
    await vi.waitFor(() => expect(lost).toHaveLength(1));
    expect(lost[0]).toMatchObject({ activity: { kind: 'toolResult', toolCallId: 'tool' }, header: { requestId: queued[0]!.id } });
    const legacy: Wire[] = [];
    await attach('old', async frame => { if (frame.kind !== 'driver.checkpoint') legacy.push(frame); });
    await vi.waitFor(() => expect(store.snapshot().reports).toEqual([]));
    const wireFacts = (frames: Wire[]) => frames.map(({ header, ...fact }) => fact);
    expect(wireFacts(legacy)).toEqual([
      { ...common, kind: 'driver.toolResult', body: 'answer' },
      { ...common, kind: 'driver.approvalPending', parameterDigest: 'hash', vendorRequestId: 'approval' },
      { kind: 'driver.terminal', target, sourceRef: 'sdk/end', state: 'completed', finalText: 'done' },
    ]);
    expect(legacy[0]!.header.requestId).toBe(lost[0]!.header.requestId);
    const upgraded: Wire[] = [];
    await store.update(state => enqueue(state, rich));
    await attach('next', async frame => {
      if (frame.kind === 'driver.checkpoint') return versions;
      upgraded.push(frame);
    });
    await vi.waitFor(() => expect(store.snapshot().reports).toEqual([]));
    expect(wireFacts(upgraded)).toEqual([rich[0], rich[1], rich[3], rich[4], rich[5]]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
