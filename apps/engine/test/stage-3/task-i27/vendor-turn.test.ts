import { expect, it } from 'vitest';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type * as D from '@rawdesk/contracts/driver';
import { accountProfileSnapshotRef } from '../../../src/execution/account-recovery.js';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { ledgerId } from '@rawdesk/budget/limits';
import { beginRoundReconnect, confirmRoundReconnect, confirmTree, consumeOpenPermit, prepareDispatch, requireReconnectedReport } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import { readRoundActivity } from '../../../src/execution/round-activity.js';
import type { IdleRound } from '../../../src/execution/round-preparation.js';
import { recoverWakeWork } from '../../../src/execution/triggers.js';
import { adoptionOpening, confirmDecline, prepareAdoption, settleVendorTurn, takeDecline, vendorTurnRef } from '../../../src/execution/vendor-turn.js';
import { attemptRef, intentRef, prepareMailWake, put, type MailIntent } from '../../../src/execution/wake.js';
import { editor, host, owner } from '../../stage-2/task-4/fixture.js';
import { header, link, running, scope } from '../../stage-2/task-11/fixture.js';

// Round A ended. The CLI then started a turn of its own, and the host announced it on A.
function ended() {
  const f = running();
  const { tree } = f.frame;
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A', finalText: '收到' });
  const profile = { accountRef: f.frame.permit.binding.accountRef, accountConfigVersion: f.frame.permit.binding.accountConfigVersion,
    executable: '/bin/claude', configDir: '/config', model: 'base', driverVersion: 'test', currency: 'USD', estimatedMicros: 20,
    estimateSource: 'estimate', windows: [{ windowId: 'w', reservedBps: 1 }] };
  f.write(tx => {
    const ref = accountProfileSnapshotRef(profile);
    if (!tx.readRow(ref)) put(tx, ref, { contents: canonicalOwnerJSON(profile) });
    put(tx, { domain: 'execution.hostCommands', id: tree.launchId }, { tree, driverLaunchId: 'host-1', link, capabilities: {} });
  });
  const idle = new Map<string, IdleRound>([[editor.roleId, { tree, generation: 1, proxyHeader: f.frame.header, configuration: 'same',
    systemPrompt: 'prompt', through: 0, cliSecret: 'secret', occupancyGeneration: f.round.occupancyGeneration }]]);
  const turn = (event: D.VendorTurnReport['event'], id = 'vendor/turn-1', extra: Partial<D.VendorTurnReport> = {}) =>
    f.report({ kind: 'driver.vendorTurn', header: header(event + '/' + id + '/' + Math.random()), session: f.session, target: f.target,
      vendorTurnId: id, event, cause: { taskIds: ['task-1'], runIds: ['task-1'] }, sourceRef: id, ...extra } as D.VendorTurnReport);
  const adopt = (unsent?: MailIntent) => f.write(tx => prepareAdoption({ db: f.db, idle, prepareWake: prepareMailWake }, tx, editor, unsent));
  const row = (id = 'vendor/turn-1') => f.row('execution.vendorTurn', id);
  const settle = (id = 'vendor/turn-1') => f.write(tx => settleVendorTurn(tx, id));
  return { ...f, idle, turn, adopt, settle, turnRow: row };
}

// W's open, as the host confirms it: identity, permit, then its opened report.
function openAdopted(f: ReturnType<typeof ended>, intent: MailIntent) {
  const dispatch = f.write(tx => prepareDispatch(tx, intent, link, 'build'))!;
  const { frame, challenge } = dispatch;
  const { round } = frame.permit.binding;
  const target = { round, vendorSessionId: f.target.vendorSessionId, vendorConnectionGeneration: 1 };
  f.write(tx => {
    confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree: frame.tree, header: { ...challenge.header, sender: host, receiver: host },
      challenge: challenge.challenge, bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 }, proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    consumeOpenPermit(tx, f.budget, frame.permit);
    ingestInterventionReport(f.db, tx, f.budget, link, frame.tree, { kind: 'driver.roundOpenedV2', header: header('opened-W'), target,
      openRequestId: frame.header.requestId, sourceRef: 'open-W', session: f.session,
      workspaceIdentity: { workspace: frame.workspace, volumeId: 'volume', fileId: frame.workspace.relativePath },
      runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
        accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion, configurationDigest: 'cfg' } });
  });
  return { frame, target };
}

