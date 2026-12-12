import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assignmentHandlers, lookupPeerAcknowledgement, peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import type { RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { peerOutboxKey, type PeerHello, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { RemoteAssignmentRef } from '@rawdesk/contracts/work';
import { asMember, closedRecipientHint, membershipRef } from '@rawdesk/conversations/members';
import { localFailure } from '@rawdesk/device-transport/local';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { archiveClosesWorker } from '../../src/execution/archive-worker.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { peerMailCommits, peerMailWriter } from '../../src/execution/peer-mail.js';
import type { ReleaseSeat } from '../../src/execution/peer-placement.js';
import { worldPeerMail } from '../../src/execution/peer-receive.js';
import { put } from '../../src/execution/wake.js';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { letterCompletion } from '../../src/runtime/final-collection.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { account, business, editor as localEditor, fixture, owner, studio, world } from '../support/world.js';
import { A, B, editor, pairPorts, proofWorld, state } from '../support/execution.js';

const unused = (): never => { throw new Error('Unexpected external operation'); };

it('retries archiving a remote-execution Worker after remote peer release failure and completes handoff', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const remoteExecution = { deviceId: 'exec-remote', instanceId: 'inst-remote' };
  const remoteTree = { launchId: 'rem-launch', treeId: 'rem-tree', treeGeneration: 1 };
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  const commit = worldCommit(writer, world, owner);
  let peerOnline = false;
  const released: ReleaseSeat[] = [];
  const release = vi.fn(async (seat: ReleaseSeat) => {
    if (!peerOnline) throw new Error('Execution peer unavailable');
    released.push(seat);
  });
  const assignments = assignmentHandlers({
    settingsFor: () => ({ ...account, execution: remoteExecution, relationVersion: 1, settingsVersion: '1' }),
    artifacts: { registered: unused },
    sessions: {
      revoke(tx, role, generation) {
        const keys = f.db.prepare(`SELECT id FROM current_rows WHERE domain='session.token' AND value_json->>'$.role.roleId'=?
          AND value_json->>'$.occupancyGeneration'=? AND value_json->>'$.revoked'=0`).all(role.roleId, generation);
        return revokeSessionTokens(tx, keys.map(row => String(row.id)));
      },
    },
  });
  const placement = placementExecution(f.db, writer, commit, {
    closeWorker: assignments['occupancy.close'],
    resolveTarget: () => undefined,
    canReadArtifact: () => true,
  }, release);
  const mail = mailHandlers(world);
  const archive = archiveClosesWorker(f.db, mail('organization.archive'), placement.handlers);

  const spawned = execute(writer, {
    protocolMajor: 1, commandId: 'spawn-remote', method: 'organization.spawnWorker', target: localEditor,
    params: { baseRoleId: localEditor.roleId, displayName: '远端工位', deviceId: remoteExecution.deviceId, instanceId: remoteExecution.instanceId },
  }, owner, assignments['organization.spawnWorker']);
  if ('error' in spawned) throw Error(JSON.stringify(spawned.error));
  const worker = (spawned.result as { role: RoleAddress }).role;
  const seat = commit('read.seat', tx => tx.readRow({ domain: 'occupancy.current', id: worker.roleId })!.value as { sessionId: string; occupancyGeneration: number });

  // Seed an active remote attempt and pending wake marker on the remote execution instance.
  const attemptId = 'att-remote-1';
  commit('seed.remoteAttempt', tx => {
    put(tx, { domain: 'occupancy.attempt', id: attemptId }, {
      binding: {
        round: { role: worker, sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration, attemptId, roundId: 'round-1' },
        execution: remoteExecution, ...business('a'), accountRef: account.accountRef, accountConfigVersion: account.accountConfigVersion,
        model: account.model, driverVersion: account.driverVersion, relationVersion: 1, settingsVersion: '1', ruleVersion: 0, grantVersion: 0,
      },
      state: 'inRound', inputState: 'consumed', tree: remoteTree,
    });
    put(tx, { domain: 'execution.remoteLaunch', id: attemptId }, { tree: remoteTree });
    put(tx, { domain: 'occupancy.current', id: worker.roleId }, { ...seat, attemptId });
    put(tx, { domain: 'wakeups.mail', id: worker.roleId }, {
      recipient: worker, status: 'pending', throughSequence: 5, messageId: 'm-rem', conversationId: 'owner/' + worker.roleId, workspace: studio,
    });
  });

  const version = commit('read.ver', tx => tx.readRow({ domain: 'organization.role', id: worker.roleId })!.version);
  const cmd: WireCommandEnvelope = {
    protocolMajor: 1, commandId: 'arch-remote', method: 'organization.archive', target: world,
    params: { subject: { kind: 'role', id: worker.roleId } }, expectedVersion: version,
  };

  // Remote peer offline: archive commits, logs the release error, and returns the saved receipt carrying actionId.
  // With no log installed, a fault comes out as one allowlisted JSON line on stderr.
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const faults = () => stderr.mock.calls.flatMap(([chunk]) => { try { return [JSON.parse(String(chunk))]; } catch { return []; } });
  const firstAttempt = await archive(cmd, owner);
  expect(firstAttempt).toMatchObject({
    status: 'applied', actionId: expect.any(String), result: { subject: { kind: 'role', id: worker.roleId }, changedFields: ['archived'] },
  });
  expect(faults()).toContainEqual(expect.objectContaining({ kind: 'fault', segment: 'occupancy-handoff', callId: firstAttempt.actionId }));
  stderr.mockRestore();
  expect(placement.pending()).toEqual([firstAttempt.actionId]);

  // Remote peer back online: retrying with the original commandId completes release & clears wakes.
  peerOnline = true;
  const done = await archive(cmd, owner);
  expect(done).toEqual(firstAttempt);
  expect(placement.pending()).toEqual([]);
  expect(released).toEqual([{ role: worker, occupancyGeneration: seat.occupancyGeneration, execution: remoteExecution, trees: [remoteTree] }]);
  expect(commit('read.place', tx => tx.readRow({ domain: 'occupancy.placement', id: worker.roleId })?.value.state)).toBe('closed');
  expect(commit('read.wake', tx => tx.readRow({ domain: 'wakeups.mail', id: worker.roleId })?.value.status)).toBe('idle');
});

it('rejects closed Workers in cross-world send/receive with permanent sender halt, and scopes roleGroups SQL to local device/instance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-wclose-peer-'));
  const a = proofWorld(root, A), b = proofWorld(root, B);
  const identity = ({ worldId, ...address }: typeof A) => ({ mode: 'world' as const, worldId, address, fingerprint: 'f'.repeat(64) });
  const link = { source: A, target: B, sourceGeneration: 1, connectionGeneration: 1 };
  const left = worldPeerMail(a.db, a.world, a.writer, a.commit);
  const right = worldPeerMail(b.db, b.world, b.writer, b.commit);
  const wake = vi.fn();
  const writerA = peerMailCommits(a.writer, wake);
  const hello: PeerHello = {
    source: identity(A), target: identity(B), protocolMajors: [1], channel: 'control', sourceGeneration: 1, connectionGeneration: 1,
  };
  const paired = pairPorts(a, [identity(B)]);
  pairPorts(b, [identity(A)]);
  const calls: string[] = [];
  const scheduleRetry = vi.fn(() => () => {});
  const transport = {
    async control(target) {
      const trust = paired.read(target);
      if (!trust?.paired || trust.peer.mode !== 'world' || trust.peer.worldId !== target.worldId) throw localFailure('PEER_IDENTITY_MISMATCH');
      return { peer: trust.peer, connectionGeneration: trust.connectionGeneration, trustVersion: trust.version,
        sourceGeneration: link.sourceGeneration, commandVersions: { 'devices.receiveMail': 1, 'devices.lookupMail': 1 } };
    },
    async send(target, generation, wire) {
      expect(target).toEqual(B);
      expect(generation).toBe(link.connectionGeneration);
      calls.push(wire.commandId + '/' + wire.method);
      return receiver.incoming({ method: wire.method, payload: wire.params.payload, hello });
    },
  } satisfies Parameters<typeof peerMailWriter>[0]['transport'];
  const receiver = peerMailWriter({ ...b, sourceGeneration: 1, state: state(), mailbox: right, publish() {}, wake() {}, transport });
  const sender = peerMailWriter({ ...a, sourceGeneration: 1, state: state(), mailbox: left, scheduleRetry, publish() {}, wake() {}, transport });
  onTestFinished(async () => {
    sender.close();
    receiver.close();
    await a.close();
    await b.close();
    rmSync(root, { recursive: true, force: true });
  });

  function spawnAndClose(w: typeof a, worldAddr: typeof A) {
    w.commit('seed.roleScope', tx => put(tx, { domain: 'organization.role', id: 'editor' }, {
      displayName: 'Editor', scope: 'world', worldId: worldAddr.worldId,
      organization: { archived: false, values: { displayName: 'Editor', executionScope: { scope: 'world', worldId: worldAddr.worldId } } },
    }));
    const handlers = assignmentHandlers({
      settingsFor: () => ({ ...account, execution: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId }, relationVersion: 1, settingsVersion: '1' }),
      artifacts: { registered: unused },
      sessions: { revoke: () => ({ rows: [] }) },
    });
    const spawned = execute(w.writer, {
      protocolMajor: 1, commandId: 'spawn-' + worldAddr.worldId, method: 'organization.spawnWorker',
      target: editor(worldAddr), params: { baseRoleId: 'editor', displayName: '跨世界临时岗' },
    }, w.owner, handlers['organization.spawnWorker']);
    if ('error' in spawned) throw Error(JSON.stringify(spawned.error));
    const worker = (spawned.result as { role: RoleAddress }).role;
    const closed = execute(w.writer, {
      protocolMajor: 1, commandId: 'close-' + worldAddr.worldId, method: 'occupancy.close', target: worker, params: {},
    }, w.owner, handlers['occupancy.close']);
    expect(closed.status).toBe('applied');
    return worker;
  }

  const closedInA = spawnAndClose(a, A);
  const closedInB = spawnAndClose(b, B);

  // Local peerSendHandler rejects including a local closed Worker in recipients with closedRecipientHint.
  const localRefused = execute(writerA, {
    protocolMajor: 1, commandId: 'send-local-closed', method: 'conversation.send', target: A,
    params: { destination: B, message: {
      messageId: 'm-local-closed', conversationId: 'desk', body: '抄送已收回岗',
      recipients: [editor(B), closedInA], mentions: [editor(B)],
    } },
  }, a.owner, peerSendHandler(sender.services));
  expect(localRefused).toMatchObject({
    status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' }, hint: closedRecipientHint,
  });

  // Cross-world incoming message targeting closed Worker in B: rejected by B, sender A halts permanently without retrying.
  const queued = execute(writerA, {
    protocolMajor: 1, commandId: 'send-to-closed-b', method: 'conversation.send', target: A,
    params: { destination: B, message: {
      messageId: 'm-to-closed-b', conversationId: 'desk', body: '跨世界发给已收回岗',
      recipients: [closedInB], mentions: [closedInB],
    } },
  }, a.owner, peerSendHandler(sender.services));
  if ('error' in queued) throw Error(JSON.stringify(queued.error));
  const mail = queued.result as PeerMailRecord;

  await sender.kick();
  const sendState = a.commit('read.state', tx => tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(mail) })!.value);
  expect(sendState).toMatchObject({ status: 'needsReconciliation', permanentError: 'INVALID_ARGUMENT' });
  expect(calls).toEqual(['send-to-closed-b/devices.receiveMail']);
  expect(scheduleRetry).not.toHaveBeenCalled();

  // Receiver B stored no delivery, no wakeup, and no peerInbox row for the rejected letter.
  expect(b.commit('read.del', tx => tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify(['m-to-closed-b', closedInB.roleId]) }))).toBeUndefined();
  expect(b.commit('read.wake', tx => tx.readRow({ domain: 'wakeups.mail', id: closedInB.roleId }))).toBeUndefined();
  expect(b.db.prepare("SELECT COUNT(*) AS n FROM current_rows WHERE domain='devices.peerInbox'").get()?.n).toBe(0);

  // A subsequent kick does not retransmit the halted letter.
  await sender.kick();
  expect(calls).toEqual(['send-to-closed-b/devices.receiveMail']);

  // Cross-world group mail with closed Worker as bystander: strips closedInB and delivers to live editor(B).
  const bystanderQueued = execute(writerA, {
    protocolMajor: 1, commandId: 'send-group-bystander', method: 'conversation.send', target: A,
    params: { destination: B, message: {
      messageId: 'm-group-bystander', conversationId: 'group/cross-team', body: '跨世界群同步',
      recipients: [closedInB, editor(B)], mentions: [editor(B)],
    } },
  }, a.owner, peerSendHandler(sender.services));
  if ('error' in bystanderQueued) throw Error(JSON.stringify(bystanderQueued.error));
  const bystanderMail = bystanderQueued.result as PeerMailRecord;
  await sender.kick();
  expect(a.commit('read.bystanderState', tx => tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(bystanderMail) })!.value))
    .toMatchObject({ status: 'confirmed', roles: [expect.objectContaining({ recipient: editor(B), status: 'pending' })] });
  expect(b.commit('read.liveDel', tx => tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify(['m-group-bystander', editor(B).roleId]) }))).toBeDefined();
  expect(b.commit('read.closedDel', tx => tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify(['m-group-bystander', closedInB.roleId]) }))).toBeUndefined();
  expect(b.commit('read.closedWake', tx => tx.readRow({ domain: 'wakeups.mail', id: closedInB.roleId }))).toBeUndefined();

  // Cross-world group mail explicitly mentioning a closed Worker: rejects whole letter and halts sender.
  const mentionClosed = execute(writerA, {
    protocolMajor: 1, commandId: 'send-mention-closed', method: 'conversation.send', target: A,
    params: { destination: B, message: {
      messageId: 'm-mention-closed', conversationId: 'group/cross-team', body: '点名已收回岗',
      recipients: [editor(B), closedInB], mentions: [closedInB],
    } },
  }, a.owner, peerSendHandler(sender.services));
  if ('error' in mentionClosed) throw Error(JSON.stringify(mentionClosed.error));
  const mentionMail = mentionClosed.result as PeerMailRecord;
  await sender.kick();
  expect(a.commit('read.mentionState', tx => tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(mentionMail) })!.value))
    .toMatchObject({ status: 'needsReconciliation', permanentError: 'INVALID_ARGUMENT' });
  expect(b.commit('read.mentionLive', tx => tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify(['m-mention-closed', editor(B).roleId]) }))).toBeUndefined();

  // roleGroups SQL matches deviceId and instanceId in addition to worldId and subjectId (Recommended #4).
  const foreignSameWorldRole: RoleAddress = {
    deviceId: 'other-device', instanceId: 'other-instance', worldId: A.worldId, roleId: closedInA.roleId,
  };
  a.commit('seed.foreignGroup', tx => {
    put(tx, membershipRef('group/foreign-only'), { kind: 'group', members: [asMember(foreignSameWorldRole)] });
    put(tx, membershipRef('group/local-match'), { kind: 'group', members: [asMember(closedInA)] });
  });
  expect(a.commit('check.roleGroups', tx => tx.roleGroups(closedInA.roleId))).toEqual(['group/local-match']);
});

