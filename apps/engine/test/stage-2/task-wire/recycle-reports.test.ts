import { BroadcastChannel } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import type { AccountReport } from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { confirmTree } from '../../../src/execution/dispatch.js';
import * as broker from '../../../src/execution/broker.js';
import { workCommands } from '../../../src/execution/work-commands.js';
import { reportWithApprovals } from '../../../src/execution/approval-commands.js';
import { currentProviderSession, replaceProviderHost } from '../../../src/execution/provider-requests.js';
import { roundReportMessages, type RoundMessageContext } from '../../../src/execution/round-messages.js';
import { sessionResources } from '../../../src/execution/subagent-reports.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { account as defaultAccount, host, world, editor, owner, repo } from '../task-4/fixture.js';
import { header, link, running, scope } from '../task-11/fixture.js';

function activeRound() {
  const f = running(false, base => base.write(tx => {
    const registration = { execution: host, driverId: 'fixture', authMode: 'subscription' as const, configRef: 'fixture' };
    const identity = { registration, subjectId: 'subject/fixture', sourceRef: 'verified/fixture' };
    const reg = registerAccount(tx, { ...registration, identityEvidenceRef: identity.sourceRef }, identity);
    tx.apply(reg.changes);
    return { ...defaultAccount, accountRef: reg.result.accountRef, accountConfigVersion: String(reg.result.version) };
  }));
  const { tree } = f.frame;
  f.accept(f.frame, false);
  const challenge = { kind: 'tree.challenge', header: f.frame.header, tree, challenge: 'nonce' };
  const context = { state: { relinquished: false }, db: f.db, frame: f.frame, intent: f.intent, challenge, link,
    commit: worldCommit(f.writer, world, owner), handshaken: false } as RoundMessageContext;
  async function handshake(driverLaunchId: string) {
    const send = (params: object) => roundReportMessages.report!(context, { id: 'rpc', method: 'report', params });
    await send({ kind: 'driver.checkpoint', tree, header: challenge.header, challenge: challenge.challenge, driverLaunchId,
      capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: true, accountProbe: false, accountIdentityAnchor: false }, positions: [] });
  }
  const report = (fact: Parameters<typeof reportWithApprovals>[5]) =>
    f.write(tx => reportWithApprovals(f.db, tx, f.budget, link, tree, fact));
  const current = () => f.write(tx => currentProviderSession(tx, f.round.attemptId));
  return { ...f, handshake, report, current, replacement: { ...f.session, driverLaunchId: 'host-2' } };
}

it('acknowledges the outgoing host’s queued cooldown after the replacement handshake', async () => {
  const f = activeRound();
  await f.handshake(f.session.driverLaunchId);
  f.openV2();
  await f.handshake(f.replacement.driverLaunchId);
  const observation: AccountReport = { kind: 'driver.accountState', header: header('quota'), target: f.target, session: f.session,
    account: { accountRef: f.frame.permit.binding.accountRef, sourceRef: 'raw/429', observedAtMs: 1000, state: 'cooldown', retryAtMs: 2000 } };
  for (const session of [{ ...f.session, driverLaunchId: 'unconfirmed' }, { ...f.session, vendorInstanceId: 'another-cli' }])
    expect(() => f.report({ ...observation, session })).toThrow();
  const ack = f.report(observation);
  expect(ack.kind).toBe('driver.reportAck');
  expect(f.report(observation)).toEqual(ack);
  expect(f.row('occupancy.accountStatus', observation.account.accountRef)).toMatchObject(observation.account);
  expect(f.current()).toEqual(f.replacement);
});

it('keeps the replacement address when the outgoing roundOpenedV2 arrives after both handshakes', async () => {
  const f = activeRound();
  await f.handshake(f.session.driverLaunchId);
  await f.handshake(f.replacement.driverLaunchId);
  expect(f.current()).toBeUndefined();
  const ack = f.openV2();
  expect(f.openV2()).toEqual(ack);
  expect(f.current()).toEqual(f.replacement);
  expect(f.row('execution.report', JSON.stringify([f.round.attemptId, 'opened-v2']))?.fact).toMatchObject({ session: f.session });
  expect(f.report({ kind: 'driver.subagent', header: header('new-child'), session: f.replacement, target: f.target,
    sourceRef: 'raw/start', event: 'start', child: { taskId: 'after-move', taskGeneration: 1 } }).kind).toBe('driver.reportAck');
  expect(sessionResources(f.db, f.round.sessionId)).toMatchObject([{ requestId: 'after-move', state: 'live' }]);
});