it('records the turn on its ended round and adopts it as round W on the idle tree (T1, T2, T3, T6, T8)', () => {
  const f = ended();
  f.turn('started');
  expect(f.turnRow()).toMatchObject({ state: 'pending', parentRound: f.round, tree: f.frame.tree, hostSession: f.session, retried: false });
  expect(f.write(() => recoverWakeWork(f.db, 0)).vendorTurns).toEqual(['vendor/turn-1']);
  expect(f.settle()).toMatchObject({ kind: 'adopt' });
  const plan = f.adopt();
  if (typeof plan !== 'object') throw Error('No adoption');
  const { intent } = plan;
  expect(intent).toMatchObject({ messageIds: [], conversationId: 'owner/' + editor.roleId, tree: f.frame.tree, causeId: 'vendor/turn-1',
    vendorTurn: { id: 'vendor/turn-1', parentRound: f.round } });
  expect(plan.reuse).toBe(f.idle.get(editor.roleId));
  expect(f.turnRow()).toMatchObject({ state: 'adopted', adoptedAttemptId: intent.round.attemptId });
  expect(f.write(() => recoverWakeWork(f.db, 0)).vendorTurns).toBeUndefined();
  // Review #3.1: the recorded intent goes out as an adoption frame, never as mail.
  const { frame, target } = openAdopted(f, intent);
  expect(frame).toMatchObject({ kind: 'driver.adoptVendorTurn', vendorTurnId: 'vendor/turn-1', tree: f.frame.tree });
  expect(frame).not.toHaveProperty('inputs');
  expect(f.row('occupancy.attempt', intent.round.attemptId)).toMatchObject({ state: 'inRound', inputState: 'consumed' });
  f.report({ kind: 'driver.terminal', target, header: header('end-W'), state: 'completed', sourceRef: 'end-W', finalText: '总结' });
  const reply = f.db.prepare(`SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
    AND value_json->>'$.kind'='reply' AND value_json->>'$.round.attemptId'=?`).get(intent.round.attemptId);
  expect(JSON.parse(String(reply!.value_json))).toMatchObject({ body: '总结', conversationId: 'owner/' + editor.roleId });
  expect(JSON.parse(String(reply!.value_json))).not.toHaveProperty('replyTo');
  // The round shows the turn it was opened for.
  const page = readRoundActivity(f.db, { method: 'conversation.readRounds', commandId: 'W', protocolMajor: 1, target: editor,
    params: { attemptId: intent.round.attemptId } }, owner);
  expect(page.rounds[0]!.vendorTurn).toEqual({ parentRound: f.round, vendorTurnId: 'vendor/turn-1', taskIds: ['task-1'], disposition: 'adopted' });
});

it('sends a recorded adoption that never left as an adoption after a crash (review #3.1)', () => {
  const f = ended();
  f.turn('started');
  const plan = f.adopt();
  if (typeof plan !== 'object') throw Error('No adoption');
  // The engine stopped after T2. The scheduler finds the intent in the outbox and launches it as recorded.
  expect(f.write(() => recoverWakeWork(f.db, 0)).unsent).toEqual([plan.intent.round.attemptId]);
  const saved = f.row('execution.mailIntent', plan.intent.round.attemptId) as MailIntent;
  const again = f.adopt(saved);
  if (typeof again !== 'object') throw Error('No resent adoption');
  expect(again.intent).toEqual(plan.intent);
  expect(f.write(tx => prepareDispatch(tx, again.intent, link, 'build'))!.frame).toMatchObject({ kind: 'driver.adoptVendorTurn' });
});

it('retries a released adoption once, then declines it as openFailed', () => {
  const f = ended();
  f.turn('started');
  const release = () => {
    const id = f.turnRow()!.adoptedAttemptId as string;
    f.write(tx => put(tx, attemptRef(id), { ...tx.readRow(attemptRef(id))!.value, state: 'released' }));
  };
  const first = f.adopt();
  if (typeof first !== 'object') throw Error('No adoption');
  release();
  expect(f.write(() => recoverWakeWork(f.db, 0)).vendorTurns).toEqual(['vendor/turn-1']);
  expect(f.settle()).toMatchObject({ kind: 'adopt', retry: true });
  const second = f.adopt();
  if (typeof second !== 'object') throw Error('No retry');
  expect(second.intent.round.attemptId).not.toBe(first.intent.round.attemptId);
  expect(f.turnRow()).toMatchObject({ state: 'adopted', retried: true });
  release();
  expect(f.settle()).toEqual({ kind: 'decline', role: editor, reason: 'openFailed' });
  expect(f.turnRow()).toMatchObject({ state: 'declined', decline: { reason: 'openFailed', delivered: false } });
});

