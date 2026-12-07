import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { RoundOpenedV2 } from '@rawdesk/contracts/driver';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { splitOpenedEvidence } from '@rawdesk/contracts/session-resume';
import { CheckpointFile, enqueueHarnessReport } from '../../../src/checkpoint.js';
import { EngineLink, type EngineConnection } from '../../../src/engine-link.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

it('the previous host replays a saved open and commits its ACK while preserving the companion evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-f02-checkpoint-'));
  try {
    const { tree, round, seat, permit, workspace, open } = setup('A', 'version');
    const id = open.header.requestId, file = join(root, 'checkpoint.json');
    const body: Omit<RoundOpenedV2, 'header'> = { kind: 'driver.roundOpenedV2', openRequestId: id, sourceRef: 'raw/init',
      session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId },
      target: { round, vendorSessionId: 'vendor-A', vendorConnectionGeneration: 1 },
      workspaceIdentity: { workspace, volumeId: 'volume', fileId: 'directory' }, runtime: {
        driverId: 'driver', platform: 'darwin', authMode: 'subscription', execution: device, configurationDigest: 'config',
        accountRef: permit.binding.accountRef, accountConfigVersion: permit.binding.accountConfigVersion },
      resumeEvidence: { version: 1, sourceRef: 'raw/init', executionDigest: 'a'.repeat(64), authorizationDigest: 'b'.repeat(64) } };
    const saved = splitOpenedEvidence(body);
    const store = await CheckpointFile.load(file, tree, 1, 'vendor-A');
    await store.update(state => {
      state.admission = { requestId: id, digest: openRoundDigest(open), permit,
        receipt: { state: 'possiblySent', sourceRef: id }, ...saved };
      enqueueHarnessReport(state, saved.opened);
    });
    const prior = await CheckpointFile.load(file, tree, 1, 'vendor-A');
    expect(prior.snapshot().extraReports?.[0]?.report).not.toHaveProperty('resumeEvidence');
    expect(prior.snapshot().admission?.opened).not.toHaveProperty('resumeEvidence');
    const link = new EngineLink(prior, 'host', async () => ({ ...device, engineLaunchId: 'engine' }), () => true);
    const sent: RoundOpenedV2[] = [];
    let drained!: () => void;
    const acked = new Promise<void>(resolve => { drained = resolve; });
    const connection: EngineConnection = { local: device, peer: device, engineLaunchId: 'engine', generation: 1, drained,
      async deliver(fact) {
        if (fact.kind === 'driver.checkpoint') return { kind: 'driver.handshakeAck', reportVersions: { 'driver.roundOpenedV2': 1 } };
        if (fact.kind === 'driver.roundOpenedV2') sent.push(fact);
      } };
    await link.handshake(connection, { kind: 'driver.handshake', header: header('connect'), tree, challenge: 'q' });
    await acked;
    await link.replayOpened(connection, header(id));
    expect(sent).toEqual(Array(2).fill({ ...saved.opened, header: header(JSON.stringify([body.kind, id])) }));
    const disk = JSON.parse(await readFile(file, 'utf8'));
    expect(disk.extraReports).toEqual([]);
    expect(disk.admission.resumeEvidence).toEqual(body.resumeEvidence);
    expect(disk.admission.opened).toEqual(saved.opened);
    link.release();
  } finally { await rm(root, { recursive: true, force: true }); }
});
