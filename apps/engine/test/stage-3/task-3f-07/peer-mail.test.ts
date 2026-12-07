import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { cancelPeerMailHandler } from '@rawdesk/command-runtime/peer-outbox';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { peerOutboxKey, type PeerHello, type PeerIdentity, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { localFailure } from '@rawdesk/device-transport/local';
import { peerMailWriter, type PeerMailTransport } from '../../../src/execution/peer-mail.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { A, B, editor, proofWorld, pairPorts, state } from '../task-18/fixture.js';

function pairedMail(supportsLookup: boolean, before?: (method: string, id: string) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'rd-f07-mail-'));
  const a = proofWorld(root, A), b = proofWorld(root, B);
  const identity = ({ worldId, ...address }: typeof A): PeerIdentity => ({
    mode: 'world', address, worldId, fingerprint: 'c'.repeat(64),
  });
  const from = identity(A), to = identity(B);
  const ports = pairPorts(a, [to]);
  pairPorts(b, [from]);
  const hello: PeerHello = { channel: 'control', protocolMajors: [1], source: from, target: to,
    connectionGeneration: 1, sourceGeneration: 1 };
  const versions: Record<string, number> = { 'devices.receiveMail': 1, 'devices.reconcileMail': 1, 'devices.acknowledgeMail': 1 };
  if (supportsLookup) versions['devices.lookupMail'] = 1;
  const requests: { id: string; method: string; payload: unknown }[] = [];
  let dropAck = true;
  const transport: PeerMailTransport = {
    async control(target) {
      const trust = ports.read(target);
      if (!trust?.paired || trust.peer.worldId !== target.worldId) throw localFailure('ACCESS_DENIED');
      return { peer: trust.peer, connectionGeneration: trust.connectionGeneration, trustVersion: trust.version,
        sourceGeneration: 1, commandVersions: versions };
    },
    async send(target, generation, wire) {
      if (wire.target.worldId !== B.worldId || target.worldId !== B.worldId || generation !== hello.connectionGeneration)
        throw localFailure('PEER_IDENTITY_MISMATCH');
      if (versions[wire.method] !== 1) throw localFailure('PROTOCOL_UNSUPPORTED');
      requests.push({ id: wire.commandId, method: wire.method, payload: wire.params.payload });
      await before?.(wire.method, wire.commandId);
      const reply = await receiver.incoming({ hello, method: wire.method, payload: wire.params.payload });
      if (dropAck && wire.commandId === 'first' && wire.method === 'devices.receiveMail') { dropAck = false; throw localFailure('EFFECT_UNKNOWN'); }
      return reply;
    },
  };
  const wake = vi.fn();
  const receiver = peerMailWriter({ ...b, mailbox: worldPeerMail(b.db, B, b.writer, b.commit), transport,
    state: state(), sourceGeneration: 1, publish() {}, wake });
  const makeSender = () => peerMailWriter({ ...a, mailbox: worldPeerMail(a.db, A, a.writer, a.commit), transport,
    state: state(), sourceGeneration: 1, publish() {}, wake() {}, scheduleRetry: () => () => {} });
  let sender = makeSender();
  function queue(commandId: string) {
    const result = execute(a.writer, { protocolMajor: 1, method: 'conversation.send', commandId, target: A,
      params: { destination: B, message: { conversationId: '稿件', messageId: commandId, body: '第 ' + commandId + ' 份',
        recipients: [editor(B)] } } }, a.owner, peerSendHandler(sender.services));
    if ('error' in result) throw Error(JSON.stringify(result.error));
    return result.result as PeerMailRecord;
  }
  const status = (mail: PeerMailRecord) => a.commit('test.status', tx =>
    tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(mail) })?.value.status);
  const restart = () => { sender.close(); sender = makeSender(); };
  const kick = () => sender.kick();
  onTestFinished(async () => {
    sender.close(); receiver.close();
    try { await Promise.all([a.close(), b.close()]); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  return { a, b, receiver, status, hello, queue, kick, restart, requests, wake };
}

it.each([true, false])('recovers a lost receipt after restart with original lookup supported=%s', async supportsLookup => {
  const { b, status, queue, kick, restart, requests, wake } = pairedMail(supportsLookup);
  const original = queue('first');
  await kick();
  expect(status(original)).toBe('possiblySent');
  expect(wake).toHaveBeenCalledTimes(1);
  restart();
  const next = queue('second');
  await kick();
  const originalCalls = requests.filter(r => r.id === original.commandId);
  expect(originalCalls.map(r => r.method)).toEqual(supportsLookup
    ? ['devices.receiveMail', 'devices.lookupMail'] : ['devices.receiveMail']);
  if (supportsLookup) expect(originalCalls[1]?.payload).toEqual(original);
  expect(status(original)).toBe(supportsLookup ? 'confirmed' : 'possiblySent');
  expect(status(next)).toBe('confirmed');
  expect(wake).toHaveBeenCalledTimes(2);
  expect(b.db.prepare("SELECT id FROM current_rows WHERE domain='conversations.message' ORDER BY id").all())
    .toEqual([{ id: 'first' }, { id: 'second' }]);
});

it('looks up an absent original without reserving its key or changing the receiver watermark', async () => {
  const { b, receiver, hello, queue, wake } = pairedMail(true);
  const mail = queue('unreceived');
  const before = watermark(b.db);
  const query = () => receiver.incoming({ hello, method: 'devices.lookupMail', payload: mail });
  expect(await query()).toEqual({ unknown: mail, connectionGeneration: hello.connectionGeneration });
  expect(await query()).toEqual({ unknown: mail, connectionGeneration: hello.connectionGeneration });
  expect(watermark(b.db)).toBe(before);
  expect(wake).not.toHaveBeenCalled();
});

it('keeps an unqualified offline error unknown even when the subsequent lookup finds nothing', async () => {
  const { queue, kick, restart, status, requests, wake } = pairedMail(true, (method, id) => {
    if (method === 'devices.receiveMail') throw localFailure('HOST_OFFLINE', id);
  });
  const original = queue('offline');
  await kick();
  expect(status(original)).toBe('possiblySent');
  restart();
  await kick();
  expect(requests.map(call => call.method)).toEqual(['devices.receiveMail', 'devices.lookupMail']);
  expect(status(original)).toBe('possiblySent');
  expect(wake).not.toHaveBeenCalled();
});

it('returns the first receipt to a legacy sender replaying its original envelope without waking the role again', async () => {
  const { b, receiver, hello, queue, kick, requests, wake } = pairedMail(false);
  const original = queue('first');
  await kick();
  const before = watermark(b.db);
  const replay = () => receiver.incoming({ method: 'devices.receiveMail', hello, payload: requests[0]!.payload });
  const first = await replay();
  expect(first).toMatchObject({ mail: { ...original, targetCommitSequence: before } });
  expect(await replay()).toEqual(first);
  expect(watermark(b.db)).toBe(before);
  expect(wake).toHaveBeenCalledOnce();
});

it('does not settle a late lookup over an explicit cancellation of the same original', async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { a, queue, kick, status, restart, wake } = pairedMail(true, async method => {
    if (method === 'devices.lookupMail') { entered.resolve(); await release.promise; }
  });
  const mail = queue('first');
  await kick();
  restart();
  const recovery = kick();
  await entered.promise;
  try {
    const cancelled = execute(a.writer, { protocolMajor: 1, commandId: 'cancel', method: 'devices.cancelMail',
      target: editor(A), params: mail }, a.owner, cancelPeerMailHandler);
    expect(cancelled).toMatchObject({ result: { status: 'needsReconciliation' } });
  } finally { release.resolve(); await recovery; }
  expect(status(mail)).toBe('needsReconciliation');
  expect(wake).toHaveBeenCalledOnce();
});

it('delivers the next letter in the same scan when the first receipt is lost or the receiver rejects that letter', async () => {
  const { a, status, queue, kick, requests, wake } = pairedMail(true, (method, id) => {
    if (method === 'devices.receiveMail' && id === 'rejected')
      throw { error: { code: 'ACCESS_DENIED', location: 'params.original.assignee' } };
  });
  const missing = queue('first'), denied = queue('rejected'), ready = queue('next');
  await kick();
  expect(status(missing)).toBe('possiblySent');
  expect(status(ready)).toBe('confirmed');
  expect(a.commit('test.disposition', tx => tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(denied) })?.value))
    .toMatchObject({ status: 'needsReconciliation', permanentError: 'ACCESS_DENIED' });
  expect(requests.map(r => r.id)).toEqual(['first', 'rejected', 'next']);
  expect(wake).toHaveBeenCalledTimes(2);
});
