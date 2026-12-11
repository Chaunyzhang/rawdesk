import { expect, it } from 'vitest';
import type * as D from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { placementRef } from '@rawdesk/occupancy/attempt';
import { childRequestLiveness, executeApprovalOwnerChange, retainedRequestLiveness } from '@rawdesk/command-runtime/managed-action';
import { reportWithApprovals } from '../../src/execution/approval-commands.js';
import { beginRoundReconnect, confirmRoundReconnect, requireReconnectedReport } from '../../src/execution/dispatch.js';
import { closeProviderRequests, liveChildRequest, nativePermission, takePermissionReply } from '../../src/execution/provider-requests.js';
import { closeChildPermission } from '../../src/execution/subagent-reports.js';
import { child, setup } from './child-approval-fixture.js';
import { put } from '../../src/execution/wake.js';
import { editor, owner, repo } from '../support/world.js';
import { decide, header, link, running, scope, signedDecision } from '../support/role-commands.js';

it('keeps a waiting child request live after its round ends, and names why it closes', () => {
  const f = setup();
  f.reply();
  expect(f.liveness()).toHaveProperty('attempt');
  f.endParent();
  expect(f.liveness()).toMatchObject({ attempt: { binding: { round: f.round } } });
  expect(f.write(tx => liveChildRequest(tx, f.actionId))).toBe(true);
  // The round's terminal closes ordinary requests, but not a live child card (review #1, terminal path).
  const approval = 'approval/' + f.actionId;
  expect(f.row('approvals.approval', approval)).toMatchObject({ state: 'pending' });
  expect(f.write(tx => closeProviderRequests(f.db, tx, f.round.attemptId, 1000))).toEqual([]);

  // The seat moved to another session: roleChanged.
  const current = f.row('occupancy.current', editor.roleId)!;
  f.write(tx => put(tx, { domain: 'occupancy.current', id: editor.roleId }, { ...current, sessionId: 'another-session' }));
  expect(f.liveness()).toEqual({ denied: 'roleChanged' });
  f.write(tx => put(tx, { domain: 'occupancy.current', id: editor.roleId }, current));
  expect(f.liveness()).toHaveProperty('attempt');

  f.ingest('stopped', { event: 'terminal', terminal: 'stopped' });
  expect(f.liveness()).toEqual({ denied: 'childStopped' });
  expect(f.write(tx => liveChildRequest(tx, f.actionId))).toBe(false);
});

it('lets an acknowledged child call that consumed its approval still run', () => {
  const f = setup();
  f.reply();
  decide(f, 'approve');
  expect(f.reply()?.frame.intent).toMatchObject({ kind: 'permissionReply', decision: 'allow', child });
  const ack: D.VendorReply = { kind: 'driver.vendorReply', header: header('ack'), target: f.target,
    vendorRequestId: f.permission.vendorRequestId, outcome: 'acknowledged', sourceRef: 'raw/ack' };
  f.report(ack);
  f.write(tx => closeChildPermission(tx, ack));
  f.endParent();
  // The hook was answered; the call itself runs now and must not be refused as closed.
  expect(f.liveness()).toHaveProperty('attempt');
  // Without the consumed action, the closed request is no longer live.
  expect(f.liveness(false)).toEqual({ denied: 'parentEnded' });
  f.ingest('stopped', { event: 'terminal', terminal: 'stopped' });
  expect(f.liveness()).toEqual({ denied: 'childStopped' });
});

// The engine sends a boss rejection through the local-rejection recheck (approval-commands.ts).
function reject(f: ReturnType<typeof setup>) {
  const { signed, control, lookup } = signedDecision(f, 'reject');
  return executeApprovalOwnerChange(f.writer, signed, owner, control, { localRejection: lookup }, () => 1000);
}

