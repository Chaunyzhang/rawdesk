import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, it } from 'vitest';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import { checkPeerIdentity, peerParamsDigest, sameCompany, type PeerIdentity, type PeerMailEnvelope } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { failure } from '../../../src/execution/broker.js';
import { companyPeerMail } from '../../../src/execution/peer-receive.js';
import { A, B, editor, proofCompany } from '../task-9/fixture.js';

function device({ companyId, ...address }: CompanyAddress) {
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = spkiFingerprint(spki);
  const peer: PeerIdentity = { mode: 'company', companyId, address, fingerprint };
  return { peer, identity: { key, publicKey: spki, fingerprint } };
}

function authorized(peer: PeerIdentity, operations: LanPorts['operations'], deliver: LanPorts['deliver']): LanPorts {
  let connectionGeneration = 1;
  return {
    operations, deliver, read: () => ({ peer, version: 1, paired: true, connectionGeneration }),
    reconnect(subject, company) {
      const error = checkPeerIdentity(peer, subject.peer, company);
      if (error) throw localFailure(error);
      if (subject.connectionGeneration <= connectionGeneration) throw localFailure('WRITE_CONFLICT');
      connectionGeneration = subject.connectionGeneration;
      return { connectionGeneration, trustVersion: 1 };
    },
    require(subject, company, binding) {
      const error = checkPeerIdentity(peer, subject.peer, company);
      if (error) throw localFailure(error);
      if (binding.connectionGeneration !== connectionGeneration || subject.connectionGeneration !== connectionGeneration ||
        binding.trustVersion !== 1) throw localFailure('WRITE_CONFLICT');
    },
    exchange() { throw Error('Fixture already paired'); }, observe() {}, disconnect() {}, changed() {},
  };
}

it('uses the negotiated mail intersection and rejects a receipt from an older connection generation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-s3-22-mixed-'));
  const left = device(A), right = device(B);
  const target = proofCompany(root, B);
  const mailbox = companyPeerMail(target.db, B, target.writer, target.commit);
  const mailOnly = { 'devices.receiveMail': { kind: 'command', version: 1 } } as const;
  const older = createLanNode(right.peer, right.identity, authorized(left.peer, mailOnly, async function* (_kind, request, hello) {
    if (hello.source.mode !== 'company' || hello.target.mode !== 'company' ||
      !sameCompany(request.target as CompanyAddress, B)) throw localFailure('ACCESS_DENIED');
    const link = { source: { ...hello.source.address, companyId: hello.source.companyId! },
      target: B, connectionGeneration: hello.connectionGeneration, sourceGeneration: hello.sourceGeneration };
    try { yield await mailbox.receive(link, request.params.payload as PeerMailEnvelope<'wire'>); }
    catch (error) { throw failure(error, request.commandId); }
  }));
  const current = createLanNode(left.peer, left.identity, authorized(right.peer,
    { ...mailOnly, 'artifacts.chunk.open': { kind: 'chunk', version: 1 } },
    async function* () { throw Error('Unexpected inbound test operation'); }), () => {
    const [a, b] = duplexPair();
    a.once('close', () => b.destroy());
    b.once('close', () => a.destroy());
    older.acceptStream(b);
    return a;
  }, 7);
  try {
    const commandId = 'same-mail';
    const content = { kind: 'message' as const, attachments: [], message: {
      scope: 'company' as const, companyId: A.companyId, conversationId: 'office', messageId: 'marked-message',
      commandId, commitSequence: 11, memberVersion: 1, recipients: [editor(B)], body: 'compatibility-marker',
      sender: { ...A, kind: 'role' as const, subjectId: editor(A).roleId },
    } };
    const mail = { source: A, target: B, commandId, sourceGeneration: 7, sourceSequence: 1,
      sourceCommitSequence: 11, paramsDigest: peerParamsDigest(content) };
    const signal = AbortSignal.timeout(3500);
    await current.connect('wss://peer.invalid', right.peer, 2);
    expect(current.control(right.peer)?.commandVersions).toEqual({ 'devices.receiveMail': 1 });
    await expect(current.request(right.peer, 'chunk', { protocolMajor: 1, commandId, target: B,
      method: 'artifacts.chunk.open', params: {} }, Buffer.alloc(0), signal))
      .rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    const send = (connectionGeneration: number) => current.request(right.peer, 'command', {
      protocolMajor: 1, target: B, method: 'devices.receiveMail', commandId,
      params: { payload: { protocolMajor: 1, connectionGeneration, mail, content } },
    }, undefined, signal);
    const first = await send(2);
    expect(first).toMatchObject({ mail: { commandId, sourceSequence: 1, targetCommitSequence: expect.any(Number) }, confirmedThrough: 1 });
    current.disconnect(right.peer);
    await current.connect('wss://peer.invalid', right.peer, 3);
    await expect(send(2)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await send(3)).toMatchObject({ ...(first as object), connectionGeneration: 3 });
    expect(target.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.message'").get()?.n).toBe(1);
  } finally {
    try { await Promise.allSettled([current.close(), older.close()]); }
    finally { try { await target.close(); } finally { rmSync(root, { recursive: true, force: true }); } }
  }
});
