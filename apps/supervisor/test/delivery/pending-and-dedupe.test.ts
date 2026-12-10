import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { peerCommandKey, peerParamsDigest, type PeerMailEnvelope } from '@rawdesk/contracts/devices';
import { A, B, all, finishLetter, peer, row, sites, wire, written, type Site } from '../support/peer-letters-fixture.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [{ trustRef }, { registerSessionToken, sessionCaller }, { put }] = await Promise.all(['packages/domains/privacy/src/device-trust.ts',
  'packages/command-runtime/src/session-caller.ts', 'apps/engine/src/execution/wake.ts'].map(load));

const C = { deviceId: 'device-c', instanceId: 'test-c', worldId: 'world-c' };

// The same letter reissued under another command, or by another paired world, with its message ID unchanged.
function reissue(envelope: PeerMailEnvelope, commandId: string, sourceSequence: number, body: string, source?: WorldAddress) {
  const sender = source ? { ...envelope.content.message.sender, ...source } : envelope.content.message.sender;
  const message = { ...envelope.content.message, commandId, body, sender, ...(source && { worldId: source.worldId }) };
  const content = { ...envelope.content, message };
  return { ...envelope, content, mail: { ...envelope.mail, ...(source && { source }), commandId, sourceSequence,
    paramsDigest: peerParamsDigest(content) } };
}

const failPublication = (site: Site) =>
  site.db.exec("CREATE TEMP TRIGGER g14_disk_full BEFORE INSERT ON main.memory_message_map BEGIN SELECT RAISE(ABORT, 'disk full'); END");

// A second role in the world with its own live session.
function reviewer(site: Site) {
  const role = { ...site.world, roleId: 'reviewer' };
  site.commit('fixture.reviewer', (tx: any) => {
    const ref = { domain: 'organization.world', id: site.world.worldId }, world = tx.readRow(ref);
    tx.apply({ rows: [
      { ref, expectedVersion: world.version, next: { version: world.version + 1, value: { ...world.value, roleIds: [...world.value.roleIds, role.roleId] } } },
      { ref: { domain: 'organization.role', id: role.roleId }, expectedVersion: 0, next: { version: 1, value: { displayName: 'Reviewer', scope: 'world', organization: { archived: false, values: { displayName: 'Reviewer', executionScope: { scope: 'world', worldId: site.world.worldId } } } } } },
      { ref: { domain: 'occupancy.current', id: role.roleId }, expectedVersion: 0, next: { version: 1, value: { occupancyGeneration: 1, sessionId: 'reviewer' } } },
    ] });
  });
  const tokenDigest = randomUUID();
  const token = { tokenDigest, sessionId: 'reviewer', role, execution: site.options.instance, occupancyGeneration: 1, revoked: false,
    scope: 'world', worldId: site.world.worldId, tree: { launchId: 'proof', treeId: 'tree', treeGeneration: 1 } };
  site.commit('fixture.session', (tx: any) => tx.apply(registerSessionToken(token, tokenDigest)));
  return sessionCaller(token);
}

const memory = (site: Site, messageId: string) => ({
  mapped: site.db.prepare('SELECT count(*) AS n FROM memory_message_map WHERE message_id=?').get(messageId),
  pending: site.db.prepare('SELECT count(*) AS n FROM memory_pending_sources WHERE message_id=?').get(messageId),
});

