import type { BroadcastChannel } from 'node:worker_threads';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import { executeApprovalOwnerChange, readApprovalCard } from '@rawdesk/command-runtime/managed-action';
import { reconnectWorldPeer, trustRef } from '@rawdesk/privacy/device-trust';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { beginRoundReconnect, confirmRoundReconnect } from '../../src/execution/dispatch.js';
import { deviceWriter } from '../../src/runtime/device-routes.js';
import { takeNativePermissions, nativePermission } from '../../src/execution/provider-requests.js';
import { mailSchedule } from '../../src/execution/schedule.js';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';

import { expect, it, onTestFinished, vi } from 'vitest';
import { runWithTestCredentials } from '../../src/execution/peer-grants.js';
import { grantRef } from '@rawdesk/privacy/grant';
import type { ExecutionFrame } from '@rawdesk/contracts/harness';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { roundControls } from '../../src/execution/round-control.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { workCommands } from '../../src/execution/work-commands.js';
import { inboxFormReplies } from '../../src/execution/form-command.js';
import { peerRoundAction } from '../../src/execution/peer-round-actions.js';
import { ingestSubagentReport, sessionResources } from '../../src/execution/subagent-reports.js';
import { put, intentRef } from '../../src/execution/wake.js';
import * as transport from '../../src/execution/broker.js';
import { world, worldFile, worldReaders, createFinalReaders, editor, execution, fixture, host, link, opened, owner, route, scope } from '../support/remote-route.js';

function remoteRound() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const { round, tree, permit, budget, launch } = opened(f);
  const commit = worldCommit(f.writer, world, owner);
  const options = { launch: link.engineLaunchId, instance: host } as Parameters<typeof roundControls>[0]['options'];
  const peer = route(1, link.engineLaunchId, permit.binding.accountRef);
  const header = (requestId: string) => ({ ...launch.header, sender: execution, receiver: host, requestId });
  const session = { tree, driverLaunchId: 'fixture-driver', vendorInstanceId: 'vendor' };
  const target = { round, vendorSessionId: 'vendor', vendorConnectionGeneration: 1 };
  const runtime = { execution, authMode: 'subscription' as const, accountRef: permit.binding.accountRef,
    accountConfigVersion: permit.binding.accountConfigVersion, driverId: 'codex', platform: process.platform, configurationDigest: 'cfg',
    actualHostBuild: 'build', actualDriverVersion: '1', actualExecutableVersion: '1' };
  const report = (r: Parameters<typeof ingestInterventionReport>[5]) =>
    f.write(tx => ingestInterventionReport(f.db, tx, budget, link, tree, r));
  report({ kind: 'driver.roundOpenedV2', header: header('opened'), target, session, runtime, openRequestId: launch.header.requestId,
    sourceRef: 'raw/open', workspaceIdentity: { workspace: launch.workspace, volumeId: 'fixture', fileId: '.' } });
  const capabilities = (patch: Partial<import('@rawdesk/contracts/driver').DriverCapabilities> = {}) => ({
    permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false,
    accountProbe: false, accountIdentityAnchor: false, ...patch,
  });
  const commands = (patch: Partial<import('@rawdesk/contracts/driver').DriverCapabilities> = {}, generation = 1) => f.write(tx => put(tx,
    { domain: 'execution.hostCommands', id: tree.launchId }, { tree, driverLaunchId: session.driverLaunchId,
      link: { ...link, connectionGeneration: generation }, capabilities: capabilities(patch) }));
  const committed = { postMessage: vi.fn() } as unknown as BroadcastChannel;
  const broker = vi.spyOn(transport, 'broker');
  onTestFinished(() => broker.mockRestore());
  const liveControls = new Map();
  const deps = { options, world, db: f.db, writer: f.writer, commit, committed, liveControls, schedule() {},
    state: { active: true, closing: false, relinquished: false } };
  return { f, round, tree, target, header, runtime, launch, session, peer, report, commands, broker, deps, budget };
}

