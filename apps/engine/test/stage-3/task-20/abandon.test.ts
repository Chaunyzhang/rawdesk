import { tmpdir } from 'node:os';
import { roundControls } from '../../../src/execution/round-control.js';
import { roundWriterActions } from '../../../src/execution/reconnect-actions.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openCompanyDatabase, watermark } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { BroadcastChannel } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { expect, it, vi, onTestFinished } from 'vitest';
import { registerSessionToken } from '@rawdesk/command-runtime/session-caller';
import { execute } from '@rawdesk/command-runtime/execute';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { beginHandoff } from '@rawdesk/occupancy/handoff';
import { placementWorker } from '../../../src/execution/handoff-worker.js';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { put, prepareMailWake, attemptRef } from '../../../src/execution/wake.js';
import { reconcileAction } from '../../../src/execution/provider-requests.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { takeOpen, consumeOpenPermit } from '../../../src/execution/dispatch.js';
import { company, editor, owner, host, repo, account, business, fixture } from '../../stage-2/task-4/fixture.js';

import { triggerHandlers, recoverWakeWork } from '../../../src/execution/triggers.js';
import { drivePeerRound } from '../../../src/execution/prepare-round.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { running, header, scope } from '../../stage-2/task-11/fixture.js';

it.each(['revoked', 'pendingHandoff', 'disconnect', 'restart'])('closes the original once and preserves its external effects after %s', async scenario => {
  const pending = scenario === 'pendingHandoff', paired = ['disconnect', 'restart'].includes(scenario);
  const f = fixture();
  let db = f.db;
  onTestFinished(() => db.close());
  const execution = { deviceId: host.deviceId, instanceId: 'exec' };
  const workspace = { ...repo, ownerDeviceId: execution.deviceId }, scope = business('a');
  f.post(scope, 'one', workspace, editor);
  const { original, tree, permit } = f.write(tx => {
    const input = settingsFor(tx, editor, { scope, workspace });
    const seat = prepareRoleSession(f.db, tx, editor, input, { ...account, execution }, { hotReload: true })!;
    const original = { sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration, role: editor, roundId: randomUUID(), attemptId: randomUUID() };
    const tree = { treeId: 'tree', treeGeneration: 1, launchId: seat.sessionId };
    prepareMailWake(f.db, tx, f.budget, { round: original, tree, roleInput: input, workspace, credentialRefs: [],
      estimate: { intentId: original.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } } });
    const header = { sender: host, receiver: execution, protocolMajor: 1, requestId: original.attemptId, connectionGeneration: 1, engineLaunchId: 'engine' };
    const frame = takeOpen(tx, original.attemptId, { ...header, local: host, peer: execution }, { kind: 'tree.challenge', tree, header, challenge: 'nonce' }, 'build', { 'execution.openRound': 1 })!;
    consumeOpenPermit(tx, f.budget, frame.permit);
    put(tx, attemptRef(original.attemptId), { ...tx.readRow(attemptRef(original.attemptId))!.value, state: 'inRound' });
    return { original, tree, permit: frame.permit };
  });
  const id = original.attemptId;
  f.write(tx => {
    put(tx, trustRef(execution), { paired, connectionGeneration: 1, decisionId: paired ? 'pair' : 'revoked',
      peer: { address: execution, mode: 'executor', fingerprint: 'a'.repeat(64), allowedCompanies: [company] } });
    if (paired) {
      put(tx, { domain: 'execution.remoteLaunch', id }, { header: { connectionGeneration: 1 }, permit, tree });
      put(tx, { domain: 'devices.observation', id: JSON.stringify([execution.deviceId, execution.instanceId]) },
        { state: 'online', connectionGeneration: 1, trustVersion: 1 });
    }
    tx.apply(registerSessionToken({ ...scope, role: editor, occupancyGeneration: original.occupancyGeneration,
      execution, tree, sessionId: original.sessionId }, 'a'.repeat(64)));
    if (pending) tx.apply(beginHandoff(tx, { state: 'pendingHandoff', operation: 'close', handoffId: 'next-seat', commandId: 'close',
      generation: original.occupancyGeneration, role: editor, operator: owner, sourceWatermark: tx.commitSequence,
      outgoing: { execution, sessionId: original.sessionId, attemptId: id, trees: [tree] } }));
  });
  if (scenario === 'restart') {
    const root = mkdtempSync(join(tmpdir(), 'rd-restart20-')), path = join(root, 'company.sqlite');
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    db.prepare('VACUUM INTO ?').run(path);
    db.close();
    db = openCompanyDatabase({ path, company });
  }
  const liveControls = new Map(), writer = companyTransactions(db, company);
  const commit = companyCommit(writer, company, owner);
  const row = (domain: string, id: string) => commit('inspect', tx => tx.readRow({ domain, id })?.value);
  const committed = new BroadcastChannel(id);
  onTestFinished(() => committed.close());
  const publish = vi.spyOn(committed, 'postMessage');
  const deps = { db, commit, committed, identity: { company, engineLaunchId: 'new-writer' }, liveControls, schedule() {} };
  const actions = roundWriterActions(deps as Parameters<typeof roundWriterActions>[0]);
  if (scenario === 'disconnect') {
    await actions.peerRound!({ peer: { engineLaunchId: 'new-writer', execution, connectionGeneration: 1 }, method: 'peerDisconnected' });
  }
  if (scenario === 'restart') {
    const { peerRoundRoute } = await import(new URL('../../../../supervisor/src/peer-round-route.ts', import.meta.url).href);
    const route = peerRoundRoute({ instanceRoot: '/unused', instanceId: host.instanceId }, '/unused', () => ({ live: () => undefined }));
    route.companyDispatch((_c: unknown, _e: unknown, v: unknown) => actions.peerRound!(v), host, () => deps.identity);
    try { await route.reconnect({ async reconnectHosts() {} }, new Map([[company.companyId, deps.identity]]), () => actions.reconnectRounds!({})).reconnectHosts(); }
    finally { route.close(); }
  }
  if (paired) {
    expect(publish).toHaveBeenCalledWith(watermark(db));
    expect(row('occupancy.attempt', id)?.state).toBe('needsReconciliation');
  }
  const settle = vi.fn(reconcileReservation);
  const abandon = () => execute(writer, { protocolMajor: 1, target: editor, method: 'actions.reconcile', commandId: randomUUID(),
    params: { originalRequestId: permit.intentId, round: original, disposition: 'abandon' } }, owner, reconcileAction(db, settle));
  const first = abandon();
  expect(first).toMatchObject({ status: 'applied', result: { state: 'abandoned' } });
  if ('error' in first) throw Error(first.error.location);
  expect(abandon()).toMatchObject({ status: 'applied', result: first.result });
  expect(settle).toHaveBeenCalledTimes(1);
  expect(row('budget.reservation', permit.intentId)?.state).toBe('settled');
  expect(row('occupancy.current', editor.roleId)?.sessionId).toBe(pending ? original.sessionId : undefined);
  expect(row('session.token', 'a'.repeat(64))?.revoked).toBe(!pending);
  expect(row('occupancy.attempt', id)?.terminalSourceId).toBeUndefined();
  expect(row('execution.reconciliation', JSON.stringify([id, permit.intentId, null]))?.externalEffect).toEqual(paired
    ? { state: 'unknown', sourceRef: JSON.stringify(['execution.invalidReport', id]) } : { state: 'unknown' });
  {
    const options = { launch: 'new-writer', instance: host, endpoint: { instanceRoot: tmpdir(), instanceId: host.instanceId },
      presets: tmpdir(), previous: [], build: { buildId: 'build', artifactDigest: 'a'.repeat(64) }, buildId: 'build' };
    const create = roundControls({ ...deps, options, state: { active: true, closing: false, relinquished: false } });
    const control = create(original, tree, { local: host, peer: execution, engineLaunchId: 'new-writer', connectionGeneration: 1 },
      { execution } as NonNullable<Parameters<typeof create>[3]>);
    liveControls.set(editor.roleId, control);
    await control.drive();
    expect(liveControls.has(editor.roleId)).toBe(false);
  }
  if (pending) {
    const release = vi.fn(async () => { throw Error('The remote tree is offline'); });
    const worker = placementWorker(f.db, companyCommit(f.writer, company, owner), release);
    expect(await worker.resume('next-seat')).toMatchObject({ state: 'closed' });
    expect(release).not.toHaveBeenCalled();
    expect(row('occupancy.current', editor.roleId)?.sessionId).toBeUndefined();
    expect(row('session.token', 'a'.repeat(64))?.revoked).toBe(true);
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.resourceTreeExit'").all()).toEqual([]);
  }
  expect(db.prepare("SELECT id FROM current_rows WHERE domain='artifacts.remoteArchive'").all()).toEqual([]);
});

