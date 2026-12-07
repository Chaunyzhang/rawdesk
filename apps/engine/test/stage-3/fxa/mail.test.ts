import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { localFailure } from '@rawdesk/device-transport/local';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { cancelPeerMailHandler } from '@rawdesk/command-runtime/peer-outbox';
import { peerOutboxKey, type PeerHello, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { peerMailWriter, peerMailCommits } from '../../../src/execution/peer-mail.js';
import { A, B, editor, pairPorts, proofWorld, state } from '../task-18/fixture.js';

function mailPair() {
  const root = mkdtempSync(join(tmpdir(), 'rd-fxa-mail-'));
  const a = proofWorld(root, A), b = proofWorld(root, B);
  const identity = ({ worldId, ...address }: typeof A) => ({ mode: 'world' as const, worldId, address, fingerprint: 'f'.repeat(64) });
  const link = { source: A, target: B, sourceGeneration: 1, connectionGeneration: 1 };
  const delivery = (s: typeof a) => worldPeerMail(s.db, s.world, s.writer, s.commit);
  const left = delivery(a), right = delivery(b);
  const wake = vi.fn(), writer = peerMailCommits(a.writer, wake);
  const hello: PeerHello = { source: identity(A), target: identity(B), protocolMajors: [1], channel: 'control', sourceGeneration: 1, connectionGeneration: 1 };
  const calls: string[] = [];
  const paired = pairPorts(a, [identity(B)]);
  pairPorts(b, [identity(A)]);
  const versions = { 'devices.receiveMail': 1, 'devices.reconcileMail': 0, 'devices.lookupMail': 0 };
  const scheduleRetry = vi.fn(() => () => {});
  const transport = { async control(target) {
    const trust = paired.read(target);
    if (!trust?.paired || trust.peer.mode !== 'world' || trust.peer.worldId !== target.worldId) throw localFailure('PEER_IDENTITY_MISMATCH');
    return { peer: trust.peer, connectionGeneration: trust.connectionGeneration, trustVersion: trust.version,
      sourceGeneration: link.sourceGeneration, commandVersions: versions };
  },
    async send(target, generation, wire) {
      expect(target).toEqual(B); expect(generation).toBe(link.connectionGeneration);
      calls.push(wire.commandId + '/' + wire.method);
      if (wire.commandId === 'invalid') throw { error: { code: 'INVALID_ARGUMENT', location: 'peer.envelope' } };
      return receiver.incoming({ method: wire.method, payload: wire.params.payload, hello });
    } } satisfies Parameters<typeof peerMailWriter>[0]['transport'];
  const receiver = peerMailWriter({ ...b, sourceGeneration: 1, state: state(), mailbox: right, publish() {}, wake() {}, transport });
  const sender = peerMailWriter({ ...a, sourceGeneration: 1, state: state(), mailbox: left, scheduleRetry, publish() {}, wake() {}, transport });
  function queue(commandId: string) {
    const r = execute(writer, { protocolMajor: 1, commandId, method: 'conversation.send', target: A,
      params: { destination: B, message: { messageId: commandId, conversationId: 'desk', body: 'draft', recipients: [editor(B)], mentions: [editor(B)] } } },
    a.owner, peerSendHandler(sender.services));
    if ('error' in r) throw r;
    return r.result as PeerMailRecord;
  }
  function cancel(mail: PeerMailRecord, status = 'needsReconciliation') {
    wake.mockClear();
    const r = execute(writer, { protocolMajor: 1, commandId: 'cancel/' + mail.commandId, method: 'devices.cancelMail', target: editor(A),
      params: mail }, a.owner, cancelPeerMailHandler);
    expect(r).toMatchObject({ result: { status } });
    if (status === 'needsReconciliation') expect(wake).toHaveBeenCalledOnce();
  }
  const status = (m: PeerMailRecord) => a.commit('test.read', tx => tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(m) })!.value);
  onTestFinished(async () => { sender.close(); receiver.close(); await a.close(); await b.close(); rmSync(root, { recursive: true, force: true }); });
  return { a, left, right, sender, queue, cancel, status, link, versions, calls, identity, scheduleRetry };
}