it('waits for the new capability handshake, sends on the remote tree and defers mail on an incapable driver', async () => {
  const { f, round, tree, peer, commands, broker, deps } = remoteRound();
  const controls = roundControls(deps)(round, tree, link, peer);
  deps.liveControls.set(editor.roleId, controls);
  const receipt = (id: string) => f.write(tx => tx.readRow({ domain: 'conversations.roundDelivery', id: JSON.stringify([id, editor.roleId]) })?.value);
  commands({ intervene: true }, 9);
  expect(f.post(scope, 'deferred', undefined, editor).status).toBe('received');
  await controls.drive();
  expect(receipt('deferred')?.state).toBe('queued');
  commands();
  await controls.drive();
  expect(receipt('deferred')?.state).toBe('nextRound');
  commands({ intervene: true });
  expect(f.post(scope, 'live', undefined, editor).status).toBe('received');
  broker.mockImplementation(async (_options, payload) => {
    expect(payload).toMatchObject({ peerExecution: { link: peer, tree, round, action: 'execute', frame: { intent: { kind: 'intervene' } } } });
    return { state: 'vendorAccepted', sourceRef: 'provider-ack' };
  });
  await controls.drive();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(broker).toHaveBeenCalledOnce();
  expect(receipt('live')).toMatchObject({ state: 'vendorAccepted', evidenceRef: 'provider-ack' });
});

it('sends the remote form and resolves only its selected credential while the original grant is live', async () => {
  const { f, round, session, target, peer, header, launch, commands, report, broker, deps } = remoteRound();
  commands({ formReply: true });
  const grant = grantRef({ scope: 'node', worldId: world.worldId, scopeId: 'a', execution, credentialRef: 'form-key' });
  f.write(tx => {
    put(tx, grant, { granted: true, resourceKind: 'credential' });
    put(tx, intentRef(round.attemptId), { ...tx.readRow(intentRef(round.attemptId))!.value, credentials: [['form-key', 1]] });
  });
  const key = createHash('sha256').update(JSON.stringify(['node', world.worldId, 'a', execution.deviceId, execution.instanceId, 'form-key'])).digest('hex');
  await runWithTestCredentials({ ['RAWDESK_CREDENTIAL_' + key]: 'fxa-test-secret' }, async () => {
    report({ kind: 'driver.formPending', header: header('form'), session, target, vendorRequestId: 'original-form',
      sourceRef: 'raw/form', parameterDigest: 'fields', fields: [{ kind: 'secret', fieldId: 'field', label: 'key' }] });
    const replies: unknown[] = [];
    broker.mockImplementation(async (_options, payload) => {
      const { peerExecution } = payload as { peerExecution: { frame: ExecutionFrame } };
      expect(peerExecution).toMatchObject({ tree: session.tree, round, action: 'execute', link: { execution, connectionGeneration: 1 } });
      const lookup = () => f.write(tx => peerRoundAction(tx, f.db, peer, launch, 'issuedIntervention',
        { id: { requestId: peerExecution.frame.header.requestId, credentialRef: 'form-key', resolveFormCredentials: true } }));
      replies.push(lookup());
      f.write(tx => put(tx, grant, { granted: false }));
      replies.push(lookup());
      return { state: 'vendorAccepted', sourceRef: 'form/provider' };
    });
    const form = inboxFormReplies(deps.options, world, f.db, f.writer, deps.commit, deps.committed);
    const itemId = JSON.stringify(['execution.formPending', JSON.stringify([round.attemptId, 'original-form'])]);
    const receipt = await form({ method: 'inbox.reply', protocolMajor: 1, target: world, commandId: 'reply',
      params: { itemId, kind: 'answer', causeKind: 'action', causeId: 'raw/form', body: JSON.stringify([{ fieldId: 'field', credentialRef: 'form-key' }]) } },
      owner, { decide() { throw Error('unexpected ordinary reply'); } });
    expect(receipt?.status).toBe('received');
    expect(replies).toMatchObject([{ credentials: [['form-key', 'fxa-test-secret']] }, undefined]);
    expect(f.db.prepare("SELECT id FROM current_rows WHERE instr(value_json,'fxa-test-secret')>0").get()).toBeUndefined();
  });
});