it('refuses a reused message ID from the same source while its letter is mapped or pending, and files another source under its own ID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-g14-dedupe-'));
  const { a, b, state, hello, close } = sites(root);
  const send = async (messageId: string) => {
    await a.call(wire('conversation.send', A, { destination: B, message: { scope: 'world', worldId: A.worldId, conversationId: 'g14-dup',
      messageId, body: '原信', recipients: [b.role] } }, 'g14-' + messageId));
    await a.mail.kick();
    return state.letters.at(-1)!;
  };
  const receive = (from: WorldAddress, envelope: PeerMailEnvelope) =>
    b.mail.incoming({ method: 'devices.receiveMail', hello: hello(from, B, 'control'), payload: envelope });
  try {
    // The first letter is finished: its transport rows are gone and only the memory mapping holds the ID.
    const first = await send('g14-dup');
    finishLetter(b, peerCommandKey(first.mail));
    await b.mail.kick();
    expect(state.processed).toHaveLength(1);
    expect(row(b.db, 'conversations.message', 'g14-dup')).toBeUndefined();
    expect(memory(b, 'g14-dup')).toEqual({ mapped: { n: 1 }, pending: { n: 0 } });
    let before = written(b.db);
    await expect(receive(A, reissue(first, 'g14-again', first.mail.sourceSequence + 1, '换命令重发')))
      .rejects.toMatchObject({ code: 'WRITE_CONFLICT', location: 'peer.messageId' });
    expect(written(b.db)).toEqual(before);

    // The second letter waits for its memory supplement after publication failed.
    failPublication(b);
    const pending = await send('g14-pend');
    b.db.exec('DROP TRIGGER temp.g14_disk_full');
    expect(memory(b, 'g14-pend')).toEqual({ mapped: { n: 0 }, pending: { n: 1 } });
    before = written(b.db);
    await expect(receive(A, reissue(pending, 'g14-pend-again', pending.mail.sourceSequence + 1, '换命令重发')))
      .rejects.toMatchObject({ code: 'WRITE_CONFLICT', location: 'peer.messageId' });
    expect(written(b.db)).toEqual(before);

    // An independent paired world may pick the same IDs; its letter gets a local ID and keeps the original as its source ID.
    b.commit('fixture.trust', (tx: any) => tx.apply({ rows: [{ ref: trustRef(C), expectedVersion: 0,
      next: { version: 1, value: { peer: peer(C), connectionGeneration: 1, paired: true, decisionId: 'paired' } } }] }));
    const other = reissue(first, first.mail.commandId, 1, '独立来稿', C);
    const ack = await receive(C, other);
    expect(ack).toMatchObject({ state: 'inFlight', confirmedThrough: 1 });
    const filed = row(b.db, 'devices.peerLetter', peerCommandKey(other.mail));
    expect(filed).toMatchObject({ sourceMessageId: 'g14-dup' });
    expect(filed.messageId).not.toBe('g14-dup');
    expect(row(b.db, 'conversations.message', filed.messageId)).toMatchObject({ body: '独立来稿', sender: { worldId: C.worldId } });
    // The same source cannot take that local ID again under another command.
    before = written(b.db);
    await expect(receive(C, reissue(other, 'g14-other-again', 2, '再换命令', C)))
      .rejects.toMatchObject({ code: 'WRITE_CONFLICT', location: 'peer.messageId' });
    expect(written(b.db)).toEqual(before);
  } finally {
    try { await close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 5_000);

it('serves a pending return’s attachment and delivery to its parties and refuses a role sealed from it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-g14-pending-'));
  const { a, b, state, close } = sites(root);
  try {
    const { remoteOriginal: original } = await a.call(wire('assignments.dispatch', a.role, { dispatch: { workspace: a.workspace,
      conversationId: 'g14-work', messageId: 'g14-brief', body: '请交稿', offeredTo: b.role } }, 'g14-dispatch'));
    await a.mail.kick();
    const bytes = Buffer.alloc(4096, 0x51);
    const asset = await b.source(bytes);
    // The return arrives while the sending world's memory publication fails, so it waits for its supplement.
    failPublication(a);
    await b.call(wire('assignments.deliver', b.role, { original, attachments: [asset], delivery: { assignmentId: original.assignmentId,
      messageId: 'g14-done', body: '交稿', artifacts: [], reported: { tests: [{ command: 'proofread', result: 'passed' }] } } }, 'g14-deliver'));
    await b.mail.kick();
    const [returned] = all(a.db, 'devices.peerInbox');
    const id = peerCommandKey(returned);
    state.chunks = true;
    const ready = Promise.withResolvers<void>();
    const incoming = a.artifacts.incoming;
    a.artifacts.incoming = async (...args: Parameters<typeof incoming>) => {
      const result = await incoming(...args);
      if (row(a.db, 'devices.peerLetter', id)?.attachments?.[0]?.state === 'ready') ready.resolve();
      return result;
    };
    try {
      b.artifacts.changed({ state: 'online', peer: peer(A), trustVersion: 1, connectionGeneration: 1 });
      await ready.promise;
    } finally {
      a.artifacts.incoming = incoming;
    }
    a.db.exec('DROP TRIGGER temp.g14_disk_full');
    const { messageId } = row(a.db, 'devices.peerLetter', id);
    expect(memory(a, messageId)).toEqual({ mapped: { n: 0 }, pending: { n: 1 } });

    const byNumber = { source: B, sourceGeneration: 1, commandId: 'g14-deliver' };
    const file = (caller?: object) => a.call(wire('artifacts.read', A, { asset }), caller);
    const view = (caller?: object) => a.call(wire('assignments.read', a.role, { assignmentId: original.assignmentId }), caller);
    const status = (caller?: object) => a.call(wire('conversation.deliveryStatus', a.role, byNumber), caller);
    const readable = async (caller?: object) => {
      expect(await file(caller)).toMatchObject({ bytesBase64: bytes.toString('base64'), complete: true });
      const work = await view(caller);
      expect(work.deliveries).toMatchObject([{ delivery: { commandId: 'g14-deliver' }, message: { messageId, body: '交稿' } }]);
      expect(work.attachments).toEqual([asset]);
      expect((await status(caller)).peerDeliveries).toMatchObject([{ state: 'inFlight', attachments: [{ asset, state: 'ready' }] }]);
    };
    const editor = a.session(), outsider = reviewer(a);
    await readable();
    await readable(editor);
    // Same-world roles read the pending letter until a blind reply citing it seals it from roles outside the reply.
    await readable(outsider);
    a.commit('fixture.blind', (tx: any) => put(tx, { domain: 'conversations.blindReply', id: 'g14-blind' }, {
      conversationId: 'g14-jury', replyId: 'g14-blind', memberVersion: 1, author: { ...A, kind: 'role', subjectId: a.role.roleId },
      collector: { ...A, kind: 'role', subjectId: a.role.roleId }, body: '盲评',
      sourceRefs: [{ holder: { deviceId: A.deviceId, instanceId: A.instanceId }, sourceId: messageId }],
      receipt: { commandId: 'g14-blind', commitSequence: tx.commitSequence } }));
    await expect(file(outsider)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const sealed = await view(outsider);
    expect(sealed.deliveries).toHaveLength(1);
    expect(sealed.deliveries[0]).not.toHaveProperty('message');
    expect(sealed).not.toHaveProperty('attachments');
    expect(await status(outsider)).not.toHaveProperty('peerDeliveries');
    await readable();
    await readable(editor);
    expect(memory(a, messageId)).toEqual({ mapped: { n: 0 }, pending: { n: 1 } });
  } finally {
    try { await close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 5_000);