it('lets the boss reject a live child card after its round ended, and closes it once the child stopped', () => {
  const live = setup();
  live.reply();
  live.endParent();
  expect(reject(live)).toMatchObject({ result: { outcome: 'rejected' } });

  const stopped = setup();
  stopped.reply();
  stopped.endParent();
  stopped.ingest('stopped', { event: 'terminal', terminal: 'stopped' });
  expect(reject(stopped)).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'requestClosed' } });
});

it('accepts a reconnected meter reading for the ended round while the next round runs', () => {
  const f = running();
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A' });
  f.post(scope, 'start-B', repo, editor);
  const next = f.open(editor, scope, repo);
  f.accept(next.frame);
  const targetB = { ...f.target, round: next.round };
  const id = next.round.attemptId;
  const original = f.row('execution.send', id)!.identity as TreeIdentityReport;
  const { request } = f.write(tx => beginRoundReconnect(tx, id, 'restarted-engine'));
  const resumed = { ...link, engineLaunchId: request.header.engineLaunchId, connectionGeneration: request.header.connectionGeneration };
  const session = { ...f.session, driverLaunchId: 'host-2' };
  f.write(tx => confirmRoundReconnect(tx, id, resumed,
    { ...original, header: request.header, challenge: request.challenge, activeRound: targetB.round },
    { kind: 'driver.checkpoint', header: request.header, challenge: request.challenge, tree: next.frame.tree,
      capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
      driverLaunchId: session.driverLaunchId, positions: [], liveRound: { target: targetB, consumptionId: next.frame.permit.consumptionId, pendingRequests: [] } }));
  const meter: D.UsageReport = { kind: 'driver.meterReading', header: { ...header('self-turn'), engineLaunchId: resumed.engineLaunchId,
    connectionGeneration: resumed.connectionGeneration }, session, target: f.target,
    usage: { meterSequence: 9, parentInclusion: 'independent', rawSourceId: 'raw/self', reading: {
      consumptionId: f.frame.permit.consumptionId, sourceId: 'self-turn', model: 'base', tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
      basis: { kind: 'reported', sourceRef: 'raw/self', observedAtMs: 1000 } } } };
  expect(() => f.write(tx => requireReconnectedReport(tx, id, resumed, f.session.tree, meter))).not.toThrow();
  // Review 2a #3: the host now serving the seat (host-2) was witnessed on B, not on A. The reading still lands on A.
  const charge = JSON.stringify([f.frame.permit.consumptionId, 'self-turn']);
  expect(f.row('budget.reservation', f.frame.permit.intentId)?.state).toBe('settled');
  f.write(tx => reportWithApprovals(f.db, tx, f.budget, resumed, f.session.tree, meter));
  expect(f.row('budget.usage', charge)).toMatchObject({ parentInclusion: 'independent', reading: { sourceId: 'self-turn' } });
  expect(f.row('budget.usageSource', charge)).toBeDefined();
  // Another vendor process on the same tree is not that host.
  const stranger = { ...meter, header: { ...meter.header, requestId: 'stranger' }, session: { ...session, vendorInstanceId: 'vendor-2' },
    usage: { ...meter.usage, reading: { ...meter.usage.reading, sourceId: 'stranger-turn' } } };
  expect(() => f.write(tx => reportWithApprovals(f.db, tx, f.budget, resumed, f.session.tree, stranger))).toThrow('Wrong provider session');
  // A reading for a round that has not ended still has to be the confirmed round.
  const other = { ...meter, target: { ...f.target, round: { ...f.target.round, attemptId: 'never-ended' } } };
  expect(() => f.write(tx => requireReconnectedReport(tx, id, resumed, f.session.tree, other))).toThrow('outside the confirmed reconnect');
});