it('reads stop capability from the opened executor and leaves it unknown when measurement fails', async () => {
  const { f, round, runtime, session, broker, commands, deps } = remoteRound();
  commands();
  const root = mkdtempSync(join(tmpdir(), 'fxa-capabilities-'));
  const readers = createFinalReaders(new URL('../../target/src/main.js', import.meta.url));
  try {
    const options = { ...deps.options, endpoint: { ...deps.options.endpoint, instanceRoot: root, instanceId: host.instanceId } };
    const path = worldFile(options, world.worldId);
    mkdirSync(dirname(path), { recursive: true });
    f.db.prepare('VACUUM INTO ?').run(path);
    const method = 'occupancy.capabilities';
    const query = worldReaders(options, { localOwner: () => true } as never, readers)[method]!;
    async function read() {
      for await (const report of query({ protocolMajor: 1, method, commandId: 'read', target: editor, params: {} },
        { caller: owner, world: () => ({}), signal: new AbortController().signal } as never)) return report;
    }
    broker.mockRejectedValueOnce({ error: { code: 'ACCESS_DENIED' } });
    expect(await read()).toMatchObject({ subagents: { independentStop: { state: 'unknown' } } });
    expect(broker).toHaveBeenCalledWith(options, { peerExecution: expect.objectContaining({ action: 'childStopMeasurement',
      session, round, runtime, link: expect.objectContaining({ world, execution }) }) });
    broker.mockResolvedValueOnce({ feature: 'subagent.independentStop', state: 'supported', runtime, sourceRef: 'sample' });
    expect(await read()).toMatchObject({ subagents: { independentStop: { state: 'supported', sourceRef: 'sample' } } });
  } finally { await readers.closeFinalReaders(); rmSync(root, { recursive: true, force: true }); }
});

it('sends a child-only stop on the new connection when the original executor reconnects during measurement', async () => {
  const { f, round, tree, target, runtime, session, commands, header, budget, broker, deps, peer } = remoteRound();
  commands({ stopSubagent: true });
  f.write(tx => ingestSubagentReport(f.db, tx, budget, link, tree, { kind: 'driver.subagent', session, target,
    header: header('child'), child: { taskId: 'native-child', taskGeneration: 1 }, event: 'start', sourceRef: 'raw/child' }));
  const { subagentId } = sessionResources(f.db, round.sessionId)[0]!;
  broker.mockImplementationOnce(async (_options, payload) => {
    expect(payload).toMatchObject({ peerExecution: { action: 'childStopMeasurement', session, runtime, round, link: { world, execution, connectionGeneration: 1 } } });
    f.write(tx => {
      const { request, permit } = beginRoundReconnect(tx, round.attemptId, link.engineLaunchId);
      const { connectionGeneration } = request.header;
      tx.apply(reconnectWorldPeer(tx, { peer: peer.subject.peer, connectionGeneration }, world));
      const identity = tx.readRow({ domain: 'execution.send', id: round.attemptId })!.value.identity as TreeIdentityReport;
      const replyHeader = { ...request.header, sender: execution, receiver: host };
      confirmRoundReconnect(tx, round.attemptId, { ...link, connectionGeneration },
        { ...identity, header: replyHeader, challenge: request.challenge, activeRound: round },
        { kind: 'driver.checkpoint', tree, header: replyHeader, challenge: request.challenge, driverLaunchId: session.driverLaunchId,
          capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: true,
            accountProbe: false, accountIdentityAnchor: false },
          positions: [], liveRound: { target, consumptionId: permit.consumptionId, pendingRequests: [] } });
    });
    commands({ stopSubagent: true }, 2);
    return { feature: 'subagent.independentStop', state: 'supported', sourceRef: 'signed-sample', runtime };
  }).mockImplementationOnce(async (_options, payload) => {
    expect(payload).toMatchObject({ peerExecution: { action: 'execute', round, tree, link: { execution, connectionGeneration: 2 },
      frame: { header: { connectionGeneration: 2 }, intent: { kind: 'stopSubagent' } } } });
    return { state: 'vendorAccepted', sourceRef: 'accepted' };
  });
  const work = workCommands({ ...deps, mutations: new Map(), artifactStore: {} as never, decisionsChanged() {} });
  const receipt = await work.handlers.get('occupancy.stopSubagent')!({ method: 'occupancy.stopSubagent', protocolMajor: 1,
    commandId: 'stop-child', target: editor, params: { parent: target, subagentId } }, owner);
  expect(receipt).toMatchObject({ status: 'applied', result: { impact: 'childOnly', state: 'requested', sourceRef: 'accepted' } });
  expect(broker).toHaveBeenCalledTimes(2);
});

