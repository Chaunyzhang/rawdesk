import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { commandForPeer, openRoundDigest, operations as harnessOperations, reportForPeer, type ExecutionFrame, type LiveExecution } from '@rawdesk/contracts/harness';
import type { CommandCapabilities, DriverCheckpoint, LiveRound, RoundOpenedV2, RoundPermit } from '@rawdesk/contracts/driver';
import { driverHandshakeAck, harnessHandshakeAck, hostCommandVersions, InvalidDriverReport } from '../../../src/execution/ingest.js';
import { interventionAssembly, interventionMailHandler, interruptHandler, interruptUnconfirmed, mailNotSent, mailUnconfirmed, recordMailSend,
  takeHarnessInterrupt, takeHarnessMail } from '../../../src/execution/intervene.js';
import { takePermissionReply } from '../../../src/execution/provider-requests.js';
import { inputRef, deliveryRef, put } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/server.js';
import { ceo, company, editor, host, owner, repo } from '../task-4/fixture.js';
import { header, link, running, scope } from './fixture.js';

// A local vendor peer accepts mail while its original operation awaits a separate finish signal.
function waitingVendor(dir: string, scenario: string) {
  const child = spawn(process.execPath, ['-e', `
    let state = process.argv[1];
    let batch;
    process.on('message', message => {
      if (message.kind === 'intervene') batch = message.id;
      if (message.kind === 'finish') state = 'finished';
      process.send({ kind: message.kind, id: batch, state });
    });
  `, scenario], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: dir, USERPROFILE: dir,
      HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, PATH: dirname(process.execPath) } });
  const closed = once(child, 'exit');
  return {
    receive: () => Promise.race([once(child, 'message').then(([message]) => message),
      closed.then(() => { throw Error('Vendor exited before sending its receipt'); })]),
    send: (kind: string, id?: string) => new Promise<void>((ok, fail) =>
      child.send({ kind, id }, err => err ? fail(err) : ok())),
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}

