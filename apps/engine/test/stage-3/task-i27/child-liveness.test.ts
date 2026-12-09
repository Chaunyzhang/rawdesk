import { expect, it } from 'vitest';
import type * as D from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { childRequestLiveness, executeApprovalOwnerChange } from '@rawdesk/command-runtime/managed-action';
import { beginRoundReconnect, confirmRoundReconnect, requireReconnectedReport } from '../../../src/execution/dispatch.js';
import { closeProviderRequests, liveChildRequest } from '../../../src/execution/provider-requests.js';
import { closeChildPermission, ingestSubagentReport, takeChildPermissionReply, sessionResources } from '../../../src/execution/subagent-reports.js';
import { put } from '../../../src/execution/wake.js';
import { editor, owner, repo } from '../../stage-2/task-4/fixture.js';
import { decide, header, link, running, scope, signedDecision } from '../../stage-2/task-11/fixture.js';

const child = { taskId: 'native-1', taskGeneration: 1 };

// A background subagent asks for a tool through a PreToolUse hook on round A.
function setup() {
  const f = running();
  const { target, session } = f;
  function ingest(id: string, fields: Partial<D.SubagentReport> & Pick<D.SubagentReport, 'event'>, directChild = false) {
    const frame = { kind: 'driver.subagent' as const, header: header(id), target, session, child, sourceRef: 'raw/' + id, ...fields };
    return f.write(tx => ingestSubagentReport(f.db, tx, f.budget, link, session.tree, frame, 1000, directChild));
  }
  ingest('start', { event: 'start' }, true);
  f.report(f.permission);
  ingest('permission', { event: 'approvalPending', requestId: f.permission.vendorRequestId });
  f.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
    rules: [{ ruleId: 'publish', operation: f.action.binding.operation }] }));
  const subagentId = sessionResources(f.db, f.round.sessionId).find(item => item.kind === 'subagent')!.subagentId!;
  const reply = () => f.write(tx => takeChildPermissionReply(tx, subagentId, link, f.session, f.permission, f.action, child, 'answer', 1000));
  const { actionId } = f.action.binding;
  const liveness = (withAction = true) => f.write(tx => childRequestLiveness(tx, target, f.permission.vendorRequestId,
    withAction ? actionId : undefined));
  const endParent = () => f.report({ kind: 'driver.terminal', target, header: header('end-A'), state: 'completed', sourceRef: 'end-A' });
  return { ...f, ingest, reply, liveness, endParent, actionId };
}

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

it('lets an acknowledged child call that consumed its approval still run (review #1.2)', () => {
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

it('lets the boss reject a live child card after its round ended, and closes it once the child stopped (review #5)', () => {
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

it('accepts a reconnected meter reading for the ended round while the next round runs (review #4.2)', () => {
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
  const meter: D.UsageReport = { kind: 'driver.meterReading', header: { ...header('self-turn'), ...resumed }, session, target: f.target,
    usage: { meterSequence: 9, parentInclusion: 'independent', rawSourceId: 'raw/self', reading: {
      consumptionId: f.frame.permit.consumptionId, sourceId: 'self-turn', model: 'base', tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
      basis: { kind: 'reported', sourceRef: 'raw/self', observedAtMs: 1000 } } } };
  expect(() => f.write(tx => requireReconnectedReport(tx, id, resumed, f.session.tree, meter))).not.toThrow();
  // A reading for a round that has not ended still has to be the confirmed round.
  const other = { ...meter, target: { ...f.target, round: { ...f.target.round, attemptId: 'never-ended' } } };
  expect(() => f.write(tx => requireReconnectedReport(tx, id, resumed, f.session.tree, other))).toThrow('outside the confirmed reconnect');
});
