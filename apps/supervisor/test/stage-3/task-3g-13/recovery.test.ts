import { expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { worldTransactions } from '@rawdesk/sqlite-store/writer';

type Writer = ReturnType<typeof worldTransactions>;
type Transaction = Parameters<Parameters<Writer['commit']>[2]>[0];
const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
const [{ fixture, world, editor, owner, host }, { running }, { roundWriterActions },
  { worldCommit }, { put }, { beginRoundReconnect, confirmRoundReconnect }, { execute }, { reconcileAction },
  { opened, route, execution }, windowFixture, reserveAPI] = await Promise.all([
  'apps/engine/test/stage-2/task-4/fixture.ts', 'apps/engine/test/stage-2/task-11/fixture.ts',
  'apps/engine/src/execution/reconnect-actions.ts', 'apps/engine/src/runtime/writer-commands.ts',
  'apps/engine/src/execution/wake.ts', 'apps/engine/src/execution/dispatch.ts',
  'packages/command-runtime/src/execute.ts', 'apps/engine/src/execution/provider-requests.ts',
  'apps/engine/test/stage-3/task-21/fixture.ts', 'packages/command-runtime/test/stage-2/task-32/fixture.ts',
  'packages/domains/budget/src/reserve.ts',
].map(load));

function actions(f: { db: DatabaseSync; writer: Writer }, launch: string, liveControls = new Map()) {
  return roundWriterActions({ db: f.db, commit: worldCommit(f.writer, world, owner),
    identity: { world, engineLaunchId: launch }, liveControls, committed: { postMessage() {} }, schedule() {} });
}
function worldMoney(f: { db: DatabaseSync }) {
  return f.db.prepare("SELECT value_json->>'$.used' AS used, value_json->>'$.reserved' AS reserved FROM current_rows WHERE domain='budget.ledger' AND value_json->>'$.scope.kind'='world'").get();
}

it('a negative observation taken at generation 2 cannot charge generation 3', async () => {
  const f = running();
  const { round, frame: { permit, tree } } = f;
  const id = round.attemptId;
  const controls = new Map([[round.role.roleId, { attemptId: id }]]);
  const writer = actions(f, 'replacement', controls);
  const first = writer.beginReconnect({ attemptId: id });
  const staleReply = { observation: first.observation, reason: 'original generation 2 inventory failure' };
  const current = f.write((tx: Transaction) => beginRoundReconnect(tx, id, 'replacement')).request;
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
  const f = running(false);
  const { frame: { header, tree, permit }, round } = f;
  const id = round.attemptId;
  const link = { local: host, peer: host, engineLaunchId: header.engineLaunchId, connectionGeneration: header.connectionGeneration };
  return load('apps/engine/src/execution/dispatch.ts').then(({ confirmTree }) => {
    f.write((tx: Transaction) => confirmTree(tx, id, link, { kind: 'tree.identity', tree, header, challenge: 'nonce',
      bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } }));
    f.openV2();
    const reject = { kind: 'driver.openRejected', header, permitId: permit.permitId, attemptId: id, dispatch: 'notSent',
      error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: header.requestId } };
    const before = f.row('occupancy.attempt', id);
    expect(before).toMatchObject({ state: 'inRound', inputState: 'possiblySent' });
    const controls = new Map([[round.role.roleId, { attemptId: id }]]);
    const writer = actions(f, 'engine', controls);
    const deliver = () => writer.report({ tree, link, attemptId: id, report: reject });
    const ack = deliver();
    const after = f.row('budget.reservation', permit.intentId);
    expect(controls.has(round.role.roleId)).toBe(false);
    expect(deliver()).toEqual(ack);
    expect({ ack: ack?.kind, reservation: after.state }).toEqual({ ack: 'driver.reportAck', reservation: 'released' });
  });
});