it.each(['long tool', 'pending approval'])('commits the host receipt on the original attempt during a %s', async scenario => {
  const f = running();
  const { frame, intent, round, session, target, permission, action } = f;
  const tool = { kind: 'toolCall' as const, toolCallId: 'tool' };
  if (scenario === 'long tool') f.report({ kind: 'driver.activity', header: header('tool-start'), target,
    activity: tool, sourceRef: 'tool-start', body: 'working' });
  else {
    f.report(permission);
    f.write(tx => {
      put(tx, { domain: 'approvals.rules', id: 'company' }, { version: 1, rules: [{ ruleId: 'rule', operation: action.binding.operation }] });
      expect(takePermissionReply(tx, link, session, permission, action, undefined, 'waiting', 1000)).toBeUndefined();
    });
    expect(f.row('approvals.approval', 'approval/' + action.binding.actionId)?.state).toBe('pending');
  }

  // The trusted host and its checkpoint are real. The vendor encoder observes the write
  // while the tool is outstanding; its receipt alone cannot advance the mailbox cursor.
  const dir = await mkdtemp(join(tmpdir(), 'rd-original-request-'));
  let peer: ReturnType<typeof waitingVendor> | undefined;
  try {
    const vendor = peer = waitingVendor(dir, scenario);
    // Load the peer application at runtime, the same way a separately built host joins the engine.
    const hostModule = (file: string) => import(new URL('../../../../driver-host/src/' + file + '.ts', import.meta.url).href);
    const { CheckpointFile } = await hostModule('checkpoint');
    const { EngineLink } = await hostModule('engine-link');
    const { HostedSessions } = await hostModule('sessions');
    const store = await CheckpointFile.load(join(dir, 'checkpoint'), frame.tree, 1, target.vendorSessionId);
    const engine = new EngineLink(store, session.driverLaunchId, async () => ({ ...host, engineLaunchId: 'engine' }), () => true);
    const authority = new Map<string, LiveExecution>();
    const writes: string[] = [];
    const endpoint = await new HostedSessions('test', '1', session.driverLaunchId).bind(store, {
      execution: host, role: editor, sessionId: round.sessionId, occupancyGeneration: round.occupancyGeneration,
      vendorInstanceId: session.vendorInstanceId, driverId: 'test', driverVersion: '1' }, 1, {
      engine, occurrenceInputs: false, io: (work: () => Promise<unknown>) => work(), releaseAtSafePoint: async () => {},
      prepareOpen: async () => { throw new Error('The original attempt is already open'); },
      encoders: { async intervene(command: ExecutionFrame) {
        expect(command.target).toEqual(target);
        expect(command.intent).toMatchObject({ kind: 'intervene', inputs: [{ messageId: 'owner-now' }] });
        await vendor.send('intervene', command.header.requestId);
        writes.push(command.header.requestId);
        return { state: 'possiblySent', sourceRef: 'host/write/' + command.header.requestId };
      } },
    }, { execution: (id: string) => authority.get(id), issuedOpen: async () => undefined, consumePermit: async () => 'alreadyUsed' });
    await store.update((state: { admission?: {requestId: string; permit: RoundPermit<'wire'>; digest: string; receipt: {state: string; sourceRef: string}}; protocolRound?: LiveRound }) => {
      state.admission = { requestId: intent.intentId, permit: frame.permit, digest: openRoundDigest(frame),
        receipt: { state: 'possiblySent', sourceRef: intent.intentId } };
      state.protocolRound = { target, consumptionId: frame.permit.consumptionId,
        pendingRequests: scenario === 'pending approval' ? [{ vendorRequestId: permission.vendorRequestId, toolCallId: permission.toolCallId,
          parameterDigest: permission.parameterDigest }] : [] };
    });
    let checkpoint: DriverCheckpoint | undefined;
    let versions: CommandCapabilities['commandVersions'] | undefined;
    const connection = { local: host, peer: host, engineLaunchId: 'engine', generation: 1,
      async deliver(report: DriverCheckpoint | CommandCapabilities) {
        if (report.kind === 'driver.checkpoint') {
          checkpoint = report;
          return harnessHandshakeAck;
        }
        versions = hostCommandVersions(link, checkpoint!, report);
        expect(() => hostCommandVersions(link, checkpoint!, { ...report, driverLaunchId: 'other' })).toThrow(InvalidDriverReport);
      } };
    await endpoint.handshake(connection, { kind: 'driver.handshake', tree: frame.tree, challenge: 'check', header: header('connect') });
    expect(versions).toEqual({ 'harness.execute': 1, 'harness.intervene': 1 });
    f.post(scope, 'owner-now', repo, editor);
    const send = f.write(tx => takeHarnessMail(f.db, tx, round, link, 'inRound'))!;
    expect(commandForPeer(send, versions)).toMatchObject({ state: 'ready' });
    authority.set(send.header.requestId, send);
    const acceptance = vendor.receive();
    const receipt = await endpoint.execute(connection, send);
    expect(() => f.write(tx => recordMailSend(tx, { ...send, header: { ...send.header, connectionGeneration: 2 } }, receipt))).toThrow();
    f.write(tx => recordMailSend(tx, send, receipt));
    const id = send.header.requestId;
    const perLetter = JSON.stringify(['owner-now', editor.roleId]);
    expect(writes).toEqual([id]);
    expect(store.snapshot().commands?.[0]?.receipt).toEqual(receipt);
    expect(f.row('execution.mailBatch', id)).toMatchObject({ target, messageIds: ['owner-now'], sendEvidence: receipt });
    expect(f.row('conversations.roundDelivery', perLetter)).toMatchObject({ state: 'dispatching', round });
    expect(f.row('occupancy.attempt', round.attemptId)?.terminalSourceId).toBeUndefined();
    if (scenario === 'pending approval') expect(f.row('approvals.approval', 'approval/' + action.binding.actionId)?.state).toBe('pending');
    expect(await acceptance).toEqual({ kind: 'intervene', id, state: scenario });
    f.report({ kind: 'driver.accepted', header: header('accepted'), target, vendorRequestId: id, messageIds: ['owner-now'], evidenceRef: 'vendor/accept' });
    expect(f.row('conversations.roundDelivery', perLetter)).toMatchObject({ state: 'vendorAccepted', evidenceRef: 'vendor/accept' });
    expect(f.row('conversations.consumePosition', editor.roleId)?.throughSequence).toBeLessThan(Number(f.row('conversations.message', 'owner-now')?.commitSequence));
    const completion = vendor.receive();
    await vendor.send('finish');
    expect(await completion).toEqual({ kind: 'finish', id, state: 'finished' });
    f.report({ kind: 'driver.toolResult', target, header: header('tool-result'), toolCallId: 'tool', body: 'done', sourceRef: 'raw/result' });
    f.report({ kind: 'driver.consumed', header: header('consumed'), target, vendorRequestId: id, messageIds: ['owner-now'], evidenceRef: 'vendor/consume' });
    expect(f.row('conversations.roundDelivery', perLetter)).toMatchObject({ state: 'consumed', round });
    expect(f.check(id)).toMatchObject({ result: { state: 'confirmed', sourceRef: 'vendor/consume' } });
    endpoint.disconnect(connection);
  } finally {
    try { await peer?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  }
}, 30_000);

it('returns only proven unwritten mail to the mailbox and keeps uncertain or rejected mail on its original batch', () => {
  const f = running();
  const send = (id: string) => {
    f.post(scope, id, repo, editor);
    return f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))!;
  };
  const unwritten = send('unwritten');
  const unknown = send('uncertain');
  const refused = send('refused');
  f.write(tx => mailNotSent(tx, unwritten.header.requestId));
  f.write(tx => recordMailSend(tx, unknown, { state: 'possiblySent', sourceRef: 'wire' }));
  expect(() => f.write(tx => recordMailSend(tx, unknown, { state: 'notSent', sourceRef: 'late' }))).toThrow('Conflicting mail send receipt');
  expect(() => f.write(tx => mailNotSent(tx, unknown.header.requestId))).toThrow('Conflicting mail send receipt');
  f.write(tx => mailUnconfirmed(tx, unknown.header.requestId));
  f.report({ kind: 'driver.vendorReply', target: f.target, header: header('refused'), outcome: 'rejected',
    vendorRequestId: refused.header.requestId, sourceRef: 'vendor/rejected' });
  const bound = (id: string) => f.write(tx => tx.readRow(inputRef(deliveryRef(id, editor.roleId)))!.value.attemptId);
  expect(bound('unwritten')).toBeNull();
  expect(bound('uncertain')).toBe(f.round.attemptId);
  expect(bound('refused')).toBe(f.round.attemptId);
  f.write(tx => mailNotSent(tx, refused.header.requestId));
  expect(bound('refused')).toBe(f.round.attemptId);
  expect(f.row('conversations.roundDelivery', JSON.stringify(['refused', editor.roleId]))).toMatchObject({ state: 'needsReconciliation', evidenceRef: 'vendor/rejected' });
  expect(f.check(unwritten.header.requestId)).toMatchObject({ result: { state: 'notApplied' } });
  expect(f.check(refused.header.requestId)).toMatchObject({ result: { state: 'unknown', sourceRef: 'vendor/rejected' } });
  expect(() => f.report({ kind: 'driver.consumed', target: f.target, header: header('wrong'), evidenceRef: 'wrong',
    vendorRequestId: refused.header.requestId, messageIds: ['uncertain'] })).toThrow();
  f.report({ kind: 'driver.terminal', header: header('end'), target: f.target, state: 'completed', sourceRef: 'end' });
  expect(f.open(editor, scope, repo).intent.messageIds).toEqual(['unwritten']);
  expect(f.row('execution.mailBatch', unknown.header.requestId)).toMatchObject({ target: f.target });
});