function pendingChild() {
  const r = remoteRound();
  const { f, session, target, header, tree, budget, report, commands, round } = r;
  commands({ permissionReply: true });
  f.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { rules: [{ ruleId: 'write', operation: 'publish' }], version: 1 }));
  const child = { taskId: 'background', taskGeneration: 1 };
  for (const event of ['start', 'approvalPending'] as const) f.write(tx => ingestSubagentReport(f.db, tx, budget, link, tree, {
    kind: 'driver.subagent', session, target, header: header('child/' + event), child, event, sourceRef: 'raw/' + event,
    ...(event === 'approvalPending' && { requestId: 'vendor-ask' }) }));
  report({ kind: 'driver.approvalPending', target, header: header('ask'), vendorRequestId: 'vendor-ask',
    toolCallId: 'tool', toolName: 'publish', parameterDigest: 'args', sourceRef: 'raw/ask' });
  const actionId = JSON.stringify([round.attemptId, 'action', 'raw/ask', 'tool']);
  f.write(tx => takeNativePermissions(f.db, tx, round, link));
  const card = f.write(tx => readApprovalCard(tx, { actionId }, owner));
  expect(card.approval.state).toBe('pending');
  return { ...r, child, actionId, card };
}

function signCommand(f: ReturnType<typeof fixture>, wire: WireCommandEnvelope, targetId: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: world, publicKey, controlId: 'owner' };
  const challenge = issueOwnerChallenge(f.writer, { protocolMajor: 1, method: 'owner.challenge', commandId: randomUUID(),
    target: world, params: challengeRequest(wire, targetId) }, owner, control);
  if ('error' in challenge) throw challenge;
  const signature = sign('sha256', Buffer.from(canonicalOwnerJSON(challenge.result)), privateKey).toString('base64');
  return { control, wire: { ...wire, params: { ...wire.params, proof: { challenge: challenge.result, signature } } } };
}

it('closes an actual pending approval in the unpair transaction before notifying the unavailable guardian', async () => {
  const { f, round, peer, actionId, deps, broker } = pendingChild();
  const ref = trustRef(execution);
  const { control, wire } = signCommand(f, { protocolMajor: 1, method: 'devices.unpair', commandId: 'unpair',
    target: world, expectedVersion: 1, params: { subject: peer.subject } }, ref.domain + ':' + ref.id);
  broker.mockRejectedValue(new transport.BrokerNotConnected('offline'));
  const devices = deviceWriter(deps.options, world, f.db, f.writer, deps.commit, vi.fn(), deps.committed);
  expect(await devices.change(wire, owner, control)).toMatchObject({ status: 'applied' });
  const read = (domain: string, id: string) => f.db.prepare('SELECT commit_sequence,value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id)!;
  const approval = read('approvals.approval', 'approval/' + actionId);
  expect(JSON.parse(String(approval.value_json)).state).toBe('requestClosed');
  expect(read('execution.peerApprovalClosed', round.attemptId).commit_sequence).toBe(approval.commit_sequence);
  expect(read(ref.domain, ref.id).commit_sequence).toBe(approval.commit_sequence);
});

it('wakes an approved child after parent termination and settles an undelivered allow', async () => {
  const { f, round, target, header, report, actionId, card, deps, broker, child } = pendingChild();
  report({ kind: 'driver.terminal', header: header('end'), target, state: 'completed', sourceRef: 'raw/end' });
  const { approvalId } = card.approval;
  const { wire, control } = signCommand(f, { protocolMajor: 1, method: 'approvals.approve', commandId: 'approve',
    expectedVersion: card.version, target: world, params: { approvalId, actionId, bindingDigest: card.action.bindingDigest } }, approvalId);
  const receipt = executeApprovalOwnerChange(f.writer, wire as Parameters<typeof executeApprovalOwnerChange>[1], owner, control,
    (tx, id) => nativePermission(tx, id)?.action);
  expect(receipt).toMatchObject({ status: 'applied' });
  broker.mockResolvedValue({ state: 'notSent', sourceRef: 'driver-detached' });
  const scheduler = mailSchedule({ ...deps, forget() {}, async wake() {} });
  try {
    scheduler.schedule(round.attemptId);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(broker.mock.calls.map(([, command]) => command)).toContainEqual(expect.objectContaining({ peerExecution: expect.objectContaining({
      action: 'execute', round, frame: expect.objectContaining({ intent: expect.objectContaining({ kind: 'permissionReply', child, decision: 'allow' }) }) }) }));
    expect(f.write(tx => tx.readRow({ domain: 'approvals.result', id: actionId })?.value)).toMatchObject({ state: 'notApplied' });
  } finally { scheduler.close(); }
});
