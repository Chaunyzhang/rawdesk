import { expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { worldTransactions } from '@rawdesk/sqlite-store/writer';

type Writer = ReturnType<typeof worldTransactions>;
type Transaction = Parameters<Parameters<Writer['commit']>[2]>[0];
const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
const [{ fixture, world, editor, owner, host }, { running }, { roundWriterActions },
  { worldCommit }, { put, nextMail }, { confirmTree, confirmRoundReconnect }, { execute }, { reconcileAction },
  { opened, route, execution }, windowFixture, reserveAPI, { roundReportMessages }, { releaseUnsentAttempt }] = await Promise.all([
  'apps/engine/test/stage-2/task-4/fixture.ts', 'apps/engine/test/stage-2/task-11/fixture.ts',
  'apps/engine/src/execution/reconnect-actions.ts', 'apps/engine/src/runtime/writer-commands.ts',
  'apps/engine/src/execution/wake.ts', 'apps/engine/src/execution/dispatch.ts',
  'packages/command-runtime/src/execute.ts', 'apps/engine/src/execution/provider-requests.ts',
  'apps/engine/test/stage-3/task-21/fixture.ts', 'packages/command-runtime/test/stage-2/task-32/fixture.ts',
  'packages/domains/budget/src/reserve.ts', 'apps/engine/src/execution/round-messages.ts', 'packages/domains/occupancy/src/attempt.ts',
].map(load));

function actions(f: { db: DatabaseSync; writer: Writer }, launch: string, liveControls = new Map()) {
  return roundWriterActions({ db: f.db, commit: worldCommit(f.writer, world, owner),
    identity: { world, engineLaunchId: launch }, liveControls, committed: { postMessage() {} }, schedule() {} });
}
function worldMoney(f: { db: DatabaseSync }) {
  return f.db.prepare("SELECT value_json->>'$.used' AS used, value_json->>'$.reserved' AS reserved FROM current_rows WHERE domain='budget.ledger' AND value_json->>'$.scope.kind'='world'").get();
}

function confirmedUnsentOpen() {
  const f = running(false), { header, tree, permit } = f.frame;
  const attemptId = f.round.attemptId;
  const link = { local: host, peer: host, engineLaunchId: header.engineLaunchId, connectionGeneration: header.connectionGeneration };
  f.write((tx: Transaction) => confirmTree(tx, attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce',
    bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
    agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
    proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } }));
  const rejection = { kind: 'driver.openRejected', header, dispatch: 'notSent', attemptId, permitId: permit.permitId,
    error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: header.requestId } };
  return { f, link, rejection };
}

it('a local open rejection finishes the socket and schedules its original queued letter after commit', async () => {
  const { f, link, rejection } = confirmedUnsentOpen(), { round, frame: { header, permit } } = f;
  const controls = { attemptId: round.attemptId, closePermissions: vi.fn() };
  const liveControls = new Map([[round.role.roleId, controls]]);
  const schedule = vi.fn(() => f.write((tx: Transaction) => nextMail(f.db, tx, round.role)?.first.messageId));
  const ctx = { frame: f.frame, intent: f.intent, db: f.db, budget: f.budget, role: round.role, terminalHandled: false,
    state: { relinquished: false }, handshaken: false, challenge: f.row('execution.send', round.attemptId).challenge,
    link, commit: worldCommit(f.writer, world, owner), committed: { postMessage() {} }, liveControls, controls, schedule };
  const send = (params: object) => roundReportMessages.report(ctx, { method: 'report', id: 'local', params });
  await send({ kind: 'driver.checkpoint', tree: f.frame.tree, header, challenge: ctx.challenge.challenge,
    driverLaunchId: f.session.driverLaunchId, positions: [], capabilities: { permissionReply: false, formReply: false, interrupt: false,
      intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false } });
  f.openV2();
  await expect(send({ ...rejection, permitId: 'other' })).rejects.toThrow();
  expect(ctx.terminalHandled).toBe(false);
  expect(schedule).not.toHaveBeenCalled();
  const ack = await send(rejection);
  expect(ack).toMatchObject({ id: 'local', result: { kind: 'driver.reportAck' } });
  expect(f.row('budget.reservation', permit.intentId).state).toBe('released');
  expect(ctx.terminalHandled).toBe(true);
  expect(liveControls.has(round.role.roleId)).toBe(false);
  expect(controls.closePermissions).toHaveBeenCalledOnce();
  expect(schedule.mock.results.map(call => call.value)).toEqual(['start']);
  const next = { attemptId: 'next', closePermissions: vi.fn() };
  liveControls.set(round.role.roleId, next);
  expect(await send(rejection)).toEqual(ack);
  expect(liveControls.get(round.role.roleId)).toBe(next);
  expect(schedule).toHaveBeenCalledOnce();
});

