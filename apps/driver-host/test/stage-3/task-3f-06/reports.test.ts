import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { RoundOpenedV2 } from '@rawdesk/contracts/driver';
import { recordClaudeReports } from '../../../src/child-observations.js';
import { CheckpointFile, enqueueHarnessReport } from '../../../src/checkpoint.js';
import { EngineLink, type EngineConnection } from '../../../src/engine-link.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

it.each([1, 2])('keeps hot-open evidence on disk and negotiates queued and replayed opens with peer %i', async version => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-f06-report-'));
  const { tree, seat, round, permit, open, workspace } = setup('A', 'version');
  const request = open.header.requestId;
  const file = join(dir, 'driver.json');
  const evidence = { version: 1 as const, sourceRef: 'raw/init', executionDigest: 'a'.repeat(64), authorizationDigest: 'b'.repeat(64) };
  const opening: Omit<RoundOpenedV2, 'header'> = { kind: 'driver.roundOpenedV2', openRequestId: request, sourceRef: 'open',
    session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId },
    target: { round, vendorSessionId: 'vendor', vendorConnectionGeneration: 1 },
    workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' }, runtime: { execution: device, driverId: 'claude',
      accountRef: 'account', accountConfigVersion: '1', configurationDigest: 'original', platform: 'darwin', authMode: 'subscription' } };
  try {
    const store = await CheckpointFile.load(file, tree, 1, 'vendor');
    await store.update(state => {
      state.admission = { requestId: request, digest: 'open', permit, receipt: { state: 'possiblySent', sourceRef: 'prompt' } };
      enqueueHarnessReport(state, { ...opening, openRequestId: 'earlier' });
      state.runningOpening = opening;
      state.runningOpeningEvidence = evidence;
      recordClaudeReports(state, [{ kind: 'driver.accepted', evidenceRef: 'ack', target: opening.target,
        vendorRequestId: 'prompt', messageIds: ['mail'] }], '{}', 42);
      expect(state.runningOpening).toBeUndefined();
      expect(state.runningOpeningEvidence).toBeUndefined();
      expect(state.admission.opened).toEqual(opening);
      expect(state.admission.resumeEvidence).toEqual(evidence);
      expect(state.extraReports!.at(-1)).toMatchObject({ report: opening, resumeEvidence: evidence });
      delete state.extraReports!.at(-1)!.resumeEvidence; // F02 admission-only disk layout.
    });
    const link = new EngineLink(await CheckpointFile.load(file, tree, 1, 'vendor'), 'host', async () => ({ ...device, engineLaunchId: 'engine' }), () => true);
    try {
      const drained = Promise.withResolvers<void>(), sent: RoundOpenedV2[] = [];
      const peer: EngineConnection = { local: device, peer: device, engineLaunchId: 'engine', generation: 1, drained: drained.resolve,
        async deliver(fact) {
          if (fact.kind === 'driver.checkpoint') return { kind: 'driver.handshakeAck', reportVersions: { 'driver.roundOpenedV2': version } };
          if (fact.kind === 'driver.roundOpenedV2') sent.push(fact);
        } };
      await link.handshake(peer, { kind: 'driver.handshake', tree, challenge: 'q', header: header('connect') });
      await drained.promise;
      await link.replayOpened(peer, header(request));
      expect(sent.map(f => f.openRequestId)).toEqual(['earlier', request, request]);
      expect(sent[0]).not.toHaveProperty('resumeEvidence');
      const id = JSON.stringify([opening.kind, request, ...(version === 2 ? [2] : [])]);
      for (const received of sent.slice(1)) expect(received).toEqual({ ...opening, header: header(id), ...(version === 2 && { resumeEvidence: evidence }) });
    } finally { link.release(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
