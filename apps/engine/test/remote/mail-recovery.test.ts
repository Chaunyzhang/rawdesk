import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, vi } from 'vitest';
import { acknowledgePeerMail, peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { peerOutboxKey, type AuthenticatedMailLink, type CancelPeerMailParams,
  type PeerMailAcknowledgement, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import type { PendingOriginal, PendingRecovery } from '../../src/execution/pending-recovery.js';
import { worldPeerMail } from '../../src/execution/peer-receive.js';
import { A, B, editor, proofWorld } from '../support/attachments-world.js';

type Letter = PendingOriginal<'peerMail', PeerMailRecord> & { readonly sendState: 'queued' | 'possiblySent' };
type Evidence = PeerMailAcknowledgement | { queuedAtVersion: number };
type CancelMail = { method: 'devices.cancelMail'; params: CancelPeerMailParams };
type Mailbox = ReturnType<typeof worldPeerMail>;

function receiptAdapter(sender: Pick<Mailbox, 'index'>, receiver: Pick<Mailbox, 'lookup'>,
  link: AuthenticatedMailLink): PendingRecovery<Letter, Evidence, CancelMail> {
  return {
    register(tx, original) {
      const id = peerOutboxKey(original.identity);
      const row = tx.readRow({ domain: 'devices.peerSendState', id });
      if (isDeepStrictEqual(tx.world, original.world) && original.originalId === original.identity.commandId &&
          original.generation === original.identity.sourceGeneration && row?.version === original.version &&
          row.value.status === original.sendState &&
          isDeepStrictEqual(tx.readRow({ domain: 'devices.peerOutbox', id })?.value, original.identity)) return original;
    },
    async lookup(original) {
      if (original.sendState === 'queued') {
        const { source, target, sourceGeneration, commandId } = original.identity;
        return { original, observation: { state: 'actionable', evidence: { queuedAtVersion: original.version },
          action: { method: 'devices.cancelMail', params: { source, target, sourceGeneration, commandId } } } };
      }
      const receipt = receiver.lookup(link, original.identity);
      return { original, observation: receipt ? { state: 'received', evidence: receipt } : { state: 'unknown' } };
    },
    settle(tx, { original, observation }) {
      if (!this.register(tx, original)) return 'stale';
      if (observation.state !== 'received') return 'unchanged';
      if (!('mail' in observation.evidence) || peerOutboxKey(observation.evidence.mail) !== peerOutboxKey(original.identity)) return 'stale';
      acknowledgePeerMail(tx, sender.index, link, observation.evidence);
      return 'applied';
    },
  };
}

it('looks up an in-flight letter without sending again and files its late receipt once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-f01-mail-'));
  const stores: ReturnType<typeof proofWorld>[] = [];
  try {
    const a = proofWorld(root, A); stores.push(a);
    const b = proofWorld(root, B); stores.push(b);
    const left = worldPeerMail(a.db, A, a.writer, a.commit), right = worldPeerMail(b.db, B, b.writer, b.commit);
    const link = { source: A, target: B, sourceGeneration: 2, connectionGeneration: 3 };
    const queued = execute(a.writer, { protocolMajor: 1, commandId: 'original-letter', method: 'conversation.send', target: A,
      params: { destination: B, message: { conversationId: 'desk', messageId: 'letter', body: '给编辑的来信', recipients: [editor(B)] } } },
    a.owner, peerSendHandler({ index: left.index, route: (_tx, target) => isDeepStrictEqual(target, B) ? link : undefined }));
    if ('error' in queued) throw queued.error;
    const mail = queued.result as PeerMailRecord;
    const id = peerOutboxKey(mail);
    const adapter = receiptAdapter(left, right, link);
    const register = (sendState: Letter['sendState']) => a.commit('test.register', tx => adapter.register(tx, {
      domain: 'peerMail', world: A, originalId: mail.commandId, identity: mail, generation: mail.sourceGeneration,
      version: tx.readRow({ domain: 'devices.peerSendState', id })!.version, evidenceRefs: [mail.paramsDigest], sendState }))!;
    const queuedDecision = await adapter.lookup(register('queued'));
    expect(queuedDecision.observation).toMatchObject({ state: 'actionable', action: { method: 'devices.cancelMail',
      params: { source: A, target: B, sourceGeneration: 2, commandId: 'original-letter' } } });
    // Hold the single envelope in transit while the receiver still has no receipt for its original number.
    const send = vi.spyOn(left, 'prepare');
    const inFlight = left.prepare(link, id)!;
    expect(a.commit('test.settle', tx => adapter.settle(tx, queuedDecision))).toBe('stale');
    const original = register('possiblySent');
    const beforeLookup = [watermark(a.db), watermark(b.db)];
    const missing = await adapter.lookup(original);
    expect(missing.observation.state).toBe('unknown');
    expect(a.commit('test.settle', tx => adapter.settle(tx, missing))).toBe('unchanged');
    expect([watermark(a.db), watermark(b.db)]).toEqual(beforeLookup);
    await right.receive(link, inFlight);
    const found = await adapter.lookup(original);
    expect(found.observation.state).toBe('received');
    const settle = () => a.commit('test.settle', tx => adapter.settle(tx, found));
    expect(settle()).toBe('applied');
    const sent = a.db.prepare("SELECT value_json ->> '$.status' AS status FROM current_rows WHERE domain='devices.peerSendState' AND id=?").get(id);
    expect(sent?.status).toBe('confirmed');
    const filed = watermark(a.db);
    expect(settle()).toBe('stale');
    expect(watermark(a.db)).toBe(filed);
    expect(left.index.intent(id)?.mail.commandId).toBe('original-letter');
    expect(b.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='devices.peerInbox'").get()?.n).toBe(1);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    try { await Promise.all(stores.map(store => store.close())); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});