it('only an original openRejected notSent can release an inRound attempt', () => {
  const { f, rejection } = confirmedUnsentOpen(), { round } = f;
  f.openV2();
  const release = (report: object) => f.write((tx: Transaction) => tx.apply(releaseUnsentAttempt(tx, round, report)));
  for (const wrong of [{ kind: 'driver.controlResponse' }, { dispatch: 'possiblySent' }, { attemptId: 'other' }]) {
    expect(() => release({ ...rejection, ...wrong })).toThrow();
    expect(f.row('occupancy.attempt', round.attemptId).state).toBe('inRound');
  }
  release(rejection);
  expect(f.row('occupancy.attempt', round.attemptId).state).toBe('released');
});

it('a successor writer applies a loss registered by its predecessor on the same connection', () => {
  const f = running(), { round, frame: { header, tree, permit } } = f;
  const previous = actions(f, header.engineLaunchId);
  const observation = previous.registerHostObservation({ round, tree, connectionGeneration: 1, engineLaunchId: header.engineLaunchId });
  expect(observation).toMatchObject({ originalId: round.attemptId, generation: 1 });
  const successor = actions(f, 'successor');
  expect(successor.markUnconfirmed({ observation, reason: 'host exited across handoff' })).toEqual({ outcome: 'applied' });
  // Only records hostLost synchronously; engine stops the process tree asynchronously before handing over.
  expect(f.row('occupancy.attempt', round.attemptId).state).toBe('needsReconciliation');
  expect(f.row('execution.reconnect', round.attemptId).hostLost).toBe(true);
  expect(f.row('budget.reservation', permit.intentId).state).toBe('settled');
  expect(worldMoney(f)).toEqual({ used: 20, reserved: 0 });
});

it('a negative observation taken at generation 2 cannot charge generation 3', async () => {
  const f = running();
  const { round, frame: { permit, tree } } = f;
  const id = round.attemptId;
  const controls = new Map([[round.role.roleId, { attemptId: id }]]);
  const writer = actions(f, 'replacement', controls);
  const prior = actions(f, 'prior');
  const first = prior.beginReconnect({ attemptId: id });
  const observation = prior.registerHostObservation({ round, tree, connectionGeneration: 2, engineLaunchId: 'prior' });
  expect(observation).toEqual(first.observation);
  const staleReply = { observation, reason: 'original generation 2 inventory failure' };
  const current = writer.beginReconnect({ attemptId: id, observation }).request;
  const link = { local: host, peer: host, engineLaunchId: 'replacement', connectionGeneration: current.header.connectionGeneration };
  const identity = { ...f.row('execution.send', id).identity, header: current.header, challenge: current.challenge, activeRound: round };
  f.write((tx: Transaction) => confirmRoundReconnect(tx, id, link, identity, { kind: 'driver.checkpoint', tree,
    header: current.header, challenge: current.challenge, driverLaunchId: f.session.driverLaunchId, positions: [],
    capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
    liveRound: { consumptionId: permit.consumptionId, target: f.target, pendingRequests: [] } }));
  const snapshot = () => ({ attempt: f.row('occupancy.attempt', id).state, hostLost: !!f.row('execution.reconnect', id).hostLost,
    budget: f.row('budget.reservation', permit.intentId).state, money: worldMoney(f), control: controls.has(round.role.roleId) });
  const before = snapshot();
  expect(await writer.markUnconfirmed(JSON.parse(JSON.stringify(staleReply)))).toEqual({ outcome: 'stale' });
  const after = snapshot();
  expect(await writer.markUnconfirmed(staleReply)).toEqual({ outcome: 'stale' });
  expect(before).toMatchObject({ attempt: 'inRound', budget: 'reserved', money: { used: 0, reserved: 20 } });
  expect(after).toEqual(before);
  expect(snapshot()).toEqual(before);
});