it('leaves a terminal-triggered loop pending across repeated offline scheduler sweeps', async () => {
  const f = running();
  const nowMs = 1500;
  expect(execute(f.writer, { target: editor, method: 'wakeups.setLoop', params: { loopId: 'again', active: true, scope },
    protocolMajor: 1, commandId: randomUUID() }, owner, triggerHandlers(() => nowMs)['wakeups.setLoop']).status).toBe('applied');
  f.report({ kind: 'driver.terminal', header: header('finished'), state: 'completed', target: f.target, sourceRef: 'original/terminal' });
  const [loop] = recoverWakeWork(f.db, nowMs).occurrences;
  expect(loop?.terminalAttemptId).toBe(f.round.attemptId);
  const execution = { deviceId: host.deviceId, instanceId: 'executor' };
  const current = { domain: 'occupancy.current', id: editor.roleId };
  f.write(tx => {
    const registered = registerAccount(tx, { execution, driverId: 'codex', authMode: 'subscription', configRef: 'original' });
    tx.apply(registered.changes);
    put(tx, current, { ...tx.readRow(current)!.value, execution, accountRef: registered.result.accountRef });
    put(tx, trustRef(execution), { paired: true, connectionGeneration: 2, decisionId: 'pair',
      peer: { address: execution, fingerprint: 'a'.repeat(64), mode: 'executor', allowedCompanies: [company] } });
  });
  const peer = { connect: vi.fn(async () => undefined), open: vi.fn(), lookup: vi.fn(), release: vi.fn() };
  const attempts = () => f.db.prepare("SELECT domain,id FROM current_rows WHERE domain IN ('occupancy.attempt','execution.remoteLaunch') ORDER BY domain,id").all();
  const before = attempts(), seat = f.write(tx => tx.readRow(current)?.value);
  for (let pass = 0; pass < 2; pass++) {
    expect(await drivePeerRound({ db: f.db, company, commit: companyCommit(f.writer, company, owner), options: { buildId: 'build' },
      state: { active: true, closing: false, relinquished: false }, prepareWake: prepareMailWake, peer }, editor, undefined,
      { id: loop!.occurrenceId, nowMs, commandVersions: { 'driver.openRoundV2': 1 } })).toBe('retry');
  }
  expect(peer.connect).toHaveBeenCalledTimes(2);
  expect(peer.open).not.toHaveBeenCalled();
  expect(attempts()).toEqual(before);
  expect(f.write(tx => tx.readRow(current)?.value)).toEqual(seat);
  expect(recoverWakeWork(f.db, nowMs).occurrences).toEqual([loop]);
});