it('declines when no idle tree of this engine runs the turn (engine restart)', () => {
  const f = ended();
  f.turn('started');
  f.idle.clear();
  expect(f.adopt()).toBe('declined');
  expect(f.turnRow()).toMatchObject({ state: 'declined', decline: { reason: 'openFailed', delivered: false } });
});

it('declines as roleChanged, handoff or treeChanged from the seat, never from the host report (review #2)', () => {
  const seat = (f: ReturnType<typeof ended>, change: (value: Record<string, unknown>) => Record<string, unknown>) =>
    f.write(tx => put(tx, { domain: 'occupancy.current', id: editor.roleId }, change(tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value)));
  const changed = ended();
  // The occupant changed after A ended; the old tree's report is still recorded natively on A.
  seat(changed, value => ({ ...value, sessionId: 'next-session' }));
  changed.turn('started');
  expect(changed.turnRow()).toMatchObject({ state: 'pending' });
  expect(changed.settle()).toEqual({ kind: 'decline', role: editor, reason: 'roleChanged' });
  const handoff = ended();
  handoff.write(tx => put(tx, { domain: 'occupancy.placement', id: editor.roleId }, { state: 'pendingHandoff', handoffId: 'h' }));
  handoff.turn('started');
  expect(handoff.settle()).toEqual({ kind: 'decline', role: editor, reason: 'handoff' });
  const moved = ended();
  moved.turn('started');
  // The seat's latest round runs on another tree.
  moved.write(tx => {
    const intent = tx.readRow(intentRef(moved.round.attemptId))!.value as MailIntent;
    put(tx, intentRef('C'), { ...intent, round: { ...intent.round, attemptId: 'C' }, tree: { ...intent.tree, launchId: 'other' } });
    const { terminalSourceId: _ended, ...attempt } = tx.readRow(attemptRef(moved.round.attemptId))!.value;
    put(tx, attemptRef('C'), { ...attempt, binding: { ...attempt.binding as object, round: { ...intent.round, attemptId: 'C' } }, state: 'inRound' });
  });
  seat(moved, value => ({ ...value, attemptId: 'C' }));
  expect(moved.settle()).toEqual({ kind: 'decline', role: editor, reason: 'treeChanged' });
});

it('keeps a decline undelivered until the host answers it on this engine\'s link, and sends it again after the host announces the turn anew (review #4)', () => {
  const f = ended();
  f.write(tx => put(tx, { domain: 'occupancy.placement', id: editor.roleId }, { state: 'pendingHandoff', handoffId: 'h' }));
  f.turn('started');
  f.settle();
  // An engine that restarted has a new launch: the host's recorded link is the old engine's. Nothing goes out on it.
  expect(f.write(tx => takeDecline(tx, 'vendor/turn-1', 'restarted-engine'))).toBeUndefined();
  const frame = f.write(tx => takeDecline(tx, 'vendor/turn-1', link.engineLaunchId))!;
  expect(frame).toMatchObject({ kind: 'driver.declineVendorTurn', target: f.target, tree: f.frame.tree, vendorTurnId: 'vendor/turn-1',
    reason: 'handoff', header: { sender: link.local, receiver: link.peer, engineLaunchId: link.engineLaunchId, connectionGeneration: 1 } });
  // Sent but not answered (notSent, or no supervisor): still undelivered, so the next pass sends it again.
  expect(f.turnRow()).toMatchObject({ decline: { reason: 'handoff', delivered: false } });
  expect(f.write(() => recoverWakeWork(f.db, 0)).vendorTurns).toEqual(['vendor/turn-1']);
  expect(f.write(tx => takeDecline(tx, 'vendor/turn-1', link.engineLaunchId))).toMatchObject({ reason: 'handoff' });
  // The host answered.
  f.write(tx => confirmDecline(tx, frame));
  expect(f.turnRow()).toMatchObject({ decline: { reason: 'handoff', delivered: true } });
  expect(f.write(tx => takeDecline(tx, 'vendor/turn-1', link.engineLaunchId))).toBeUndefined();
  expect(f.write(() => recoverWakeWork(f.db, 0)).vendorTurns).toBeUndefined();
  // A reattached host announces its held turn again.
  f.turn('started');
  expect(f.write(() => recoverWakeWork(f.db, 0)).vendorTurns).toEqual(['vendor/turn-1']);
  expect(f.write(tx => takeDecline(tx, 'vendor/turn-1', link.engineLaunchId))).toMatchObject({ reason: 'handoff' });
});