it('an authenticated original notSent receipt after abandonment corrects the original charge', async () => {
  const f = fixture();
  try {
    const { round, permit, launch } = opened(f);
    const writer = actions(f, 'writer');
    const peer = route(1, 'writer', permit.binding.accountRef);
    const { header } = launch;
    const report = { kind: 'driver.openRejected', attemptId: round.attemptId, permitId: permit.permitId, dispatch: 'notSent',
      header: { ...header, sender: execution, receiver: host },
      error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: header.requestId } };
    f.write((tx: Transaction) => put(tx, { domain: 'devices.observation', id: JSON.stringify([execution.deviceId, execution.instanceId]) },
      { state: 'offline', connectionGeneration: 1, trustVersion: 1 }));
    expect(execute(f.writer, { method: 'actions.reconcile', target: editor, protocolMajor: 1, commandId: 'boss-abandon',
      params: { round, originalRequestId: permit.intentId, disposition: 'abandon' } }, owner, reconcileAction(f.db))).toMatchObject({ result: { state: 'abandoned' } });
    const amount = () => ({
      money: worldMoney(f), permitUses: Number(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.permitUse' AND id=?").get(permit.permitId).n),
      postings: f.db.prepare("SELECT value_json->>'$.amount' AS amount FROM current_rows WHERE domain='budget.posting' AND value_json->>'$.scope.kind'='world' ORDER BY commit_sequence").all().map((p: { amount: number }) => p.amount),
    });
    const before = amount();
    for (const changed of [{ permitId: 'another-permit' }, { attemptId: 'another-attempt' }, { dispatch: 'possiblySent' },
      { header: { ...report.header, requestId: 'another-open' } }, { header: { ...report.header, connectionGeneration: 9 } }]) {
      expect(() => writer.peerRound({ method: 'report', peer, launch, params: { ...report, ...changed } })).toThrow();
    }
    expect(amount()).toEqual(before);
    const send = () => writer.peerRound({ method: 'report', peer, launch, params: report });
    const ack = await send();
    const after = amount();
    expect(await send()).toEqual(ack);
    expect(ack.kind).toBe('driver.reportAck');
    expect(f.write((tx: Transaction) => tx.readRow({ domain: 'execution.peerReceipt', id: round.attemptId })?.value))
      .toMatchObject({ state: 'rejected', requestId: permit.intentId });
    expect(before).toMatchObject({ money: { used: 20, reserved: 0 }, permitUses: 1, postings: [20] });
    expect(after).toMatchObject({ money: { used: 0, reserved: 0 }, permitUses: 1, postings: [20, -20] });
    expect(amount()).toEqual(after);
  } finally { f.db.close(); }
});

it('releasing an old reservation clears its own remaining basis points', () => {
  const f = windowFixture.fixture();
  const { device, world, basis } = windowFixture;
  const accountRef = 'g13-window';
  const key = { kind: 'accountWindow', scopeId: accountRef, windowId: 'short' };
  try {
    const admit = (id: string, reservedBps: number, usedBps: number, observedAtMs: number) => f.write((tx: Transaction) => {
      const binding = { round: { role: { ...world, roleId: id }, occupancyGeneration: 1, sessionId: 's/' + id, attemptId: id, roundId: id },
        scope: 'node', worldId: world.worldId, scopeId: 'books', execution: device, accountRef, accountConfigVersion: '1', accountWindowIds: ['short'],
        model: 'new', driverVersion: '1', settingsVersion: '1', relationVersion: 1, ruleVersion: 0, grantVersion: 0 };
      const result = reserveAPI.reserve(tx, { intentId: id, binding, currency: 'USD', estimatedMicros: 0, windows: [{ windowId: 'short', reservedBps }], basis },
        { vendor: 'codex', authMode: 'subscription', status: { accountRef, state: 'available', windows: [{ accountRef, windowId: 'short', usedBps, basis: { ...basis, observedAtMs } }] } });
      if (!result.admitted) throw Error('Expected admission');
      tx.apply(result.changes);
      return result.permit;
    });
    const old = admit('old', 500, 8500, 200);
    admit('new', 1200, 100, 300);
    const snapshot = () => { const { windowCycle, used, reserved, notified } = f.balance(key); return { windowCycle, used, reserved, notified: notified ?? null }; };
    const before = snapshot();
    f.write((tx: Transaction) => tx.apply(reserveAPI.releaseUnsentPermit(tx, old, { interruptCommandId: 'unsent-old' })));
    const value = f.write((tx: Transaction) => tx.readRow({ domain: 'budget.reservation', id: old.intentId })!.value);
    const window = value.windows[0];
    const effectiveRemaining = window.remainingBps ?? window.reservedBps;
    expect(before).toEqual({ windowCycle: 1, used: 100, reserved: 1200, notified: null });
    expect(snapshot()).toEqual(before);
    expect(effectiveRemaining).toBe(0);
  } finally { f.db.close(); }
});

it('opened runtime with unaccepted input releases on a trusted original rejection', () => {
  const { f, link, rejection } = confirmedUnsentOpen(), { frame: { tree, permit }, round } = f;
  const id = round.attemptId;
  f.openV2();
  const before = f.row('occupancy.attempt', id);
  expect(before).toMatchObject({ state: 'inRound', inputState: 'possiblySent' });
  const controls = new Map([[round.role.roleId, { attemptId: id }]]);
  const writer = actions(f, 'engine', controls);
  const deliver = () => writer.report({ tree, link, attemptId: id, report: rejection });
  const ack = deliver();
  const after = f.row('budget.reservation', permit.intentId);
  expect(controls.has(round.role.roleId)).toBe(false);
  expect(deliver()).toEqual(ack);
  expect({ ack: ack?.kind, reservation: after.state }).toEqual({ ack: 'driver.reportAck', reservation: 'released' });
});
