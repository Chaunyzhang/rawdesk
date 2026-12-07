import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, it } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { checkPeerIdentity, peerParamsDigest, sameWorld, type PeerIdentity, type PeerMailEnvelope } from '@rawdesk/contracts/devices';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { failure } from '../../../src/execution/broker.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { A, B, editor, proofWorld } from '../task-9/fixture.js';
import { consumeOpenPermit } from '../../../src/execution/dispatch.js';
import { fixture, opened, route } from '../task-21/fixture.js';

function device({ worldId, ...address }: WorldAddress) {
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = spkiFingerprint(spki);
  const peer: PeerIdentity = { mode: 'world', worldId, address, fingerprint };
  return { peer, identity: { key, publicKey: spki, fingerprint } };
}

function authorized(peer: PeerIdentity, operations: LanPorts['operations'], deliver: LanPorts['deliver']): LanPorts {
  let connectionGeneration = 1;
  return {
    operations, deliver, read: () => ({ peer, version: 1, paired: true, connectionGeneration }),
    reconnect(subject, world) {
      const error = checkPeerIdentity(peer, subject.peer, world);
      if (error) throw localFailure(error);
      if (subject.connectionGeneration <= connectionGeneration) throw localFailure('WRITE_CONFLICT');
      connectionGeneration = subject.connectionGeneration;
      return { connectionGeneration, trustVersion: 1 };
    },
    require(subject, world, binding) {
      const error = checkPeerIdentity(peer, subject.peer, world);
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
  const target = proofWorld(root, B);
  const mailbox = worldPeerMail(target.db, B, target.writer, target.commit);
  const mailOnly = { 'devices.receiveMail': { kind: 'command', version: 1 } } as const;
  const older = createLanNode(right.peer, right.identity, authorized(left.peer, mailOnly, async function* (_kind, request, hello) {
    if (hello.source.mode !== 'world' || hello.target.mode !== 'world' ||
      !sameWorld(request.target as WorldAddress, B)) throw localFailure('ACCESS_DENIED');
    const link = { source: { ...hello.source.address, worldId: hello.source.worldId! },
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
      scope: 'world' as const, worldId: A.worldId, conversationId: 'office', messageId: 'marked-message',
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

it('rejects the old remote launch permit on a new generation and keeps its single recorded consumption', () => {
  const f = fixture();
  try {
    const { launch, round, permit, budget } = opened(f);
    const context = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.peerOpenContext' AND id=?").get(round.attemptId);
    const { open } = JSON.parse(String(context?.value_json)) as { open: { inputs: RemoteOpenRound['inputs'] } };
    const frame: RemoteOpenRound = { kind: 'execution.openRound', launch, inputs: open.inputs };
    const link = { ...route(1, launch.header.engineLaunchId, launch.permit.binding.accountRef) };
    expect(checkRemoteOpenRound(link, launch, frame)).toBeUndefined();
    expect(checkRemoteOpenRound({ ...link, commandVersions: {} }, launch, frame)).toBe('PROTOCOL_UNSUPPORTED');
    const reconnected = { ...link, connectionGeneration: 2 };
    expect(checkRemoteOpenRound(reconnected, launch, frame)).toBe('WRITE_CONFLICT');
    expect(checkRemoteOpenRound(reconnected, launch, {
      ...frame, launch: { ...launch, header: { ...launch.header, connectionGeneration: 2 } },
    })).toBe('WRITE_CONFLICT');
    expect(f.write(tx => consumeOpenPermit(tx, budget, permit))).toBe('alreadyUsed');
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='budget.permitUse'").all()).toEqual([{ id: permit.permitId }]);
  } finally { f.db.close(); }
});