it('waits while a round on the same tree opens, and records the turn on it when the host joins it', () => {
  const f = ended();
  f.turn('started');
  f.post({ scope: 'node', worldId: editor.worldId, scopeId: 'a' }, 'next', f.frame.workspace, editor);
  const next = f.open(editor, { scope: 'node', worldId: editor.worldId, scopeId: 'a' }, f.frame.workspace, true);
  expect(next.frame.tree).toEqual(f.frame.tree);
  expect(f.settle()).toEqual({ kind: 'wait', role: editor });
  // A mail launch for this role while it waits opens nothing for the turn.
  expect(f.adopt()).toBe(false);
  f.turn('joined', 'vendor/turn-1', { joinedRound: next.round, sourceRef: 'vendor/turn-1/joined' });
  expect(f.turnRow()).toMatchObject({ state: 'joined', joinedRound: next.round });
  expect(f.row('execution.roundVendorTurn', next.round.attemptId)).toMatchObject({ round: next.round, disposition: 'joined' });
  expect(f.write(() => recoverWakeWork(f.db, 0)).vendorTurns).toBeUndefined();
  // A later decision leaves a joined turn alone.
  expect(f.settle()).toEqual({ kind: 'done' });
});

it('ends a turn the vendor closed before any round took it', () => {
  const f = ended();
  f.turn('started');
  f.turn('ended', 'vendor/turn-1', { vendorClosed: true, sourceRef: 'vendor/turn-1/ended' });
  expect(f.turnRow()).toMatchObject({ state: 'ended' });
  expect(f.write(() => recoverWakeWork(f.db, 0)).vendorTurns).toBeUndefined();
});

it('accepts the turn report on an ended round after an engine reconnect', () => {
  const f = ended();
  f.write(tx => put(tx, { domain: 'execution.reconnect', id: f.round.attemptId }, {
    identity: { header: header('identity'), tree: f.frame.tree, activeRound: { ...f.round, attemptId: 'later' } } }));
  const report = { kind: 'driver.vendorTurn' as const, header: header('again'), session: f.session, target: f.target, vendorTurnId: 'vendor/turn-1',
    event: 'started' as const, cause: { taskIds: [], runIds: [] }, sourceRef: 'vendor/turn-1' };
  expect(() => f.write(tx => requireReconnectedReport(tx, f.round.attemptId, link, f.frame.tree, report))).not.toThrow();
  expect(() => f.write(tx => requireReconnectedReport(tx, f.round.attemptId, link, f.frame.tree, { ...report, kind: 'driver.cancelReady' } as never)))
    .toThrow('outside the confirmed reconnect');
});

it('pushes a round that a turn joined to an incremental reader (review #4.3)', () => {
  const f = ended();
  f.turn('started');
  f.post({ scope: 'node', worldId: editor.worldId, scopeId: 'a' }, 'next', f.frame.workspace, editor);
  const next = f.open(editor, { scope: 'node', worldId: editor.worldId, scopeId: 'a' }, f.frame.workspace, true);
  const read = (afterSequence: number) => readRoundActivity(f.db, { method: 'conversation.readRounds', commandId: 'r' + afterSequence,
    protocolMajor: 1, target: editor, params: { afterSequence } }, owner);
  const before = read(0).position.watermark;
  expect(read(before).rounds).toEqual([]);
  f.turn('joined', 'vendor/turn-1', { joinedRound: next.round, sourceRef: 'vendor/turn-1/joined' });
  expect(read(before).rounds).toEqual([expect.objectContaining({ round: next.round,
    vendorTurn: { parentRound: f.round, vendorTurnId: 'vendor/turn-1', taskIds: ['task-1'], disposition: 'joined' } })]);
});

