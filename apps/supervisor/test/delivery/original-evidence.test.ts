import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { hostReconnect } from '../../src/host-reconnect.js';
import { publishRecord } from '../../src/inventory.js';
import { load, local, rows, type Transaction } from './world-round-fixture.js';

const [{ running, requested, decide, link }, { roundReportMessages }, { confirmTree }, { roundWriterActions }, { worldCommit },
  { takePermissionReply }] = await Promise.all(['apps/engine/test/stage-2/task-11/fixture.ts',
  'apps/engine/src/execution/round-messages.ts', 'apps/engine/src/execution/dispatch.ts',
  'apps/engine/src/execution/reconnect-actions.ts', 'apps/engine/src/runtime/writer-commands.ts',
  'apps/engine/src/execution/provider-requests.ts'].map(load));

function writerFor(f: ReturnType<typeof running>) {
  const identity = { world: local.world, engineLaunchId: 'replacement' };
  const commit = worldCommit(f.writer, local.world, local.owner);
  const writer = roundWriterActions({ identity, commit, db: f.db, liveControls: new Map(), committed: { postMessage() {} }, schedule() {} });
  return { identity, commit, writer };
}

it('the local guardian recovers a durable refusal for an abandoned original when the process is gone', async () => {
  const f = running(false), { writer, commit, identity } = writerFor(f);
  const root = await mkdtemp(join(tmpdir(), 'rd-g13-local-'));
  const { header, tree, permit } = f.frame, id = f.round.attemptId;
  const challenge = f.row('execution.send', id).challenge;
  try {
    const handshake = await roundReportMessages.report({ db: f.db, commit, intent: f.intent, frame: f.frame,
      link, challenge, state: { relinquished: false } }, { id: 'checkpoint', params: { kind: 'driver.checkpoint',
      tree, header: challenge.header, challenge: challenge.challenge, driverLaunchId: f.session.driverLaunchId, positions: [],
      capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false,
        accountProbe: false, accountIdentityAnchor: false } } });
    f.write((tx: Transaction) => confirmTree(tx, id, link, { kind: 'tree.identity', tree, header, challenge: challenge.challenge,
      bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } }));
    f.openV2();
    const wire = (value: unknown) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    const guardian = hostReconnect({ instanceRoot: root, versionRoot: root, sockets: root, local: local.host,
      writers: new Map([[local.world.worldId, identity]]), hosts: new Map(),
      writerCall: async (_writer: unknown, method: string, args: unknown) => wire(await writer[method](wire(args))) } as never);
    await guardian.reconnectHosts();
    expect(f.check(permit.intentId, 'abandon')).toMatchObject({ result: { state: 'abandoned' } });
    const charged = () => rows(f.db, 'budget.posting').filter(p => p.scope.kind === 'world').map(p => p.amount);
    expect(charged()).toEqual([20]);
    const file = join(root, 'trees', tree.launchId, 'driver.json');
    const saved = { tree, host: { driverLaunchId: f.session.driverLaunchId }, admission: { permit,
      digest: handshake.result.issued.parameterDigest, requestId: header.requestId, receipt: { state: 'notSent', sourceRef: header.requestId } } };
    await publishRecord(file, { ...saved, host: { driverLaunchId: 'other-host' } });
    await guardian.reconnectHosts();
    expect(charged()).toEqual([20]);
    await publishRecord(file, saved);
    await guardian.reconnectHosts();
    await guardian.reconnectHosts();
    expect(charged()).toEqual([20, -20]);
    expect(f.row('budget.reservation', permit.intentId)).toMatchObject({ permit, state: 'settled', netMicros: 0 });
    expect(f.row('occupancy.attempt', id).state).toBe('terminated');
    expect(rows(f.db, 'budget.permitUse')).toHaveLength(1);
    expect(rows(f.db, 'approvals.consumption')).toHaveLength(0);
    expect(f.check(permit.intentId)).toMatchObject({ result: { state: 'notApplied', sourceRef: header.requestId } });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('a consumed input stays queryable after collection and a conflicting refusal cannot undo its signed approval', async () => {
  const f = running(), { writer } = writerFor(f), { permit, tree, header } = f.frame;
  requested(f);
  decide(f, 'approve');
  const take = (commandId: string) => f.write((tx: Transaction) =>
    takePermissionReply(tx, link, f.session, f.permission, f.action, undefined, commandId, 1000));
  const use = take('allow-original').live.permission.consumption;
  expect(use).toMatchObject({ commandId: 'allow-original' });
  const batch = f.row('execution.openInput', f.round.attemptId);
  expect(batch.letters.start.state).toBe('consumed');
  const pair = JSON.stringify(['start', f.round.role.roleId]);
  const remove = f.db.prepare('DELETE FROM current_rows WHERE domain=? AND id=?');
  for (const domain of ['execution.mailInput', 'conversations.roundDelivery', 'conversations.delivery']) remove.run(domain, pair);
  remove.run('conversations.message', 'start');
  const reject = { kind: 'driver.openRejected', attemptId: f.round.attemptId, permitId: permit.permitId, dispatch: 'notSent', header,
    error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: header.requestId } };
  expect(() => writer.report({ attemptId: f.round.attemptId, tree, link, report: reject })).toThrow();
  expect(f.check(batch.vendorRequestId)).toMatchObject({ result: { state: 'confirmed', sourceRef: batch.letters.start.evidenceRef } });
  expect(take('repeat')).toBeUndefined();
  expect(rows(f.db, 'approvals.consumption')).toEqual([use]);
  expect(rows(f.db, 'budget.permitUse')).toHaveLength(1);
  expect(rows(f.db, 'budget.posting')).toEqual([]);
  expect(f.row('budget.reservation', permit.intentId).state).toBe('reserved');
  expect(f.row('conversations.message', 'start')).toBeUndefined();
});
