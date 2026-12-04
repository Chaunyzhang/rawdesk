import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { LiveResource, StreamPosition } from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { claimHandoffInput } from '@rawdesk/occupancy/handoff';
import { dispatchStatus, setDispatch } from '@rawdesk/occupancy/close-worker';
import { releasedSessionBoundary, sessionBoundaryStatus, type BoundaryIntent, type SessionConnection, type SessionVersion } from '@rawdesk/occupancy/session-handoff';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { boundaryRoundVersion, prepareBoundaryWake, roundBoundaries, type BoundaryPorts, type ResumeSession } from '../../../src/execution/round-boundary.js';
import { observeBackgroundTool } from '../../../src/execution/subagent-reports.js';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import { recoverWakeWork, recordTerminalLoops, triggerHandlers } from '../../../src/execution/triggers.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { company, editor, host, owner, repo } from '../task-4/fixture.js';
import { header, link, running, scope } from '../task-11/fixture.js';

const positions: StreamPosition[] = [
  { stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: 8, gaps: [{ first: 10, last: 11 }] },
  { stream: 'mcpRequest', consumer: 'engine', contiguousThrough: 3, gaps: [] },
];
const version = (n: number): SessionVersion => ({ build: { buildId: 'build-' + n, artifactDigest: String(n).repeat(64) },
  driverVersion: 'sdk-' + n, executable: { path: '/versions/vendor-' + n, version: 'vendor-' + n, digest: String(n).repeat(64) } });