it('records an adopted turn past the limits with no hold, keeping its subscription windows at zero (review #5.2)', () => {
  const f = ended();
  // The account ran out of ordinary usage; an ordinary admission is refused.
  f.write(tx => put(tx, { domain: 'occupancy.accountStatus', id: f.frame.permit.binding.accountRef }, { accountRef: f.frame.permit.binding.accountRef,
    state: 'exhausted', ordinaryUsageAllowed: false, sourceRef: 'probe', observedAtMs: 1 }));
  f.turn('started');
  const plan = f.adopt();
  if (typeof plan !== 'object') throw Error('No adoption');
  const reservation = f.row('budget.reservation', plan.intent.intentId) as Record<string, any>;
  expect(reservation).toMatchObject({ state: 'reserved', startedByVendor: true, reservedMicros: 0 });
  expect(reservation.windows).toEqual([expect.objectContaining({ windowId: 'w', reservedBps: 0 })]);
  expect(reservation).not.toHaveProperty('creditsHold');
});

it('releases a recorded adoption that cannot reach its CLI after an engine restart, declines the turn and frees the seat (review #2)', () => {
  const f = ended();
  f.turn('started');
  const plan = f.adopt();
  if (typeof plan !== 'object') throw Error('No adoption');
  const { intent } = plan;
  // The engine stopped between T2 and T3 and started again: it knows no idle tree.
  f.idle.clear();
  const saved = f.row('execution.mailIntent', intent.round.attemptId) as MailIntent;
  expect(f.adopt(saved)).toBe('declined');
  expect(f.row('occupancy.attempt', intent.round.attemptId)).toMatchObject({ state: 'released' });
  expect(f.row('budget.reservation', intent.intentId)).toMatchObject({ state: 'released' });
  expect(f.turnRow()).toMatchObject({ state: 'declined', decline: { reason: 'openFailed', delivered: false } });
  expect(f.write(() => recoverWakeWork(f.db, 0))).toMatchObject({ unsent: [], vendorTurns: ['vendor/turn-1'] });
  // The role's next letter opens a round as usual.
  f.post(scope, 'after-restart', f.frame.workspace, editor);
  const next = f.open(editor, scope, f.frame.workspace, true);
  expect(next.intent.messageIds).toHaveLength(1);
  expect(f.row('occupancy.attempt', next.round.attemptId)).toMatchObject({ state: 'starting' });
});

it('releases a recorded adoption whose seat changed while the engine was down, as roleChanged (review #2)', () => {
  const f = ended();
  f.turn('started');
  const plan = f.adopt();
  if (typeof plan !== 'object') throw Error('No adoption');
  const saved = f.row('execution.mailIntent', plan.intent.round.attemptId) as MailIntent;
  f.write(tx => put(tx, { domain: 'occupancy.current', id: editor.roleId },
    { ...tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value, sessionId: 'next-session' }));
  expect(f.adopt(saved)).toBe('declined');
  expect(f.row('occupancy.attempt', plan.intent.round.attemptId)).toMatchObject({ state: 'released' });
  expect(f.turnRow()).toMatchObject({ state: 'declined', decline: { reason: 'roleChanged' } });
});

it('holds the role for an adoption only until W leaves its open (review #1)', () => {
  const f = ended();
  f.turn('started');
  expect(adoptionOpening(f.db, 'vendor/turn-1')).toBe(true);
  const plan = f.adopt();
  if (typeof plan !== 'object') throw Error('No adoption');
  expect(adoptionOpening(f.db, 'vendor/turn-1')).toBe(true);
  const { target } = openAdopted(f, plan.intent);
  expect(adoptionOpening(f.db, 'vendor/turn-1')).toBe(false);
  f.report({ kind: 'driver.terminal', target, header: header('end-W'), state: 'completed', sourceRef: 'end-W', finalText: '总结' });
  expect(adoptionOpening(f.db, 'vendor/turn-1')).toBe(false);
  // A second turn of the CLI's own after W: adopted on the same idle tree as the first.
  f.turn('started', 'vendor/turn-2');
  expect(f.settle('vendor/turn-2')).toMatchObject({ kind: 'adopt' });
  const second = f.adopt();
  if (typeof second !== 'object') throw Error('No second adoption');
  expect(second.intent).toMatchObject({ vendorTurn: { id: 'vendor/turn-2' }, tree: f.frame.tree });
  expect(adoptionOpening(f.db, 'vendor/turn-2')).toBe(true);
});