it('accepts the ended round\'s meter reading from a host handshaken for the next round before that round reports its opening', () => {
  const f = running();
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A' });
  f.post(scope, 'start-B', repo, editor);
  const next = f.open(editor, scope, repo);
  // B's tree is confirmed, but B has not reported roundOpenedV2 yet.
  f.accept(next.frame, false);
  const targetB = { ...f.target, round: next.round };
  const id = next.round.attemptId;
  const original = f.row('execution.send', id)!.identity as TreeIdentityReport;
  const { request } = f.write(tx => beginRoundReconnect(tx, id, 'restarted-engine'));
  const resumed = { ...link, engineLaunchId: request.header.engineLaunchId, connectionGeneration: request.header.connectionGeneration };
  const session = { ...f.session, driverLaunchId: 'host-2' };
  f.write(tx => confirmRoundReconnect(tx, id, resumed,
    { ...original, header: request.header, challenge: request.challenge, activeRound: targetB.round },
    { kind: 'driver.checkpoint', header: request.header, challenge: request.challenge, tree: next.frame.tree,
      capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
      driverLaunchId: session.driverLaunchId, positions: [], liveRound: { target: targetB, consumptionId: next.frame.permit.consumptionId, pendingRequests: [] } }));
  expect(f.row('execution.hostSession', id)).toBeUndefined();
  const meter: D.UsageReport = { kind: 'driver.meterReading', header: { ...header('flush'), engineLaunchId: resumed.engineLaunchId,
    connectionGeneration: resumed.connectionGeneration }, session, target: f.target,
    usage: { meterSequence: 9, parentInclusion: 'independent', rawSourceId: 'raw/flush', reading: {
      consumptionId: f.frame.permit.consumptionId, sourceId: 'flush-turn', model: 'base', tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
      basis: { kind: 'reported', sourceRef: 'raw/flush', observedAtMs: 1000 } } } };
  expect(() => f.write(tx => reportWithApprovals(f.db, tx, f.budget, resumed, f.session.tree, meter))).not.toThrow();
  expect(f.row('budget.usage', JSON.stringify([f.frame.permit.consumptionId, 'flush-turn']))).toMatchObject({ reading: { sourceId: 'flush-turn' } });
  // A host never confirmed on B is still refused.
  const stranger = { ...meter, header: { ...meter.header, requestId: 'stranger' }, session: { ...session, driverLaunchId: 'host-3' },
    usage: { ...meter.usage, reading: { ...meter.usage.reading, sourceId: 'stranger-turn' } } };
  expect(() => f.write(tx => reportWithApprovals(f.db, tx, f.budget, resumed, f.session.tree, stranger))).toThrow('Wrong provider session');
});

it('keeps non-blocked self-wake requests live post-terminal via retainedRequestLiveness, closing on roleChanged or pendingHandoff', () => {
  const f = running();
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A' });
  // Report arrives post-terminal (self-wake turn), so providerRequest is marked selfWake: true.
  f.report(f.permission);
  f.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
    rules: [{ ruleId: 'publish', operation: f.action.binding.operation }] }));

  // Open self-wake approval request stays retained after parent terminal when seat/session/tree match.
  expect(f.write(tx => retainedRequestLiveness(tx, f.target, f.permission.vendorRequestId))).toMatchObject({
    attempt: { binding: { round: f.round } },
  });

  // pendingHandoff blocks retained request with roleChanged.
  const current = f.row('occupancy.current', editor.roleId)!;
  const placement = f.row('occupancy.placement', editor.roleId) ?? {};
  f.write(tx => put(tx, placementRef(editor), { ...placement, state: 'pendingHandoff' }));
  expect(f.write(tx => retainedRequestLiveness(tx, f.target, f.permission.vendorRequestId))).toEqual({ denied: 'roleChanged' });

  // Restoring placement and changing treeId on occupancy.current / mailIntent denies with roleChanged.
  f.write(tx => put(tx, placementRef(editor), placement));
  f.write(tx => put(tx, { domain: 'occupancy.current', id: editor.roleId }, { ...current, sessionId: 'other-session' }));
  expect(f.write(tx => retainedRequestLiveness(tx, f.target, f.permission.vendorRequestId))).toEqual({ denied: 'roleChanged' });
});