function fixture(mode: BoundaryIntent['mode'] = 'upgrade') {
  const f = running();
  const { target, frame, session } = f;
  const id = 'handoff-28';
  const identity = f.row('execution.send', target.round.attemptId)!.identity as TreeIdentityReport;
  function connection(v: SessionVersion, original: boolean, request?: ResumeSession): SessionConnection {
    const n = original ? 1 : 2;
    return { session: original ? session : { tree: request!.claim.tree, driverLaunchId: 'new-host', vendorInstanceId: 'new-cli' },
      vendorSessionId: request?.claim.destination === 'carry' ? 'fresh-session' : target.vendorSessionId, generation: n, version: v,
      bootId: identity.bootId, agent: original ? identity.agent! : { ...identity.agent!, pid: 42, startedAtUnixMicros: 12 },
      runtime: { execution: host, accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
        actualHostBuild: v.build.buildId, actualDriverVersion: v.driverVersion, actualExecutableVersion: v.executable.version,
        platform: 'darwin', authMode: 'subscription', configurationDigest: 'cfg', driverId: 'fixture' } };
  }
  const original = connection(version(1), true);
  f.report({ kind: 'driver.roundOpenedV2', target, session, header: header('actual-build-1'), runtime: original.runtime,
    openRequestId: frame.header.requestId, sourceRef: 'first/opened', workspaceIdentity: { workspace: repo, volumeId: 'volume', fileId: repo.relativePath } });
  const intent = { handoffId: id, mode, target, original, candidate: mode === 'upgrade' ? version(2) : original.version };
  const physical = { writer: 'old' as string | undefined, probes: [] as SessionVersion[], restored: [] as ResumeSession[],
    blockers: [] as LiveResource[], resume: true };
  const ports: BoundaryPorts = {
    async probe(v) {
      expect(f.row('occupancy.sessionHandoff', id)).toBeDefined();
      physical.probes.push(v);
      return { compatible: true, sourceRef: 'protocol/probe' };
    },
    async observe() {
      return { runtime: original.runtime, loadedProgram: original.version.executable,
        status: { session, target, positions, blockers: physical.blockers, state: 'active' },
        resume: { state: physical.resume ? 'supported' : 'unknown', sourceRef: 'resume-evidence' } };
    },
    async release(r) {
      expect(r).toMatchObject({ original, target, positions });
      expect([undefined, 'old']).toContain(physical.writer);
      physical.writer = undefined;
      return { ...r, session, state: 'released', sourceRef: 'checkpoint/released', exited: true };
    },
    async restore(r) {
      expect([undefined, r.claim.tree.launchId]).toContain(physical.writer);
      physical.writer = r.claim.tree.launchId;
      physical.restored.push(r);
      const c = connection(r.claim.version, false, r);
      return { handoffId: r.handoffId, tree: r.claim.tree, state: 'restored', connection: c, positions: [...positions].reverse() };
    },
    carry: () => ({ target: { configurationDigest: 'cfg', contextTokens: 16000, outputReserveTokens: 100,
      estimateMarginTokens: 0, toolDescriptions: '' }, canReadArtifact: () => false }),
  };
  // A fresh service per call: all decisions after restart must come from SQLite.
  const service = () => roundBoundaries(f.db, (_method, run) => f.write(run), ports);
  const finish = () => f.report({ kind: 'driver.terminal', target, header: header('end'), sourceRef: 'end', state: 'completed', finalText: '原轮交付' });
  const mail = () => f.post(scope, 'new-letter', repo, editor);
  function wake(tree = frame.tree, sessionId = target.round.sessionId) {
    const round = { ...target.round, roundId: 'next-round', attemptId: 'next-attempt', sessionId };
    return f.write(tx => prepareBoundaryWake(f.db, tx, f.budget, { round, tree, workspace: repo, credentialRefs: [],
      estimate: { intentId: 'next-permit', currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', observedAtMs: 2, sourceRef: 'next/estimate' } } }));
  }
  return { ...f, id, original, intent, ports, physical, service, finish, mail, wake };
}

it('keeps callbacks and incoming mail on the original role, then resumes across each durable cut and admits only new input', async () => {
  const f = fixture();
  const { id, target, original, physical } = f;
  f.service().register(f.intent);
  expect(f.service().pending()).toEqual([id]);
  const resource = { kind: 'tool' as const, state: 'live' as const, target, sourceRef: 'raw/tool', requestId: 'long-tool' };
  f.write(tx => observeBackgroundTool(tx, resource));
  const held = await f.service().advance(id);
  expect(held).toMatchObject({ phase: 'oldHeld', reason: 'roundInProgress', blockers: [resource] });
  expect(f.write(tx => sessionBoundaryStatus(tx, editor))).toMatchObject({ state: 'blocked', session: original.session, blockers: [resource], positions });
  f.mail();
  expect(f.wake()).toBeUndefined();
  expect(f.row('conversations.message', 'new-letter')).toBeDefined();
  f.finish();
  expect(await f.service().advance(id)).toMatchObject({ phase: 'oldHeld', reason: 'liveResources', blockers: [resource] });
  expect(physical.writer).toBe('old');
  f.write(tx => observeBackgroundTool(tx, resource, 'raw/tool-finished'));
  physical.blockers = ['approval', 'subagent', 'queuedInput', 'unknownWrite'].map(kind =>
    ({ ...resource, kind: kind as LiveResource['kind'], requestId: kind, sourceRef: 'raw/' + kind }));
  expect((await f.service().step(id)).blockers).toEqual(physical.blockers);
  physical.blockers = [];
  const saved = await f.service().step(id);
  expect(saved).toMatchObject({ phase: 'releasing', original, cut: { terminalSourceId: 'end', pendingMessageIds: ['new-letter'], positions } });
  expect(f.wake()).toBeUndefined();
  expect(await f.service().step(id)).toMatchObject({ phase: 'released', releaseRef: 'checkpoint/released' });
  expect(physical.writer).toBeUndefined();
  const reserved = await f.service().step(id);
  expect(reserved.phase).toBe('restoring');
  expect(f.wake(reserved.claim!.tree)).toBeUndefined();
  // Lose the first resume response after the actual candidate acquired the handle.
  const restore = f.ports.restore;
  f.ports.restore = async r => { await restore(r); throw Error('lost reply'); };
  await expect(f.service().step(id)).rejects.toThrow('lost reply');
  f.ports.restore = restore;
  const committed = await f.service().advance(id);
  expect(committed).toMatchObject({ phase: 'committed', original, restored: { vendorSessionId: target.vendorSessionId,
    generation: 2, version: version(2), runtime: { accountRef: original.runtime.accountRef, configurationDigest: 'cfg' } } });
  expect(await f.service().advance(id)).toEqual(committed);
  expect(new Set(physical.restored.map(r => r.claim.tree.launchId))).toEqual(new Set([reserved.claim!.tree.launchId]));
  expect(f.service().pending()).toEqual([]);
  expect(f.wake()).toBeUndefined();
  const next = f.wake(reserved.claim!.tree)!;
  expect(next.messageIds).toEqual(['new-letter']);
  const marker = header(next.intentId);
  const opened = f.write(tx => takeOpen(tx, next.round.attemptId, link, { header: marker, tree: next.tree, kind: 'tree.challenge', challenge: 'nonce' }, 'build-2'))!;
  expect(opened).toMatchObject({ tree: reserved.claim!.tree, inputs: [{ messageId: 'new-letter' }],
    permit: { binding: { round: { sessionId: target.round.sessionId, occupancyGeneration: target.round.occupancyGeneration }, driverVersion: 'sdk-2' } } });
  expect(f.row('budget.reservation', next.intentId)).toBeDefined();
  expect(f.row('budget.reservation', f.frame.header.requestId)?.state).toBe('settled');
  expect(f.write(tx => boundaryRoundVersion(f.db, tx, next.round))).toBeUndefined();
  const connection = committed.restored!;
  const nextTarget = { round: next.round, vendorSessionId: connection.vendorSessionId, vendorConnectionGeneration: connection.generation };
  f.write(tx => {
    consumeOpenPermit(tx, f.budget, opened.permit);
    const first = tx.readRow({ domain: 'execution.send', id: f.round.attemptId })!.value.identity as TreeIdentityReport;
    confirmTree(tx, next.round.attemptId, link, { ...first, tree: next.tree, agent: connection.agent, header: marker });
    ingestInterventionReport(f.db, tx, f.budget, link, next.tree, { kind: 'driver.roundOpenedV2', openRequestId: next.intentId,
      target: nextTarget, session: connection.session, header: header('actual-build-2'), runtime: connection.runtime, sourceRef: 'next/opened',
      workspaceIdentity: { workspace: repo, volumeId: 'volume', fileId: repo.relativePath } });
    ingestInterventionReport(f.db, tx, f.budget, link, next.tree, { kind: 'driver.consumed', target: nextTarget, vendorRequestId: 'next-input',
      messageIds: ['new-letter'], evidenceRef: 'echo/next', header: header('consumed/next') });
    ingestInterventionReport(f.db, tx, f.budget, link, next.tree, { kind: 'driver.terminal', target: nextTarget,
      sourceRef: 'next/end', header: header('end/next'), state: 'completed' });
  });
  expect(f.write(tx => boundaryRoundVersion(f.db, tx, next.round))).toMatchObject({
    previous: { version: version(1) }, connection: { version: version(2) }, sourceRef: 'next/opened', round: next.round });
  expect(f.row('budget.reservation', next.intentId)?.state).toBe('settled');
});

it('reopens the company database at every cut and admits a loop occurrence using its original release receipt', async () => {
  const f = fixture();
  const clock = 2000;
  const method = 'wakeups.setLoop';
  expect(execute(f.writer, { target: editor, method, commandId: 'loop', protocolMajor: 1,
    params: { loopId: 'again', active: true, scope } }, owner, triggerHandlers(() => clock)[method]).status).toBe('applied');
  f.finish();
  f.write(tx => recordTerminalLoops(f.db, tx, editor));
  const [occurrence] = recoverWakeWork(f.db, clock).occurrences;
  expect(occurrence?.terminalAttemptId).toBe(f.round.attemptId);
  f.service().register(f.intent);
  const directory = await mkdtemp(join(tmpdir(), 'rd28-company-'));
  try {
    const path = join(directory, 'company.sqlite');
    await backup(f.db, path);
    for (const phase of ['oldHeld', 'releasing', 'released', 'restoring', 'committed', 'committed']) {
      const db = openCompanyDatabase({ path, company });
      try {
        const commit = companyCommit(companyTransactions(db, company), company, owner);
        const service = roundBoundaries(db, commit, f.ports);
        const r = await service.step(f.id);
        expect(r.phase).toBe(phase);
        const released = commit('check.release', tx => releasedSessionBoundary(tx, f.round));
        expect(released).toBe(['oldHeld', 'releasing'].includes(phase) ? undefined : 'checkpoint/released');
        if (phase === 'committed') {
          const round = { ...f.round, attemptId: 'next-loop-attempt', roundId: 'next-loop' };
          const intent = commit('test.loop', tx => prepareBoundaryWake(db, tx, f.budget, {
            round, tree: r.claim!.tree, workspace: repo, credentialRefs: [], occurrence: { id: occurrence!.occurrenceId,
              nowMs: clock, commandVersions: { 'driver.openRoundV2': 1 }, boundary: prior => !!releasedSessionBoundary(tx, prior) },
            estimate: { intentId: 'loop-budget', currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
              basis: { kind: 'estimated', observedAtMs: clock, sourceRef: 'loop/estimate' } },
          }));
          expect(intent).toMatchObject({ intentId: 'loop-budget', occurrence: { occurrenceId: occurrence!.occurrenceId }, messageIds: [] });
        }
      } finally { db.close(); }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('releases an idle session with no mail and wakes the original account and native session on the next letter', async () => {
  const f = fixture('idle');
  f.finish();
  f.service().register(f.intent);
  f.physical.resume = false;
  expect(await f.service().advance(f.id)).toMatchObject({ phase: 'continued', reason: 'resumeUnverified' });
  expect(f.physical.writer).toBe('old');
  expect(f.write(tx => dispatchStatus(tx, editor).paused)).toBe(false);
  f.physical.resume = true;
  const retry = f.id + '/next-boundary';
  f.service().register({ ...f.intent, handoffId: retry });
  expect(await f.service().advance(retry)).toMatchObject({ phase: 'released' });
  expect(f.physical.restored).toEqual([]);
  f.mail();
  const result = await f.service().advance(retry);
  expect(result).toMatchObject({ phase: 'committed', restored: { vendorSessionId: f.target.vendorSessionId, version: version(1) } });
  expect(f.wake(result.claim!.tree)?.messageIds).toEqual(['new-letter']);
});

it('returns an incompatible candidate before release and preserves the operator’s dispatch choice', async () => {
  const f = fixture();
  f.finish();
  f.service().register(f.intent);
  f.write(tx => tx.apply(setDispatch(tx, editor, true, dispatchStatus(tx, editor).version).changes));
  f.ports.probe = async () => ({ compatible: false, sourceRef: 'probe/cannot-resume' });
  expect(await f.service().advance(f.id)).toMatchObject({ phase: 'continued', reason: 'incompatibleCandidate' });
  expect(f.physical.writer).toBe('old');
  f.mail();
  expect(f.wake()).toBeUndefined();
});

it('retains the sole recovery claim on timeout or a mismatched account, build, native ID, or stream gap', async () => {
  const f = fixture();
  f.finish();
  f.service().register(f.intent);
  const restore = f.ports.restore;
  f.ports.restore = async r => ({ state: 'unconfirmed', tree: r.claim.tree, handoffId: f.id, reason: 'timeout' });
  const pending = await f.service().advance(f.id);
  expect(pending).toMatchObject({ phase: 'restoring', reason: 'timeout' });
  for (const mismatch of ['account', 'host', 'session', 'positions']) {
    f.ports.restore = async r => {
      const result = await restore(r);
      if (result.state !== 'restored') throw Error('fixture');
      if (mismatch === 'account') result.connection.runtime.accountRef = 'different-account';
      if (mismatch === 'host') result.connection.runtime.actualHostBuild = 'engine-only-upgrade';
      if (mismatch === 'session') result.connection.vendorSessionId = 'other-native-id';
      if (mismatch === 'positions') result.positions = [{ ...positions[0]!, gaps: [] }, positions[1]!];
      return result;
    };
    await expect(f.service().advance(f.id, { chooseCarry: true })).rejects.toThrow('Restored session differs');
    expect(f.row('occupancy.sessionHandoff', f.id)).toMatchObject({ phase: 'restoring', claim: pending.claim });
  }
  expect(f.physical.probes).toEqual([version(2)]);
});

it.each(['idle', 'upgrade', 'rollback'] as const)('handles a missing native session in the %s path', async mode => {
  const f = fixture(mode === 'idle' ? 'idle' : 'upgrade');
  f.finish();
  f.mail();
  f.service().register(f.intent);
  const restore = f.ports.restore;
  f.ports.restore = async r => r.claim.destination === 'candidate' ? {
    tree: r.claim.tree, handoffId: r.handoffId, state: 'vacant', reason: 'missingSession', sourceRef: 'retired-candidate',
  } : restore(r);
  if (mode === 'upgrade') f.ports.probe = async v => ({ compatible: v.build.buildId === 'build-2', sourceRef: 'probe/' + v.build.buildId });
  let result = await f.service().advance(f.id);
  if (mode === 'upgrade') {
    expect(result).toMatchObject({ phase: 'pendingRecovery', reason: 'previousIncompatible' });
    expect(f.write(tx => sessionBoundaryStatus(tx, editor))).toMatchObject({ state: 'pendingRecovery', session: f.original.session });
    expect(f.physical.restored).toEqual([]);
    expect(f.wake()).toBeUndefined();
    result = await f.service().advance(f.id, { chooseCarry: true });
  }
  expect(result.phase).toBe('committed');
  if (mode === 'rollback') {
    expect(result).toMatchObject({ claim: { destination: 'previous' }, restored: { version: version(1), vendorSessionId: f.target.vendorSessionId } });
  } else {
    expect(result).toMatchObject({ claim: { destination: 'carry' }, restored: { vendorSessionId: 'fresh-session' } });
    const next = f.wake(result.claim!.tree, result.claim!.sessionId)!;
    const material = f.write(tx => claimHandoffInput(tx, next.round))?.input;
    expect(material).toMatchObject({ mode: 'carry', input: { mailbox: editor, body: expect.stringContaining('原轮交付') } });
    expect(next.messageIds).toEqual(['new-letter']);
    expect(f.row('owner-inbox.item', f.id)).toBeUndefined();
  }
});