it('records a turn the host serving the next round announces on the ended round (review #4)', () => {
  const f = ended();
  f.post(scope, 'start-B', f.frame.workspace, editor);
  const next = f.open(editor, scope, f.frame.workspace);
  f.accept(next.frame, false);
  const id = next.round.attemptId;
  const original = f.row('execution.send', id)!.identity as TreeIdentityReport;
  const { request } = f.write(tx => beginRoundReconnect(tx, id, 'restarted-engine'));
  const resumed = { ...link, engineLaunchId: request.header.engineLaunchId, connectionGeneration: request.header.connectionGeneration };
  const session = { ...f.session, driverLaunchId: 'host-2' };
  const targetB = { ...f.target, round: next.round };
  f.write(tx => confirmRoundReconnect(tx, id, resumed,
    { ...original, header: request.header, challenge: request.challenge, activeRound: next.round },
    { kind: 'driver.checkpoint', header: request.header, challenge: request.challenge, tree: next.frame.tree,
      capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
      driverLaunchId: session.driverLaunchId, positions: [], liveRound: { target: targetB, consumptionId: next.frame.permit.consumptionId, pendingRequests: [] } }));
  const report = (requestId: string, from: D.HostSession) => ({ kind: 'driver.vendorTurn' as const, header: { ...header(requestId),
    engineLaunchId: resumed.engineLaunchId, connectionGeneration: resumed.connectionGeneration }, session: from, target: f.target,
    vendorTurnId: 'vendor/turn-1', event: 'joined' as const, joinedRound: next.round, cause: { taskIds: ['task-1'], runIds: ['task-1'] },
    sourceRef: 'vendor/turn-1/joined' });
  expect(() => f.write(tx => ingestInterventionReport(f.db, tx, f.budget, resumed, f.frame.tree, report('joined', session)))).not.toThrow();
  expect(f.turnRow()).toMatchObject({ state: 'joined', joinedRound: next.round });
  // A host never confirmed on B is still refused.
  expect(() => f.write(tx => ingestInterventionReport(f.db, tx, f.budget, resumed, f.frame.tree,
    report('stranger', { ...session, driverLaunchId: 'host-3' })))).toThrow('Wrong provider session');
});

it('posts window readings and limit alerts on an adopted round that held nothing (review r2 #3, #6.4)', () => {
  const f = ended();
  const window = { kind: 'accountWindow' as const, scopeId: f.frame.permit.binding.accountRef, windowId: 'w' };
  f.write(tx => put(tx, { domain: 'budget.limit', id: ledgerId(window) }, { scope: window, limit: 10_000 }));
  // Out of ordinary usage: the turn is recorded with nothing held.
  f.write(tx => put(tx, { domain: 'occupancy.accountStatus', id: window.scopeId }, { accountRef: window.scopeId,
    state: 'exhausted', ordinaryUsageAllowed: false, sourceRef: 'probe', observedAtMs: 1 }));
  f.turn('started');
  const plan = f.adopt();
  if (typeof plan !== 'object') throw Error('No adoption');
  expect((f.row('budget.reservation', plan.intent.intentId) as { windows: object[] }).windows).toEqual([expect.objectContaining({ reservedBps: 0 })]);
  const { target, frame } = openAdopted(f, plan.intent);
  // Claude's rate_limit_event reaches the engine as the round's window reading.
  f.report({ kind: 'driver.terminal', target, header: header('end-W'), state: 'completed', sourceRef: 'end-W', finalText: '总结',
    reading: { consumptionId: frame.permit.consumptionId, sourceId: 'use-W', model: 'base', tokens: { input: 2, output: 1 },
      accountWindows: [{ accountRef: window.scopeId, windowId: 'w', usedBps: 8_500, basis: { kind: 'reported', sourceRef: 'rate-limit', observedAtMs: 1 } }],
      basis: { kind: 'reported', sourceRef: 'meter-W', observedAtMs: 1 } } });
  expect(f.row('budget.ledger', ledgerId(window))).toMatchObject({ used: 8_500, reserved: 0 });
  const alerts = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='budget.alert'").all()
    .map(row => JSON.parse(String(row.value_json)));
  expect(alerts).toEqual([expect.objectContaining({ itemId: JSON.stringify(['budget.threshold', ledgerId(window), 1, 0, 80]),
    body: 'Agent 的额度已用到 80%。', sourceRole: editor })]);
});
