import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { cancelPeerMailHandler } from '@rawdesk/command-runtime/peer-outbox';
import { peerOutboxKey, type PeerHello, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { companyPeerMail } from '../../../src/execution/peer-receive.js';
import { peerMailWriter, peerMailCommits } from '../../../src/execution/peer-mail.js';
import { A, B, editor, pairPorts, proofCompany, state } from '../task-18/fixture.js';

it('settles both cancellation outcomes and keeps delivering to a peer with an older method set', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-fxa-mail-'));
  const a = proofCompany(root, A), b = proofCompany(root, B);
  const identity = ({ companyId, ...address }: typeof A) => ({ mode: 'company' as const, companyId, address, fingerprint: 'f'.repeat(64) });
  const link = { source: A, target: B, sourceGeneration: 1, connectionGeneration: 1 };
  const delivery = (s: typeof a) => companyPeerMail(s.db, s.company, s.writer, s.commit);
  const left = delivery(a), right = delivery(b);
  const wake = vi.fn(), writer = peerMailCommits(a.writer, wake);
  const hello: PeerHello = { source: identity(A), target: identity(B), protocolMajors: [1], channel: 'control', sourceGeneration: 1, connectionGeneration: 1 };
  const calls: string[] = [];
  let supportsReconcile = false;
  const transport = { async control() { return { peer: identity(B), ...link, trustVersion: 1,
    commandVersions: { 'devices.receiveMail': 1, 'devices.reconcileMail': Number(supportsReconcile) } }; },
    async send(target, generation, wire) {
      expect(target).toEqual(B); expect(generation).toBe(link.connectionGeneration);
      calls.push(wire.commandId + '/' + wire.method);
      if (wire.commandId === 'invalid') throw { error: { code: 'INVALID_ARGUMENT', location: 'peer.envelope' } };
      return receiver.incoming({ method: wire.method, payload: wire.params.payload, hello });
    } } satisfies Parameters<typeof peerMailWriter>[0]['transport'];
  const receiver = peerMailWriter({ ...b, sourceGeneration: 1, state: state(), mailbox: right, publish() {}, wake() {}, transport });
  const sender = peerMailWriter({ ...a, sourceGeneration: 1, state: state(), mailbox: left, publish() {}, wake() {}, transport });
  function queue(commandId: string) {
    const r = execute(writer, { protocolMajor: 1, commandId, method: 'conversation.send', target: A,
      params: { destination: B, message: { messageId: commandId, conversationId: 'desk', body: 'draft', recipients: [editor(B)], mentions: [editor(B)] } } },
    a.owner, peerSendHandler(sender.services));
    if ('error' in r) throw r;
    return r.result as PeerMailRecord;
  }
  function cancel(mail: PeerMailRecord) {
    wake.mockClear();
    const r = execute(writer, { protocolMajor: 1, commandId: 'cancel/' + mail.commandId, method: 'devices.cancelMail', target: editor(A),
      params: mail }, a.owner, cancelPeerMailHandler);
    expect(r).toMatchObject({ result: { status: 'needsReconciliation' } });
    expect(wake).toHaveBeenCalledOnce();
  }
  const status = (m: PeerMailRecord) => a.commit('test.read', tx => tx.readRow({ domain: 'devices.peerSendState', id: peerOutboxKey(m) })!.value);
  try {
    pairPorts(a, [identity(B)]); pairPorts(b, [identity(A)]);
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
    supportsReconcile = true;
    await sender.kick();
    expect(status(lost).status).toBe('cancelled'); expect(status(filed).status).toBe('confirmed');
    expect(right.reconcile({ ...link, connectionGeneration: 2 }, lost)).toEqual({ cancelled: lost, connectionGeneration: 2 });
    await expect(right.receive(link, delayed)).rejects.toMatchObject({ code: 'WRITE_CONFLICT', location: 'commandId' });
    expect(calls.filter(c => c.startsWith('invalid/'))).toEqual(['invalid/devices.receiveMail']);
    expect(a.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_json->>'$.kind'='devices.deliveryChanged' AND event_json->>'$.commandId'='lost'").get()?.n).toBe(3);
  } finally { sender.close(); receiver.close(); await a.close(); await b.close(); rmSync(root, { recursive: true, force: true }); }
});