it.each(['outgoing', 'replacement'])('binds a hot round from its first account report from the %s host', origin => {
  const f = running();
  f.finish(f.frame);
  f.post(scope, 'next', repo, editor);
  const { frame, round } = f.open(editor, scope, repo);
  expect(frame.tree).toEqual(f.session.tree);
  const identity = f.row('execution.send', f.round.attemptId)!.identity as TreeIdentityReport;
  f.write(tx => confirmTree(tx, round.attemptId, link, { ...identity, header: frame.header, activeRound: round }));
  expect(f.row('execution.vendorRound', round.attemptId)).toBeUndefined();
  const replacement = { ...f.session, driverLaunchId: 'host-2' };
  for (const session of [f.session, replacement])
    f.write(tx => replaceProviderHost(tx, round.attemptId, frame.tree, session.driverLaunchId));
  const report = (session: typeof f.session) => f.write(tx => reportWithApprovals(f.db, tx, f.budget, link, frame.tree, {
    kind: 'driver.accountState', session, target: { ...f.target, round }, header: header('first-account'),
    account: { state: 'available', accountRef: frame.permit.binding.accountRef, observedAtMs: 2000, sourceRef: 'raw/available' },
  }));
  expect(() => report({ ...replacement, vendorInstanceId: 'another-cli' })).toThrow();
  expect(report(origin === 'outgoing' ? f.session : replacement).kind).toBe('driver.reportAck');
  expect(f.write(tx => currentProviderSession(tx, round.attemptId))).toEqual(replacement);
  expect(f.row('execution.vendorRound', round.attemptId)).toEqual({ ...f.target, round });
});

it('sends occupancy.stopSubagent for the original child to the replacement after planned recycle', async () => {
  const f = activeRound();
  await f.handshake(f.session.driverLaunchId);
  const { binding } = f.frame.permit;
  const runtime = { execution: binding.execution, accountRef: binding.accountRef, accountConfigVersion: binding.accountConfigVersion,
    driverId: 'fixture', platform: process.platform, authMode: 'subscription' as const, configurationDigest: 'cfg',
    actualHostBuild: 'host-build', actualDriverVersion: 'driver-v1', actualExecutableVersion: 'vendor-v1' };
  f.report({ kind: 'driver.roundOpenedV2', header: header('opened'), openRequestId: f.frame.header.requestId,
    session: f.session, target: f.target, sourceRef: 'raw/open', runtime,
    workspaceIdentity: { workspace: repo, volumeId: 'volume', fileId: repo.relativePath } });
  const child = { taskId: 'native-child', taskGeneration: 1 };
  f.report({ kind: 'driver.subagent', header: header('child'), session: f.session, target: f.target, child,
    event: 'start', sourceRef: 'raw/child' });
  const { subagentId } = sessionResources(f.db, f.round.sessionId)[0]!;
  await f.handshake(f.replacement.driverLaunchId);
  expect(f.current()).toEqual(f.replacement);

  const options = { instance: link.local, endpoint: { instanceRoot: '/fixture', instanceId: link.local.instanceId },
    launch: link.engineLaunchId, previous: [], presets: '', buildId: 'b', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) } };
  const dispatch = vi.spyOn(broker, 'broker')
    .mockImplementationOnce(async (_options, payload) => {
      expect(payload).toEqual({ wakeHost: { world, childStopMeasurement: { session: f.replacement, runtime } } });
      return { feature: 'subagent.independentStop', state: 'supported', runtime, sourceRef: 'measured-stop' };
    })
    .mockRejectedValueOnce(new broker.BrokerNotConnected('No CLI in the engine fixture'));
  const committed = new BroadcastChannel(f.round.attemptId);
  try {
    const { handlers } = workCommands({ options, world, db: f.db, writer: f.writer, committed,
      commit: worldCommit(f.writer, world, owner), mutations: new Map(), liveControls: new Map(),
      artifactStore: broker.deliveryStore(options, world.worldId, vi.fn()), decisionsChanged() {}, schedule() {} });
    const method = 'occupancy.stopSubagent';
    const receipt = await handlers.get(method)!({ method, protocolMajor: 1, commandId: 'stop-child', target: editor,
      params: { parent: f.target, subagentId } }, owner);
    expect(dispatch.mock.calls.map(([, payload]) => payload)).toMatchObject([
      { wakeHost: { childStopMeasurement: { session: f.replacement, runtime } } },
      { control: { launchId: f.frame.tree.launchId, message: { method: 'execute', frame: {
        kind: 'harness.execute', session: f.replacement, target: f.target, intent: { kind: 'stopSubagent', child },
      } } } },
    ]);
    expect(receipt).toMatchObject({ status: 'applied', result: { parent: f.target, subagentId, impact: 'childOnly',
      state: 'unconfirmed' } });
  } finally { committed.close(); dispatch.mockRestore(); }
});