it('claims one interrupt after the original cancelReady and reads its reply and terminal by attempt', async () => {
  const f = running();
  const stop = (id: string) => execute(f.writer, { protocolMajor: 1, method: 'occupancy.interrupt', commandId: id,
    target: editor, params: { round: f.round } }, owner, interruptHandler);
  const take = () => f.write(tx => takeHarnessInterrupt(tx, f.round, link));
  expect(stop('stop')).toMatchObject({ result: { cancelState: 'awaitingReady' } });
  expect(take()).toBeUndefined();
  f.report({ kind: 'driver.cancelReady', header: header('ready'), target: f.target, evidenceRef: 'ready' });
  const cancel = take()!;
  expect(cancel).toMatchObject({ target: f.target, originalRequestId: f.intent.intentId, header: { requestId: 'stop' }, intent: { kind: 'interrupt' } });
  expect(stop('alias')).toMatchObject({ result: { cancelState: 'sent' } });
  for (const wrong of [{ ...cancel, intent: { kind: 'formReply' as const, answers: [] } },
    { ...cancel, target: { ...cancel.target, vendorSessionId: 'other' } },
    { ...cancel, header: header('wrong') }]) {
    expect(() => f.write(tx => interruptUnconfirmed(tx, wrong))).toThrow('Unknown interrupt request');
  }
  f.write(tx => interruptUnconfirmed(tx, cancel));
  expect(f.row('occupancy.interrupt', f.round.attemptId)?.cancelState).toBe('unconfirmed');
  expect(take()).toBeUndefined();
  f.report({ kind: 'driver.vendorReply', header: header('uncertain-cancel'), target: f.target, vendorRequestId: 'stop',
    outcome: 'disconnected', sourceRef: 'transport/disconnected' });
  expect(f.check('stop')).toMatchObject({ result: { state: 'unknown', sourceRef: 'transport/disconnected' } });
  f.report({ kind: 'driver.vendorReply', header: header('reply'), target: f.target, vendorRequestId: 'stop', outcome: 'acknowledged', sourceRef: 'ack' });
  f.report({ kind: 'driver.terminal', header: header('end'), target: f.target, state: 'interrupted', sourceRef: 'end' });
  expect(f.check('alias')).toMatchObject({ result: { state: 'confirmed', sourceRef: 'ack' } });
  const query = { protocolMajor: 1, method: 'occupancy.interruptStatus', commandId: 'read', target: editor, params: { attemptId: f.round.attemptId } };
  expect(interventionAssembly.groups![0]!.validate(query)).toBe(true);
  const stream = interventionAssembly.readers![query.method]!(query, { caller: owner, signal: AbortSignal.timeout(10000),
    company: () => ({ changed: new AbortController().signal, read: async () => ({ events: [], watermark: 1,
      rows: [{ ref: { domain: 'occupancy.interrupt', id: f.round.attemptId },
        row: { version: 1, value: f.row('occupancy.interrupt', f.round.attemptId)! }, commitSequence: 1 }] }) }) });
  expect((await stream[Symbol.asyncIterator]().next()).value).toMatchObject({ round: f.round, commandId: 'stop',
    cancelState: 'vendorAcknowledged', replyRef: 'ack', terminal: { state: 'interrupted', sourceRef: 'end' } });
  expect(driverHandshakeAck.reportVersions?.['driver.roundOpenedV2']).toBeUndefined();
});

