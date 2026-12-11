import { isDeepStrictEqual } from 'node:util';
import { afterAll, expect, it } from 'vitest';
import { rejectRound } from '@rawdesk/command-runtime/admit-round';
import { checkInboundHeader } from '@rawdesk/command-runtime/round-ports';
import type { OpenRoundRejected } from '@rawdesk/contracts/driver';
import type { PendingOriginal, PendingRecovery } from '../../src/execution/pending-recovery.js';
import { authenticated, launchRef, type Launch, type PeerExecutionPort, type PeerLink } from '../../src/execution/peer-placement.js';
import { attemptRef } from '../../src/execution/wake.js';
import { editor, world } from '../support/world.js';
import { drainPlacementPool, setup } from '../handoff/peer-placement-fixture.js';

afterAll(() => { drainPlacementPool(); });

type Opening = PendingOriginal<'openRound', Launch>;

// This adapter settles a confirmed refusal. A received launch remains available to the original permit consumer.
function refusedOpen(link: PeerLink, peer: Pick<PeerExecutionPort, 'lookup'>): PendingRecovery<Opening, OpenRoundRejected | Launch, never> {
  return {
    register(tx, original) {
      const { originalId, identity, generation, version } = original;
      const round = identity.permit.binding.round;
      const attempt = tx.readRow(attemptRef(round.attemptId));
      if (isDeepStrictEqual(tx.world, original.world) && identity.header.requestId === originalId &&
          round.occupancyGeneration === generation && attempt?.version === version &&
          attempt.value.state === 'needsReconciliation' &&
          isDeepStrictEqual(tx.readRow(launchRef(round.attemptId))?.value, identity) &&
          authenticated(tx, identity.permit.binding.execution, link)) return original;
    },
    async lookup(original) {
      const outcome = await peer.lookup(link, original.identity);
      if (!isDeepStrictEqual(outcome.launch, original.identity) || outcome.state === 'unknown')
        return { original, observation: { state: 'unknown' } };
      if (outcome.state === 'rejected')
        return { original, observation: { state: 'notSent', evidence: outcome.rejection } };
      return { original, observation: { state: 'received', evidence: outcome.launch } };
    },
    settle(tx, { original, observation }) {
      if (!this.register(tx, original)) return 'stale';
      if (observation.state !== 'notSent') return 'unchanged';
      const report = observation.evidence;
      if (!('kind' in report) || report.header.requestId !== original.originalId ||
          report.attemptId !== original.identity.permit.binding.round.attemptId || report.permitId !== original.identity.permit.permitId ||
          report.dispatch !== 'notSent' || checkInboundHeader({ local: original.world, peer: link.execution,
        engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration }, report.header))
        return 'stale';
      tx.apply(rejectRound(tx, original.identity, report));
      return 'applied';
    },
  };
}

it('rechecks a lost open by its original launch and releases its reservation only once', async () => {
  const f = setup();
  expect(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 })).toMatchObject({ status: 'applied' });
  expect(f.post(editor, 'letter').status).toBe('received');
  f.behavior.drop = true;
  await f.wake(editor);
  const { launch } = f.frames[0]!;
  const { round } = launch.permit.binding;
  const adapter = refusedOpen(f.link, f.deps.peer);
  const original = f.commit('test.register', tx => adapter.register(tx, { domain: 'openRound', world, originalId: launch.header.requestId,
    identity: launch, generation: round.occupancyGeneration, version: tx.readRow(attemptRef(round.attemptId))!.version,
    evidenceRefs: [launch.permit.permitId] }))!;
  f.behavior.known = false;
  const missing = await adapter.lookup(original);
  expect(missing.observation.state).toBe('unknown');
  expect(f.commit('test.settle', tx => adapter.settle(tx, missing))).toBe('unchanged');
  expect(f.row('budget.reservation', launch.permit.intentId).state).toBe('reserved');

  f.behavior.reject = true;
  const refusal = await adapter.lookup(original);
  expect(refusal.observation.state).toBe('notSent');
  const settle = () => f.commit('test.settle', tx => adapter.settle(tx, refusal));
  expect(settle()).toBe('applied');
  expect(settle()).toBe('stale');
  expect(f.row('budget.reservation', launch.permit.intentId).state).toBe('released');
  expect(f.lookups).toEqual([launch, launch]);
  expect(f.frames).toHaveLength(1);
});