it('settles both cancellation outcomes and keeps delivering to a peer with an older method set', async () => {
  const { a, left, right, sender, queue, cancel, status, link, versions, calls } = mailPair();
  const lost = queue('lost'), filed = queue('filed');
  const delayed = left.prepare(link, peerOutboxKey(lost))!;
  await right.receive(link, left.prepare(link, peerOutboxKey(filed))!);
  cancel(lost); cancel(filed);
  const third = queue('third');
  const invalid = queue('invalid');
  await sender.kick();
  expect(status(lost).status).toBe('needsReconciliation');
  expect(status(third).status).toBe('confirmed');
  expect(status(invalid)).toMatchObject({ permanentError: 'INVALID_ARGUMENT' });
  versions['devices.reconcileMail'] = 1;
  await sender.kick();
  expect(status(lost).status).toBe('cancelled'); expect(status(filed).status).toBe('confirmed');
  expect(right.reconcile({ ...link, connectionGeneration: 2 }, lost)).toEqual({ cancelled: lost, connectionGeneration: 2 });
  await expect(right.receive(link, delayed)).rejects.toMatchObject({ code: 'WRITE_CONFLICT', location: 'commandId' });
  expect(calls.filter(c => c.startsWith('invalid/'))).toEqual(['invalid/devices.receiveMail']);
  expect(a.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_json->>'$.kind'='devices.deliveryChanged' AND event_json->>'$.commandId'='lost'").get()?.n).toBe(3);
});

it('keeps unsent mail queued across a pairing mismatch and delivers it after the original world is paired again', async () => {
  const { a, sender, queue, cancel, status, calls, identity, scheduleRetry } = mailPair();
  const pending = queue('pending'), withdrawn = queue('withdrawn');
  pairPorts(a, [identity({ ...B, worldId: 'replacement' })]);
  await sender.kick();
  expect(calls).toEqual([]);
  expect(status(pending)).toEqual({ status: 'queued' });
  expect(scheduleRetry).not.toHaveBeenCalled();
  const view = a.commit('test.deliveryStatus', tx => readWorldView(a.db, tx, { caller: a.owner, trustedOwner: true, request: {
    method: 'conversation.deliveryStatus', commandId: 'view', target: editor(A), protocolMajor: 1, params: { commandId: pending.commandId } } }));
  expect(view).toMatchObject({ peerDeliveries: [{ sendStatus: 'queued', waitingForPeer: true, waitingReason: 'trustRevoked' }] });
  cancel(withdrawn, 'cancelled');
  const trust = pairPorts(a, [identity(B)]).read(B)!;
  await sender.trust(async () => {})({ action: 'changed', observation: { peer: trust.peer, state: 'online',
    trustVersion: trust.version, connectionGeneration: trust.connectionGeneration } });
  await sender.kick();
  expect(calls).toEqual(['pending/devices.receiveMail']);
  expect(status(pending).status).toBe('confirmed');
  expect(status(withdrawn).status).toBe('cancelled');
});

it('halts only the conflicting commandId and delivers the following letter to the same peer in the same scan', async () => {
  const { left, right, sender, queue, status, link, versions, calls, scheduleRetry } = mailPair();
  versions['devices.lookupMail'] = 1;
  const late = queue('late');
  const envelope = left.prepare(link, peerOutboxKey(late))!;
  right.reconcile(link, late);
  await expect(right.receive(link, envelope)).rejects.toMatchObject({ code: 'WRITE_CONFLICT', location: 'commandId' });
  const next = queue('next');
  await sender.kick();
  expect(status(late)).toMatchObject({ status: 'needsReconciliation', permanentError: 'WRITE_CONFLICT' });
  expect(status(next).status).toBe('confirmed');
  await sender.kick();
  expect(calls).toEqual(['late/devices.lookupMail', 'next/devices.receiveMail']);
  expect(scheduleRetry).not.toHaveBeenCalled();
});