it('sends the owner first and advances only the letters named by each vendor receipt', () => {
  const f = running();
  const mail = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), company)('conversation.send'));
  const colleague = execute(f.writer, { protocolMajor: 1, method: 'conversation.send', commandId: 'colleague', target: company,
    params: { ...scope, conversationId: 'other', recipients: [editor], messageId: 'colleague', body: 'review', workspace: repo } },
    { ...owner, principal: 'role', subjectId: ceo.roleId }, mail);
  expect(colleague.status).toBe('received');
  f.post(scope, 'owner', repo, editor);
  const frame = f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))!;
  expect(frame.intent).toMatchObject({ inputs: [{ messageId: 'owner' }, { messageId: 'colleague' }] });
  f.report({ kind: 'driver.consumed', header: header('first'), target: f.target, vendorRequestId: frame.header.requestId,
    messageIds: ['owner'], evidenceRef: 'vendor/owner' });
  expect(f.row('conversations.roundDelivery', JSON.stringify(['colleague', editor.roleId]))?.state).toBe('dispatching');
  expect(f.row('conversations.consumePosition', editor.roleId)?.throughSequence).toBeLessThan(Number(f.row('conversations.message', 'colleague')?.commitSequence));
  f.report({ kind: 'driver.consumed', header: header('second'), target: f.target, vendorRequestId: frame.header.requestId,
    messageIds: ['colleague'], evidenceRef: 'vendor/colleague' });
  expect(f.row('conversations.consumePosition', editor.roleId)?.throughSequence).toBe(f.row('conversations.message', 'owner')?.commitSequence);
});