it('completes cross-world assignment delivery after closing bystander Workers in both worlds and keeps pre-close peer acks valid', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-wclose-delivery-'));
  const a = proofWorld(root, A), b = proofWorld(root, B);
  const identity = ({ worldId, ...address }: typeof A) => ({ mode: 'world' as const, worldId, address, fingerprint: 'f'.repeat(64) });
  const left = worldPeerMail(a.db, a.world, a.writer, a.commit);
  const right = worldPeerMail(b.db, b.world, b.writer, b.commit);
  const writerA = peerMailCommits(a.writer, () => {});
  const writerB = peerMailCommits(b.writer, () => {});
  const helloAB: PeerHello = {
    source: identity(A), target: identity(B), protocolMajors: [1], channel: 'control', sourceGeneration: 1, connectionGeneration: 1,
  };
  const helloBA: PeerHello = {
    source: identity(B), target: identity(A), protocolMajors: [1], channel: 'control', sourceGeneration: 1, connectionGeneration: 1,
  };
  const pairedA = pairPorts(a, [identity(B)]);
  const pairedB = pairPorts(b, [identity(A)]);
  const makeTransport = (
    paired: ReturnType<typeof pairPorts>,
    expectedTarget: typeof A,
    hello: PeerHello,
    peerWriter: () => ReturnType<typeof peerMailWriter>,
  ) => ({
    async control(target: typeof A) {
      const trust = paired.read(target);
      if (!trust?.paired || trust.peer.mode !== 'world' || trust.peer.worldId !== target.worldId) throw localFailure('PEER_IDENTITY_MISMATCH');
      return { peer: trust.peer, connectionGeneration: trust.connectionGeneration, trustVersion: trust.version,
        sourceGeneration: 1, commandVersions: { 'devices.receiveMail': 1, 'devices.lookupMail': 1 } };
    },
    async send(target: typeof A, _generation: number, wire: WireCommandEnvelope) {
      expect(target).toEqual(expectedTarget);
      return peerWriter().incoming({ method: wire.method, payload: wire.params.payload, hello });
    },
  }) satisfies Parameters<typeof peerMailWriter>[0]['transport'];
  let mailA!: ReturnType<typeof peerMailWriter>;
  let mailB!: ReturnType<typeof peerMailWriter>;
  mailA = peerMailWriter({ ...a, sourceGeneration: 1, state: state(), mailbox: left, publish() {}, wake() {},
    transport: makeTransport(pairedA, B, helloAB, () => mailB) });
  mailB = peerMailWriter({ ...b, sourceGeneration: 1, state: state(), mailbox: right, publish() {}, wake() {},
    transport: makeTransport(pairedB, A, helloBA, () => mailA) });
  onTestFinished(async () => {
    mailA.close();
    mailB.close();
    await a.close();
    await b.close();
    rmSync(root, { recursive: true, force: true });
  });

  function setupWorld(w: typeof a, worldAddr: typeof A, peerServices: ReturnType<typeof peerMailWriter>['services']) {
    w.commit('seed.worldRole', tx => {
      put(tx, { domain: 'organization.role', id: 'editor' }, {
        displayName: 'Editor', scope: 'world', worldId: worldAddr.worldId,
        organization: { archived: false, values: { displayName: 'Editor', executionScope: { scope: 'world', worldId: worldAddr.worldId } } },
      });
      put(tx, { domain: 'occupancy.current', id: 'editor' }, {
        ...account, execution: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
        role: editor(worldAddr), scope: 'world', worldId: worldAddr.worldId,
        sessionId: 'sess-' + worldAddr.worldId, occupancyGeneration: 1, relationVersion: 1, settingsVersion: '1',
      });
    });
    const handlers = assignmentHandlers({
      peerMail: peerServices,
      settingsFor: () => ({ ...account, execution: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId }, relationVersion: 1, settingsVersion: '1' }),
      artifacts: { registered: unused },
      sessions: { revoke: () => ({ rows: [] }) },
    });
    const spawned = execute(w.writer, {
      protocolMajor: 1, commandId: 'spawn-bystander-' + worldAddr.worldId, method: 'organization.spawnWorker',
      target: editor(worldAddr), params: { baseRoleId: 'editor', displayName: '群里旁观临时岗' },
    }, w.owner, handlers['organization.spawnWorker']);
    if ('error' in spawned) throw Error(JSON.stringify(spawned.error));
    return { handlers, bystander: (spawned.result as { role: RoleAddress }).role };
  }

  const worldA = setupWorld(a, A, mailA.services);
  const worldB = setupWorld(b, B, mailB.services);

  // Seed a cross-world conversation in World A containing both editors plus both temporary bystander Workers.
  expect(execute(writerA, {
    protocolMajor: 1, commandId: 'seed-cross-conv', method: 'conversation.send', target: A,
    params: { destination: B, message: {
      messageId: 'm-cross-init', conversationId: 'cross-work', body: '拉齐跨世界成员',
      recipients: [editor(A), worldA.bystander, editor(B), worldB.bystander], mentions: [editor(B)],
    } },
  }, a.owner, peerSendHandler(mailA.services)).status).toBe('received');
  await mailA.kick();

  // World A dispatches a cross-world assignment from that conversation; participants freeze all 4 roles.
  const dispatched = execute(writerA, {
    protocolMajor: 1, commandId: 'cross-dispatch', method: 'assignments.dispatch', target: editor(A),
    params: { dispatch: {
      conversationId: 'cross-work', offeredTo: editor(B), messageId: 'm-cross-disp', body: '跨世界派单任务',
    } },
  }, a.owner, worldA.handlers['assignments.dispatch']);
  if ('error' in dispatched) throw Error(JSON.stringify(dispatched.error));
  const { assignment, remoteOriginal } = dispatched.result as { assignment: { assignmentId: string }; remoteOriginal: RemoteAssignmentRef };
  expect(remoteOriginal.participants).toHaveLength(4);
  await mailA.kick();

  // Record both pre-close outbox mail records on A to verify Plan B peer acknowledgement and completion on World B.
  const initOutbox = a.db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerOutbox' AND value_json->>'$.commandId'='seed-cross-conv'")
    .get() as { value_json: string };
  const initRecord = JSON.parse(initOutbox.value_json) as PeerMailRecord;

  // Close BOTH bystander Workers (in dispatcher World A and assignee World B) before delivery!
  expect(execute(writerA, {
    protocolMajor: 1, commandId: 'close-bystander-a', method: 'occupancy.close', target: worldA.bystander, params: {},
  }, a.owner, worldA.handlers['occupancy.close']).status).toBe('applied');
  expect(execute(writerB, {
    protocolMajor: 1, commandId: 'close-bystander-b', method: 'occupancy.close', target: worldB.bystander, params: {},
  }, b.owner, worldB.handlers['occupancy.close']).status).toBe('applied');

  // Plan B cross-world acknowledgement check: lookupPeerAcknowledgement on World B for the pre-close message
  // still succeeds without WRITE_CONFLICT (original delivery row untouched), and once live editor(B) consumes it,
  // whole-letter completion finishes and advances the peer acknowledgement to 'processed'.
  const linkAB = { source: A, target: B, sourceGeneration: 1, connectionGeneration: 1 };
  const ackBefore = b.commit('check.ackBefore', tx => lookupPeerAcknowledgement(tx, right.index, linkAB, initRecord));
  expect(ackBefore).toMatchObject({ state: 'inFlight' });
  expect(ackBefore?.roles?.map(r => r.recipient.roleId).sort()).toEqual([editor(B).roleId, worldB.bystander.roleId].sort());
  b.commit('consume.init.editorB', tx => {
    const delRef = { domain: 'conversations.delivery', id: JSON.stringify(['m-cross-init', editor(B).roleId]) };
    const del = tx.readRow(delRef)!;
    const rdRef = { domain: 'conversations.roundDelivery', id: delRef.id };
    const rd = tx.readRow(rdRef)!;
    tx.apply({
      rows: [
        { ref: delRef, expectedVersion: del.version, next: { version: del.version + 1, value: { ...del.value, status: 'consumed', commitSequence: tx.commitSequence } } },
        { ref: rdRef, expectedVersion: rd.version, next: { version: rd.version + 1, value: {
          ...rd.value, state: 'consumed', evidenceRef: 'ev-ed-b',
          round: { role: editor(B), sessionId: 'sess-b', occupancyGeneration: 1, attemptId: 'att-ed-b', roundId: 'r-ed-b' },
        } } },
      ],
    });
  });
  const lettersB = letterCompletion(b.db, B);
  const completedB: string[] = [];
  while (lettersB.queued()) completedB.push(...lettersB.complete(b.writer, b.owner).completed.map(c => c.messageId));
  expect(completedB).toContain('m-cross-init');
  expect(b.commit('check.ackAfter', tx => lookupPeerAcknowledgement(tx, right.index, linkAB, initRecord)))
    .toMatchObject({ state: 'processed', completedPosition: { commitSequence: expect.any(Number), ordinal: expect.any(Number) } });

  // Assignee editor(B) delivers back: returnPeerDelivery strips closed bystanderB, and World A strips closed bystanderA.
  const delivered = execute(writerB, {
    protocolMajor: 1, commandId: 'cross-deliver', method: 'assignments.deliver', target: editor(B),
    params: {
      original: remoteOriginal,
      delivery: { assignmentId: assignment.assignmentId, messageId: 'm-cross-del', body: '跨世界交货', artifacts: [] },
    },
  }, b.owner, worldB.handlers['assignments.deliver']);
  if ('error' in delivered) throw Error(JSON.stringify(delivered.error));
  const deliveryRecord = delivered.result as PeerMailRecord;
  await mailB.kick();

  expect(b.commit('read.delSend', tx => tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(deliveryRecord) })!.value))
    .toMatchObject({ status: 'confirmed', roles: [expect.objectContaining({ recipient: editor(A), status: 'pending' })] });
  const filedDeliveries = a.db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.delivery'").all()
    .map(r => JSON.parse(String(r.value_json)));
  expect(filedDeliveries).toMatchObject([{
    assignmentId: assignment.assignmentId,
    sender: { role: editor(B) },
    mail: { messageId: 'm-cross-del', role: editor(A) },
  }]);
  expect(a.commit('read.edDel', tx => tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify(['m-cross-del', editor(A).roleId]) }))).toBeDefined();
  expect(a.commit('read.byADel', tx => tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify(['m-cross-del', worldA.bystander.roleId]) }))).toBeUndefined();

  // Conversely, when the dispatching Worker itself (origin.role) is closed before delivery, World A rejects the return
  // delivery and World B permanently halts its outbox send.
  const spawnedOrigin = execute(a.writer, {
    protocolMajor: 1, commandId: 'spawn-origin-a', method: 'organization.spawnWorker',
    target: editor(A), params: { baseRoleId: 'editor', displayName: '临时派单岗' },
  }, a.owner, worldA.handlers['organization.spawnWorker']);
  if ('error' in spawnedOrigin) throw Error(JSON.stringify(spawnedOrigin.error));
  const tempOrigin = (spawnedOrigin.result as { role: RoleAddress }).role;
  const dispFromTemp = execute(writerA, {
    protocolMajor: 1, commandId: 'cross-dispatch-temp', method: 'assignments.dispatch', target: tempOrigin,
    params: { dispatch: {
      conversationId: 'temp-work', offeredTo: editor(B), messageId: 'm-temp-disp', body: '临时岗派单',
    } },
  }, a.owner, worldA.handlers['assignments.dispatch']);
  if ('error' in dispFromTemp) throw Error(JSON.stringify(dispFromTemp.error));
  const tempOrigRef = (dispFromTemp.result as { remoteOriginal: RemoteAssignmentRef }).remoteOriginal;
  await mailA.kick();
  expect(execute(writerA, {
    protocolMajor: 1, commandId: 'close-origin-a', method: 'occupancy.close', target: tempOrigin, params: {},
  }, a.owner, worldA.handlers['occupancy.close']).status).toBe('applied');
  const deliverToClosedOrigin = execute(writerB, {
    protocolMajor: 1, commandId: 'cross-deliver-closed-origin', method: 'assignments.deliver', target: editor(B),
    params: {
      original: tempOrigRef,
      delivery: { assignmentId: tempOrigRef.assignmentId, messageId: 'm-temp-del', body: '交回已收回派单岗', artifacts: [] },
    },
  }, b.owner, worldB.handlers['assignments.deliver']);
  if ('error' in deliverToClosedOrigin) throw Error(JSON.stringify(deliverToClosedOrigin.error));
  await mailB.kick();
  expect(b.commit('read.tempDelSend', tx => tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(deliverToClosedOrigin.result as PeerMailRecord) })!.value))
    .toMatchObject({ status: 'needsReconciliation', permanentError: 'INVALID_ARGUMENT' });
  expect(a.commit('read.tempDel', tx => tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify(['m-temp-del', tempOrigin.roleId]) }))).toBeUndefined();
});
