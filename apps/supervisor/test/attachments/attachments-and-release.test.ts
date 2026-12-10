import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { peerCommandKey, peerOutboxKey } from '@rawdesk/contracts/devices';
import { A, B, all, completePeerLetter, finishLetter, peer, peerSendReleased, row, sites, wire, written } from '../support/peer-letters-fixture.js';

it('releases the sent letter only after the processed acknowledgement and a ready attachment, and refuses conflicting reports without writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-g14-release-'));
  const { a, b, state, hello, close } = sites(root);
  try {
    const asset = await a.source(Buffer.alloc(256, 0x47));
    await a.call(wire('assignments.dispatch', a.role, { dispatch: { workspace: a.workspace, conversationId: 'g14-files',
      messageId: 'g14-brief', body: '附件随信', offeredTo: b.role }, attachments: [asset] }, 'g14-dispatch'));
    await a.mail.kick();
    const [received] = all(b.db, 'devices.peerInbox');
    const id = peerCommandKey(received), sent = peerOutboxKey(received);
    const attempt = (position: object) => () => b.commit('test.finishLetter', (tx: any) => completePeerLetter(tx, id, position));
    const untouched = written(b.db);
    // The receiver cannot finish while the attachment is still pending, nor before the original target commit.
    expect(attempt({ commitSequence: received.targetCommitSequence + 50, ordinal: 0 }))
      .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'peer.completedPosition' }));
    expect(written(b.db)).toEqual(untouched);

    state.chunks = true;
    const uploadReady = Promise.withResolvers<void>();
    const mailIncoming = a.mail.incoming;
    a.mail.incoming = async (...args: Parameters<typeof mailIncoming>) => {
      const result = await mailIncoming(...args);
      if (row(a.db, 'devices.peerSendState', sent)?.attachments?.[0]?.state === 'ready') uploadReady.resolve();
      return result;
    };
    try {
      a.artifacts.changed({ state: 'online', peer: peer(B), trustVersion: 1, connectionGeneration: 1 });
      await uploadReady.promise;
    } finally {
      a.mail.incoming = mailIncoming;
    }
    const readyOnly = row(a.db, 'devices.peerSendState', sent);
    expect(readyOnly).not.toHaveProperty('completedPosition');
    expect(peerSendReleased(readyOnly, row(a.db, 'devices.peerSentLetter', sent))).toBe(false);
    const ready = written(b.db);
    expect(attempt({ commitSequence: received.targetCommitSequence - 1, ordinal: 0 }))
      .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'peer.completedPosition' }));
    expect(written(b.db)).toEqual(ready);

    // The sender's transport row is gone before the processed report arrives.
    a.db.prepare("DELETE FROM outbox WHERE kind='devices.peerMail'").run();
    const finished = finishLetter(b, id);
    const repeat = written(b.db);
    attempt(finished.position)();
    expect(written(b.db)).toEqual(repeat);
    expect(attempt({ ...finished.position, ordinal: 1 }))
      .toThrow(expect.objectContaining({ code: 'WRITE_CONFLICT', location: 'peer.completedPosition' }));
    expect(written(b.db)).toEqual(repeat);

    await b.mail.kick();
    const ack = state.processed.at(-1)!;
    expect(ack).toMatchObject({ state: 'processed', completedPosition: finished.position, attachments: [{ asset, state: 'ready' }] });
    expect(ack).not.toHaveProperty('roles');
    const confirmed = row(a.db, 'devices.peerSendState', sent);
    expect(confirmed).toMatchObject({ status: 'confirmed', completedPosition: finished.position, attachments: [{ asset, state: 'ready' }] });
    expect(confirmed).not.toHaveProperty('roles');
    expect(peerSendReleased(confirmed, row(a.db, 'devices.peerSentLetter', sent))).toBe(true);
    // The completion event still reaches the sending role's activity without the outbox payload.
    const event = a.db.prepare(`SELECT event_id FROM events WHERE event_json ->> '$.kind'='devices.deliveryChanged'
      AND event_json ->> '$.data.state'='processed'`).all();
    expect(event).toHaveLength(1);
    expect(a.db.prepare('SELECT role_id FROM activity_role_events WHERE event_id=?').all(event[0]!.event_id)).toEqual([{ role_id: a.role.roleId }]);

    // Replays at the writer: the same report and a late in-flight report are no-ops; the rest are refused.
    const incoming = (payload: object) => a.mail.incoming({ method: 'devices.acknowledgeMail', hello: hello(B, A, 'control'), payload });
    const before = written(a.db);
    const { completedPosition: _position, ...common } = ack;
    expect(await incoming(ack)).toEqual({ received: true });
    expect(await incoming({ ...common, state: 'inFlight' })).toEqual({ received: true });
    expect(written(a.db)).toEqual(before);
    for (const [payload, code, location] of [
      [{ ...ack, mail: { ...ack.mail, paramsDigest: 'f'.repeat(64) } }, 'WRITE_CONFLICT', 'peer.acknowledgement'],
      [{ ...ack, completedPosition: { ...finished.position, ordinal: 1 } }, 'WRITE_CONFLICT', 'peer.completedPosition'],
      [{ ...ack, completedPosition: { commitSequence: received.targetCommitSequence - 1, ordinal: 0 } }, 'INVALID_ARGUMENT', 'peer.completedPosition'],
      [{ ...ack, mail: { ...ack.mail, target: { ...B, worldId: 'elsewhere' } } }, 'PEER_IDENTITY_MISMATCH', 'peer.outbox'],
    ] as const) {
      await expect(incoming(payload)).rejects.toMatchObject({ code, location });
    }
    expect(written(a.db)).toEqual(before);
    expect(row(a.db, 'devices.peerSendState', sent)).toEqual(confirmed);
  } finally {
    try { await close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 5_000);

it('keeps the receiver’s finished letter after a permanent report failure and after unpairing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-g14-keep-'));
  const { a, b, state, close } = sites(root);
  try {
    await a.call(wire('conversation.send', A, { destination: B, message: { scope: 'world', worldId: A.worldId, conversationId: 'g14-note', messageId: 'g14-note',
      body: '只有正文', recipients: [b.role] } }, 'g14-note'));
    await a.mail.kick();
    const [received] = all(b.db, 'devices.peerInbox');
    const id = peerCommandKey(received), sent = peerOutboxKey(received);
    state.online = false;
    const finished = finishLetter(b, id);
    // The sender no longer holds its letter record, so it refuses the report as a permanent error.
    a.db.prepare("DELETE FROM current_rows WHERE domain='devices.peerSentLetter' AND id=?").run(sent);
    state.online = true;
    await b.mail.kick();
    expect(all(b.db, 'devices.peerReceiptReport')).toEqual([{ through: expect.any(Number), permanentError: 'INVALID_ARGUMENT' }]);
    const original = { source: A, sourceGeneration: 1, commandId: received.commandId };
    const read = async () => {
      const byNumber = await b.call(wire('conversation.deliveryStatus', b.role, original));
      expect(byNumber.peerDeliveries).toMatchObject([{ state: 'processed', completedPosition: finished.position }]);
      expect(byNumber.peerDeliveries[0]).not.toHaveProperty('roles');
      expect(await b.call(wire('conversation.deliveryStatus', b.role, { commandId: received.commandId }))).toMatchObject({
        messages: [], processed: [{ messageId: finished.messageId, conversationId: finished.conversationId, completedPosition: finished.position }] });
      expect(row(b.db, 'devices.peerLetter', id)).toMatchObject({ completedPosition: finished.position });
    };
    await read();
    b.trust(false, 1);
    await read();
  } finally {
    try { await close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 5_000);