it('replays a downgraded open and the negotiated richer evidence under their original, distinct receipts', () => {
  const f = running(false);
  f.accept(f.frame);
  const { binding } = f.frame.permit;
  const raw: RoundOpenedV2 = { kind: 'driver.roundOpenedV2', header: f.frame.header, openRequestId: f.intent.intentId,
    session: f.session, target: f.target, sourceRef: 'host/open', workspaceIdentity: { workspace: repo, volumeId: 'volume', fileId: repo.relativePath },
    actualModel: binding.model, runtime: { driverId: 'fixture', platform: process.platform, authMode: 'subscription', execution: host,
      actualDriverVersion: binding.driverVersion, accountRef: binding.accountRef, accountConfigVersion: binding.accountConfigVersion, configurationDigest: 'cfg' },
    settings: { state: 'effective', settingsVersion: binding.settingsVersion, sourceRef: 'vendor/settings', firstEffectiveRound: f.round } };
  const old = reportForPeer(raw, driverHandshakeAck.reportVersions);
  const fresh = reportForPeer(raw, harnessHandshakeAck.reportVersions);
  if (old.state !== 'send' || old.report.kind !== 'driver.roundOpened' || fresh.state !== 'send' || fresh.report.kind !== 'driver.roundOpenedV2')
    throw Error('Missing negotiated open');
  expect(old.report.header.requestId).toBe(raw.openRequestId);
  expect(fresh.report.header.requestId).not.toBe(old.report.header.requestId);
  // Receipts predating this engine have no openInput lookup row.
  f.db.prepare("DELETE FROM current_rows WHERE domain='execution.openInput' AND id=?").run(f.round.attemptId);
  expect(f.check('input/' + f.round.attemptId)).toMatchObject({ result: { state: 'confirmed', sourceRef: 'echo/' + f.round.attemptId } });
  const oldSequence = f.report(old.report).commitSequence;
  const newSequence = f.report(fresh.report).commitSequence;
  expect(newSequence).toBeGreaterThan(oldSequence);
  expect(f.report(old.report).commitSequence).toBe(oldSequence);
  expect(f.report(fresh.report).commitSequence).toBe(newSequence);
});

it('exposes each shared operation once and keeps the legacy handshake compatible', () => {
  const shared = interventionAssembly.groups!.flatMap(group => Object.keys(group.operations)).filter(key => key in harnessOperations);
  expect(shared.sort()).toEqual(['actions.reconcile', 'occupancy.interruptStatus']);
  expect(driverHandshakeAck.reportVersions?.['driver.commandCapabilities']).toBeUndefined();
  expect(harnessHandshakeAck.reportVersions?.['driver.commandCapabilities']).toBe(1);
});

it('retains separate child requests when their source, child and event coincide', () => {
  const f = running();
  const child = { taskId: 'child', taskGeneration: 1 };
  for (const requestId of ['first', 'second']) {
    const report = { kind: 'driver.subagent' as const, session: f.session, header: header(requestId),
      target: f.target, child, sourceRef: 'raw/child', event: 'approvalPending' as const, requestId };
    const ack = f.report(report);
    expect(f.report(report)).toEqual(ack);
    expect(f.row('execution.providerRequest', JSON.stringify([f.round.attemptId, requestId]))?.child).toEqual(child);
  }
  expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='execution.finalEvidence' AND value_json ->> '$.originalRef'='raw/child'").all()).toHaveLength(2);
});