it('keeps live self-wake approval cards open in closeProviderRequests, and closes them when seat hands off, changes session, or loses host', () => {
  const caps: D.DriverCapabilities = { permissionReply: false, ownerAskReply: true, formReply: false, interrupt: true,
    intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };
  const openSelfWake = (withRule: boolean) => {
    const f = running();
    f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { capabilities: caps, link, tree: f.frame.tree }));
    f.report({ kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A' });
    const perm: D.ApprovalPending = { ...f.permission, ownerAsk: true, toolName: 'Write', input: { file_path: '/repo/a.txt' } };
    f.report(perm);
    const take = f.write(tx => {
      if (withRule) {
        put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
          rules: [{ ruleId: 'publish', operation: perm.toolName! }] });
      }
      const live = nativePermission(tx, f.action.binding.actionId)!;
      expect(live).toBeDefined();
      return takePermissionReply(tx, link, f.session, live.request, live.action, live.child, 'wait', 1000);
    });
    expect(take).toBeUndefined();
    const key = JSON.stringify([f.round.attemptId, perm.vendorRequestId]);
    const itemId = JSON.stringify(['execution.permissionPending', key]);
    const approvalId = 'approval/' + f.action.binding.actionId;
    return { f, itemId, approvalId };
  };

  // 1) Owner-ask self-wake inbox card stays open while live, closes when seat enters pendingHandoff.
  const ask = openSelfWake(false);
  expect(ask.f.write(tx => closeProviderRequests(ask.f.db, tx, ask.f.round.attemptId, 1000))).toEqual([]);
  expect(ask.f.row('owner-inbox.item', ask.itemId)).toMatchObject({ status: 'open' });
  const placement = ask.f.row('occupancy.placement', editor.roleId) ?? {};
  ask.f.write(tx => put(tx, placementRef(editor), { ...placement, state: 'pendingHandoff' }));
  ask.f.write(tx => tx.apply({ rows: closeProviderRequests(ask.f.db, tx, ask.f.round.attemptId, 2000) }));
  expect(ask.f.row('owner-inbox.item', ask.itemId)).toMatchObject({ status: 'resolved' });

  // 2) Self-wake managed approval stays open while live, closes when seat changes sessionId.
  const moved = openSelfWake(true);
  expect(moved.f.write(tx => liveChildRequest(tx, moved.f.action.binding.actionId))).toBe(true);
  expect(moved.f.write(tx => closeProviderRequests(moved.f.db, tx, moved.f.round.attemptId, 1000))).toEqual([]);
  expect(moved.f.row('approvals.approval', moved.approvalId)).toMatchObject({ state: 'pending' });
  const current = moved.f.row('occupancy.current', editor.roleId)!;
  moved.f.write(tx => put(tx, { domain: 'occupancy.current', id: editor.roleId }, { ...current, sessionId: 'other-session' }));
  expect(moved.f.write(tx => liveChildRequest(tx, moved.f.action.binding.actionId))).toBe(false);
  moved.f.write(tx => tx.apply({ rows: closeProviderRequests(moved.f.db, tx, moved.f.round.attemptId, 2000) }));
  expect(moved.f.row('approvals.approval', moved.approvalId)).toMatchObject({ state: 'requestClosed' });

  // 3) Self-wake managed approval closes when host connection is lost.
  const lost = openSelfWake(true);
  expect(lost.f.write(tx => liveChildRequest(tx, lost.f.action.binding.actionId))).toBe(true);
  lost.f.write(tx => put(tx, { domain: 'execution.reconnect', id: lost.f.round.attemptId }, { hostLost: true }));
  expect(lost.f.write(tx => liveChildRequest(tx, lost.f.action.binding.actionId))).toBe(false);
  lost.f.write(tx => tx.apply({ rows: closeProviderRequests(lost.f.db, tx, lost.f.round.attemptId, 2000) }));
  expect(lost.f.row('approvals.approval', lost.approvalId)).toMatchObject({ state: 'requestClosed' });
});
