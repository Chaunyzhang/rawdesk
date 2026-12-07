import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import type { ResumeComparisonInput } from '@rawdesk/contracts/session-resume';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import type { StreamPosition } from '@rawdesk/contracts/driver';
import { harnessHandshakeAck } from '../../../src/execution/ingest.js';
import { put } from '../../../src/execution/wake.js';
import { boundaryRoundVersion, roundBoundaries, type BoundaryPorts } from '../../../src/execution/round-boundary.js';
import { running, header } from '../../stage-2/task-11/fixture.js';

const vectors: [string, ResumeComparisonInput, ResumeComparisonInput, boolean][] =
  createRequire(import.meta.url)('../../../../../apps/supervisor/test/stage-3/task-3f-06/vectors.cjs');
const version = { build: { buildId: 'build', artifactDigest: 'a'.repeat(64) }, driverVersion: 'sdk',
  executable: { path: '/vendor', version: '1', digest: 'b'.repeat(64) } };
const positions: StreamPosition[] = [{ stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: 8, gaps: [] }];

function boundary(left: ResumeComparisonInput, right: ResumeComparisonInput, observation = left) {
  const f = running();
  const { target, session } = f;
  const identity = f.row('execution.send', target.round.attemptId)!.identity as TreeIdentityReport;
  const original = { ...left, session, version, vendorSessionId: target.vendorSessionId, generation: 1,
    bootId: identity.bootId, agent: identity.agent! };
  const ports: BoundaryPorts = {
    probe: async () => ({ compatible: true, sourceRef: 'probe' }),
    observe: async () => ({ ...observation, loadedProgram: version.executable, resume: { state: 'supported', sourceRef: 'native' },
      status: { session, target, positions, blockers: [], state: 'active' } }),
    release: async request => ({ ...request, session, state: 'released', sourceRef: 'released' }),
    restore: async ({ handoffId, claim }) => ({ handoffId, tree: claim.tree, state: 'restored', positions,
      connection: { ...right, version, bootId: original.bootId, vendorSessionId: target.vendorSessionId,
        generation: 2, session: { ...session, tree: claim.tree }, agent: { ...original.agent, pid: original.agent.pid + 1 } } }),
    carry: () => undefined,
  };
  const service = roundBoundaries(f.db, (_method, run) => f.write(run), ports);
  service.register({ handoffId: 'h', mode: 'upgrade', target, original, candidate: version });
  f.report({ kind: 'driver.terminal', target, header: header('end'), sourceRef: 'end', state: 'completed', finalText: 'done' });
  return { f, service };
}

it.each(vectors)('verifiedResume via the durable boundary — %s', async (_name, left, right, accepts) => {
  const { service } = boundary(left, right);
  const result = service.advance('h');
  if (accepts) expect(await result).toMatchObject({ phase: 'committed', restored: { runtime: right.runtime } });
  else await expect(result).rejects.toThrow('Restored session differs');
});
it('retains the original holder when its evidence disappears after the offer', async () => {
  const left = vectors[1]![1];
  const { service } = boundary(left, left, { runtime: left.runtime });
  expect(await service.advance('h')).toMatchObject({ phase: 'continued', reason: 'runtimeChanged' });
});

it.each(['matching', 'authorization changed', 'incomplete'])('uses the richer receipt after a lost ACK — %s', async kind => {
  expect(harnessHandshakeAck.reportVersions?.['driver.roundOpenedV2']).toBe(2);
  const left = vectors[1]![1];
  const { f, service } = boundary(left, left);
  const committed = await service.advance('h'), connection = committed.restored!;
  const round = { ...f.target.round, attemptId: 'served', roundId: 'next' };
  const opened = { kind: 'driver.roundOpenedV2', openRequestId: 'open-2', sourceRef: 'native/open', session: connection.session,
    target: { round, vendorSessionId: connection.vendorSessionId, vendorConnectionGeneration: connection.generation }, runtime: connection.runtime };
  const read = () => f.write(tx => boundaryRoundVersion(f.db, tx, round));
  f.write(tx => {
    put(tx, { domain: 'execution.sessionVersion', id: round.attemptId }, { handoffId: 'h' });
    put(tx, { domain: 'execution.report', id: JSON.stringify([round.attemptId, 'legacy']) }, { fact: opened });
  });
  expect(read()?.sourceRef).toBe('native/open');
  const evidence = { ...left.resumeEvidence!, sourceRef: 'native/authorized', ...(kind === 'incomplete' && { executionDigest: '' }),
    ...(kind === 'authorization changed' && { authorizationDigest: 'f'.repeat(64) }) };
  f.write(tx => put(tx, { domain: 'execution.report', id: JSON.stringify([round.attemptId, 'rich']) },
    { fact: { ...opened, resumeEvidence: evidence } }));
  if (kind === 'matching') expect(read()?.connection.resumeEvidence).toEqual(evidence);
  else expect(read()).toBeUndefined();
});
