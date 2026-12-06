import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { reserve, consumePermit } from '@rawdesk/budget/reserve';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { execute } from '@rawdesk/command-runtime/execute';
import { reconnectCompanyPeer } from '@rawdesk/privacy/device-trust';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { roundWriterActions } from '../../../src/execution/reconnect-actions.js';
import { reconcileAction } from '../../../src/execution/provider-requests.js';
import { put } from '../../../src/execution/wake.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { company, editor, fixture, host, owner } from '../../stage-2/task-4/fixture.js';
import { opened, execution, route } from './fixture.js';

it.each(['terminal', 'usage', 'meterReading', 'subagent', 'empty terminal', 'empty tokens'])('keeps abandoned %s replays on the original ledger', async kind => {
  const f = fixture(), second = { ...company, companyId: 'second' };
  const other = openCompanyDatabase({ path: ':memory:', company: second });
  try {
    const { round, tree, permit, launch, budget } = opened(f);
    const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    const session = { tree, driverLaunchId: 'fixture-driver', vendorInstanceId: 'vendor' };
    const reading = { consumptionId: permit.consumptionId, sourceId: 'real', model: 'base', tokens: { input: 6 },
      basis: { kind: 'reported', observedAtMs: 3, sourceRef: 'observed' } };
    const secondCommit = companyCommit(companyTransactions(other, second), second, owner);
    secondCommit('execution.testReserve', tx => {
      // Both companies use this execution device, attempt ID and consumption ID.
      const binding = { ...permit.binding, companyId: second.companyId, round: { ...round, role: { ...editor, ...second } } };
      const reservation = reserve(tx, { binding, intentId: permit.intentId, currency: 'USD', estimatedMicros: 50,
        windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', sourceRef: 'second-estimate', observedAtMs: 1 } });
      if (!reservation.admitted) throw Error('Second reservation rejected');
      expect(reservation.permit.consumptionId).toBe(permit.consumptionId);
      tx.apply(reservation.changes);
      tx.apply(consumePermit(tx, reservation.permit));
      // Keep this colliding consumption open alongside a previously settled turn.
      const earlier = reserve(tx, { binding: { ...binding, round: { ...binding.round, attemptId: 'prior' } },
        intentId: 'prior', currency: 'USD', estimatedMicros: 9, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', sourceRef: 'prior', observedAtMs: 1 } });
      if (!earlier.admitted) throw Error('Earlier reservation rejected');
      tx.apply(earlier.changes);
      tx.apply(consumePermit(tx, earlier.permit));
      tx.apply(budget.settle(tx, earlier.permit.consumptionId, { kind: 'driver.terminal', target: { ...target, round: earlier.permit.binding.round },
        header: { ...launch.header, sender: execution, receiver: host }, state: 'completed', sourceRef: 'prior-end',
        reading: { ...reading, basis: { ...reading.basis, kind: 'reported' }, consumptionId: earlier.permit.consumptionId, tokens: { input: 9 } } }));
      put(tx, { domain: 'execution.remoteLaunch', id: round.attemptId }, { ...launch, permit: reservation.permit });
    });
    const otherLedger = () => other.prepare("SELECT domain,id,value_json,version FROM current_rows WHERE domain LIKE 'budget.%' ORDER BY domain,id").all();
    const originalLedger = otherLedger();
    expect(originalLedger.some(row => row.domain === 'budget.posting')).toBe(true);
    const otherActions = roundWriterActions({ db: other, commit: secondCommit, identity: { company: second, engineLaunchId: 'writer' },
      liveControls: new Map(), committed: { postMessage() {} }, schedule() {} } as never);
    const meter = { reading, parentInclusion: 'independent', rawSourceId: 'raw', meterSequence: 1 };
    const schedule = vi.fn();
    const actions = roundWriterActions({ db: f.db, commit: companyCommit(f.writer, company, owner),
      identity: { company, engineLaunchId: 'writer' }, liveControls: new Map(), committed: { postMessage() {} }, schedule } as never);
    const peer = route(1, 'writer', permit.binding.accountRef);
    const header = { protocolMajor: 1, sender: execution, receiver: host, engineLaunchId: 'writer', connectionGeneration: 1, requestId: 'stream' };
    const send = (report: object) => actions.peerRound!({ method: 'report', peer, launch, params: report });
    if (kind === 'terminal') {
      send({ kind: 'driver.usage', header, target, reading: { ...reading, sourceId: 'stream', tokens: { input: 3 } } });
    }
    f.write(tx => put(tx, { domain: 'devices.observation', id: JSON.stringify([execution.deviceId, execution.instanceId]) },
      { state: 'offline', connectionGeneration: 1, trustVersion: 1 }));
    const action = (disposition: string) => execute(f.writer, { method: 'actions.reconcile', target: editor, protocolMajor: 1,
      commandId: randomUUID(), params: { round, originalRequestId: permit.intentId, disposition } }, owner, reconcileAction(f.db));
    expect(action('abandon')).toMatchObject({ result: { state: 'abandoned' } });
    expect(action('abandon')).toMatchObject({ result: { state: 'abandoned' } });
    const events = f.db.prepare("SELECT event_json FROM events WHERE event_json->>'$.kind'='budget.settled'").all();
    expect(events).toHaveLength(1);
    expect(JSON.parse(String(events[0]!.event_json)).data.reason).toBe('abandoned');
    const postings = () => f.db.prepare("SELECT value_json->>'$.kind' AS kind, value_json->>'$.amount' AS amount FROM current_rows WHERE domain='budget.posting' AND value_json->>'$.scope.kind'='company' ORDER BY commit_sequence").all();
    const before = postings();
    const activity = { kind: 'driver.activity', sourceRef: 'late', body: 'still running', activity: { kind: 'backgroundTask' } };
    expect(send({ ...activity, header: { ...header, requestId: 'original' }, target })).toMatchObject({ kind: 'driver.reportAck' });
    const next = route(2, 'writer', permit.binding.accountRef);
    f.write(tx => tx.apply(reconnectCompanyPeer(tx, next.subject, company)));
    const resumed = actions.peerRound!({ method: 'resume', peer: next, launch, params: {} }) as { active: boolean; request: { challenge: string } };
    expect(resumed.active).toBe(false);
    const retained = (fact: object, requestId: string) => actions.peerRound!({ method: 'retainedReport', peer: next, launch,
      params: { challenge: resumed.request.challenge, driverLaunchId: session.driverLaunchId,
        report: { header: { ...header, connectionGeneration: 2, requestId }, target, ...fact } } });
    expect(retained(activity, 'activity')).toMatchObject({ kind: 'driver.reportAck' });
    const fact = kind === 'usage' ? { kind: 'driver.usage', reading } : kind === 'meterReading' ? { kind: 'driver.meterReading', session, usage: meter } :
      kind === 'subagent' ? { kind: 'driver.subagent', event: 'usage', session, sourceRef: 'child', child: { taskId: 'task', taskGeneration: 1 }, usage: meter } :
      { kind: 'driver.terminal', state: 'completed', finalText: 'late', sourceRef: 'end', ...(kind === 'terminal' && { reading }), ...(kind === 'empty tokens' && { reading: { ...reading, tokens: {} } }) };
    expect(() => otherActions.peerRound!({ method: 'retainedReport', peer: next, launch, params: {
      challenge: resumed.request.challenge, driverLaunchId: session.driverLaunchId,
      report: { header: { ...header, connectionGeneration: 2, requestId: 'late' }, target, ...fact },
    } })).toThrow('Remote round or live connection mismatch');
    const first = retained(fact, 'late');
    expect(first).toMatchObject({ kind: 'driver.reportAck' });
    expect(retained(fact, 'late')).toEqual(first);
    expect(() => retained({ kind: 'driver.usage', reading: { ...reading, tokens: { input: 7 } } }, 'activity')).toThrow();
    expect(action('check')).toMatchObject({ result: { state: 'abandoned' } });
    const attempt = f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })!.value);
    expect(attempt.state).toBe('terminated');
    expect(attempt.terminalSourceId).toBeUndefined();
    expect(f.db.prepare("SELECT id FROM current_rows WHERE (domain='conversations.message' AND value_json->>'$.body'='late') OR domain='occupancy.liveResource'").all()).toEqual([]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(schedule).not.toHaveBeenCalled();
    const after = postings();
    if (kind.startsWith('empty')) expect(after).toEqual(before);
    else {
      expect(after.slice(before.length)).toHaveLength(1);
      expect(after.at(-1)).toMatchObject({ kind: 'correction', amount: kind === 'terminal' ? 3 : -14 });
      expect(after.reduce((total, r) => total + Number(r.amount), 0)).toBe(6);
    }
    expect(otherLedger()).toEqual(originalLedger);
  } finally { other.close(); f.db.close(); }
});

it('acknowledges a late report on the confirmed reconnect without opening a form', () => {
  const f = fixture();
  try {
    const { round, tree, permit, launch } = opened(f);
    const next = route(2, 'writer', permit.binding.accountRef);
    f.write(tx => tx.apply(reconnectCompanyPeer(tx, next.subject, company)));
    const actions = roundWriterActions({ db: f.db, commit: companyCommit(f.writer, company, owner),
      identity: { company, engineLaunchId: 'writer' }, liveControls: new Map(), committed: { postMessage() {} }, schedule() {} } as never);
    const call = (method: string, params: object) => actions.peerRound!({ method, peer: next, launch, params });
    const { request } = call('resume', {}) as { request: import('@rawdesk/contracts/tree').TreeChallenge };
    const common = { header: { ...request.header, sender: execution, receiver: host }, challenge: request.challenge };
    const original = f.write(tx => tx.readRow({ domain: 'execution.send', id: round.attemptId })!.value.identity) as object;
    expect(call('reconnectCheckpoint', {
      identity: { ...original, ...common, activeRound: round },
      checkpoint: { ...common, kind: 'driver.checkpoint', driverLaunchId: 'fixture-driver', tree, positions: [] },
    })).toMatchObject({ handshake: { kind: 'driver.handshakeAck' } });
    f.write(tx => put(tx, { domain: 'devices.observation', id: JSON.stringify([execution.deviceId, execution.instanceId]) },
      { state: 'offline', connectionGeneration: 2, trustVersion: 1 }));
    expect(execute(f.writer, { method: 'actions.reconcile', target: editor, protocolMajor: 1, commandId: 'abandon',
      params: { round, originalRequestId: permit.intentId, disposition: 'abandon' } }, owner, reconcileAction(f.db))).toMatchObject({ result: { state: 'abandoned' } });
    const form = { kind: 'driver.formPending', header: { ...common.header, requestId: 'late-form' },
      target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
      session: { tree, driverLaunchId: 'fixture-driver', vendorInstanceId: 'vendor' }, parameterDigest: 'parameters',
      sourceRef: 'form', vendorRequestId: 'vendor-form', fields: [{ kind: 'text', fieldId: 'field', label: 'question' }] };
    expect(call('reconnectReport', { kind: 'driver.toolProgress', header: { ...common.header, requestId: 'late-progress' },
      target: form.target, reading: { toolCallId: 'tool', sourceSequence: 2, body: 'almost done' } })).toMatchObject({ kind: 'driver.reportAck' });
    expect(call('reconnectReport', form)).toMatchObject({ kind: 'driver.reportAck' });
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='execution.providerRequest' OR value_json->>'$.kind'='execution.formPending'").all()).toEqual([]);
  } finally { f.db.close(); }
});
