import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { BroadcastChannel } from 'node:worker_threads';
import { completePeerLetter, type PeerFiledLetter } from '@rawdesk/command-runtime/peer-inbox';
import { peerSendReleased, type PeerSendEvidence, type PeerSentLetter } from '@rawdesk/command-runtime/peer-outbox';
import type { AuthenticatedCaller, TransactionPort, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { type FactPosition, type WorldAddress, type Message, type RoleAddress } from '@rawdesk/contracts/base';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { consumedTransport, recordDelivery, queuedDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { collectControlEvent } from '../execution/round-activity.js';
import { applyPendingCollection, reconcilePending, type PendingSourceRow, type ReconcileMemoryEntry } from '../memory/consume-final.js';
import type { FinalReaders } from './final-reader.js';
import { type Start, configurationBytes } from './writer-config.js';
import { collectRoundNotice, type DraftSink, type RoundNotice } from './round-updates.js';

const messageKey = (id: string) => Buffer.from(JSON.stringify(['conversations.message', id]));

export type CompletedLetter = { messageId: string; position: FactPosition; deletedRows: number };

// Rechecks registered letters in one later world write transaction. A letter whose every dependency is released
// loses its envelope, per-role transport rows and handed-over payloads there, next to an immutable completion
// position. Any other letter only has its review consumed; its next dependency change registers it again.
export function letterCompletion(db: DatabaseSync, world: WorldAddress) {
  const queued = db.prepare('SELECT 1 FROM mail_completion_reviews LIMIT 1');
  const reviews = db.prepare('SELECT message_id FROM mail_completion_reviews LIMIT 100');
  const filed = db.prepare(`SELECT id FROM current_rows WHERE domain='devices.peerLetter' AND value_json ->> '$.messageId'=?`);
  const sent = db.prepare(`SELECT id FROM current_rows WHERE domain='devices.peerSentLetter' AND value_json ->> '$.messageId'=?`);
  const unpublished = db.prepare('SELECT 1 FROM memory_pending_sources WHERE message_id=? LIMIT 1');

  function released(tx: WriteTransaction, mail: Message) {
    // Memory holds this letter's exact original; its relations and permissions commit with the mapping.
    const origin = tx.readMessageOrigin!(mail.messageId);
    if (!origin || origin.pending || unpublished.get(mail.messageId)) return;
    const original = tx.readRow({ domain: 'memory.original', id: origin.recordId! })?.value as OriginalRecord | undefined;
    if (original?.body !== mail.body) return;
    const transport = consumedTransport(tx, world, mail);
    if (!transport) return;
    // A received letter records its terminal state on the device once every attachment is handed over.
    const received: string[] = [];
    for (const { id } of filed.all(mail.messageId) as { id: string }[]) {
      const letter = tx.readRow({ domain: 'devices.peerLetter', id })!.value as PeerFiledLetter;
      if (letter.attachments.some(item => item.state !== 'ready')) return;
      received.push(id);
    }
    // Each sent route holds its outbox payload until the receiver has processed it or the route was cancelled.
    const outbox: string[] = [];
    for (const { id } of sent.all(mail.messageId) as { id: string }[]) {
      const state = tx.readRow({ domain: 'devices.peerSendState', id })!.value as PeerSendEvidence;
      const letter = tx.readRow({ domain: 'devices.peerSentLetter', id })!.value as PeerSentLetter;
      if (state.status !== 'cancelled' && !peerSendReleased(state, letter)) return;
      outbox.push(id);
    }
    return { transport, received, outbox };
  }

  return {
    queued: () => queued.get() !== undefined,
    complete(transactions: TransactionPort, caller: AuthenticatedCaller) {
      const ids = (reviews.all() as { message_id: string }[]).map(row => row.message_id)
        .sort((a, b) => Buffer.compare(messageKey(a), messageKey(b)));
      const command = { protocolMajor: 1 as const, commandId: randomUUID(), method: 'envelope.delete', target: world, params: {} };
      const completed: CompletedLetter[] = [];
      let received = 0;
      let commitSequence = 0;
      transactions.commit(command, caller, tx => {
        commitSequence = tx.commitSequence;
        for (const messageId of ids) {
          const row = tx.readRow({ domain: 'conversations.message', id: messageId });
          const mail = row?.value as Message | undefined;
          const release = mail && released(tx, mail);
          if (!release) {
            tx.apply({ reviewedMail: [messageId] });
            continue;
          }
          const deletes = [...release.transport, { ref: { domain: 'conversations.message', id: messageId }, expectedVersion: row!.version }];
          tx.apply({ deletes, outboxDeletes: release.outbox, reviewedMail: [messageId] });
          const position = tx.completeMail!(messageId, mail.conversationId);
          for (const id of release.received) completePeerLetter(tx, id, position);
          received += release.received.length;
          completed.push({ messageId, position, deletedRows: deletes.length + release.outbox.length });
        }
        return { status: 'applied', commandId: command.commandId, result: {}, commitSequence: tx.commitSequence };
      });
      return { commitSequence, completed, received };
    },
  };
}

export function startCollection({ finalReader, closeFinalReaders }: FinalReaders, options: Start, world: WorldAddress, db: DatabaseSync, transactions: TransactionPort) {
  const reader = () => finalReader(options, world.worldId);
  const publications = new BroadcastChannel(options.launch + '/published');
  const roundCommits = new BroadcastChannel(options.launch + '/' + world.worldId + '/roundCommits');
  const wakeups = new BroadcastChannel(options.launch + '/' + world.worldId);
  const stopped = new AbortController();
  const drafts: DraftSink = input => reader().request({ kind: 'speechDraft', input });
  const hasPendingStmt = db.prepare('SELECT 1 FROM memory_pending_sources LIMIT 1');
  const letters = letterCompletion(db, world);
  let changed = new AbortController();
  let completing: NodeJS.Immediate | undefined;
  let peerLettersCompleted = () => {};

  // Capture all rows in the transaction, including control-event evidence. Notify after SQLite commits.
  const observed: TransactionPort = { commit(command, caller, run) {
    const roundNotices = new Map<string, RoundNotice>();
    const result = transactions.commit(command, caller, tx => run({ ...tx, apply(changes) {
      tx.apply(changes);
      for (const row of changes.rows ?? []) collectRoundNotice(roundNotices, row);
    } }));
    if (roundNotices.size && !('error' in result)) {
      roundCommits.postMessage({ changes: [...roundNotices.values()], commitSequence: result.commitSequence, committedAtMs: Date.now() });
    }
    return result;
  } };

  const writer: TransactionPort = { commit(command, caller, run) {
    let published = false;
    const result = observed.commit(command, caller, tx => run({ ...tx, apply(changes) {
      tx.apply(changes);
      if (changes.events?.length) {
        for (const event of changes.events) collectControlEvent(db, tx, event, caller, Date.now());
      }
      for (const row of changes.rows ?? []) {
        const { ref, next } = row;
        if (ref.domain === 'runtime.build' || (ref.domain === 'approvals.result' &&
            next.value.state === 'confirmed' && typeof next.value.resultCommit === 'string')) published = true;
        if (ref.domain === 'occupancy.current' && next.value.sessionId) {
          configurationBytes(tx, options, { execution: options.instance, kind: 'account', ownerId: String(next.value.accountRef),
            version: String(next.value.accountConfigVersion) });
        }
        if (ref.domain === 'organization.role') {
          configurationBytes(tx, options, { execution: options.instance, kind: 'settings', ownerId: ref.id, version: String(next.version) });
        }
        if ((ref.domain === 'organization.world' || ref.domain === 'organization.role') && typeof next.value.presetId === 'string') {
          configurationBytes(tx, options, { execution: options.instance, kind: 'preset', ownerId: next.value.presetId,
            version: String(next.value.presetVersion), ...(ref.domain === 'organization.role' && { roleKey: String(next.value.key) }) });
        }
        // Explicit mail and assignment handlers write wake markers. Each
        // actually addressed letter must be available to the active round.
        if (ref.domain === 'wakeups.mail' && next.value.status === 'pending' && typeof next.value.messageId === 'string') {
          const role = next.value.recipient as RoleAddress;
          const id = next.value.messageId;
          if (!tx.readRow(roundDeliveryRef(id, role))) {
            const mail = tx.readRow({ domain: 'conversations.message', id })?.value as Message | undefined;
            if (mail?.commitSequence === tx.commitSequence) tx.apply(recordDelivery(tx, queuedDelivery(mail, role)));
          }
        }
      }
    } }));
    if (published && !('error' in result)) publications.postMessage({ published: true });
    if (!('error' in result) && hasPendingStmt.get()) {
      changed.abort();
      changed = new AbortController();
      if (started && !finished) collect();
    }
    if (!('error' in result)) completeLetters();
    return result;
  } };

  const owner: AuthenticatedCaller = { principal: 'owner', subjectId: 'owner', sourceGeneration: 1, source: options.instance };
  const internal = (method: string) => ({ protocolMajor: 1, commandId: randomUUID(), method, target: world, params: {} });
  let finished: Promise<void> | undefined;
  let started = false;
  let retry: NodeJS.Timeout | undefined;

  function start() {
    if (started || stopped.signal.aborted) return;
    started = true;
    collect();
    completeLetters();
  }

  // Registered letters are rechecked after the transaction that registered them returns.
  function completeLetters() {
    if (completing || !started || stopped.signal.aborted || !letters.queued()) return;
    completing = setImmediate(() => {
      completing = undefined;
      try {
        while (!stopped.signal.aborted && letters.queued()) {
          const { commitSequence, completed, received } = letters.complete(transactions, owner);
          if (completed.length) wakeups.postMessage(commitSequence);
          if (received) peerLettersCompleted();
        }
      } catch (error) {
        console.error('Letter completion', world.worldId, error);
      }
    });
  }

  function collect() {
    if (stopped.signal.aborted) return;
    clearTimeout(retry);
    finished = reconcilePending({
      get sourceChanged() { return changed.signal; },
      pending: () => reader().request({ kind: 'pendingChanges' }) as Promise<PendingSourceRow[]>,
      resolve: change => reader().request({ kind: 'resolvePending', change }) as Promise<ReconcileMemoryEntry>,
      async write(entries) {
        const cmd = internal('memory.reconcilePending');
        let outcome = { publishedIds: [] as string[], failed: [] as { pendingId: string; error: string }[] };
        const receipt = observed.commit(cmd, owner, tx => {
          outcome = applyPendingCollection(db, world, tx, entries);
          return { status: 'applied', commandId: cmd.commandId, result: {}, commitSequence: tx.commitSequence };
        });
        if (!('error' in receipt) && outcome.publishedIds.length > 0) {
          wakeups.postMessage({ kind: 'memoryReconciled' });
        }
        completeLetters();
        return outcome;
      },
    }, stopped.signal).catch(error => {
      finished = undefined;
      if (stopped.signal.aborted) return;
      console.error('Pending memory reconciliation', world.worldId, error);
      // Replay from pending storage even if no more source commits arrive.
      retry = setTimeout(collect, 1000).unref();
    });
  }

  function stop() {
    stopped.abort();
    clearTimeout(retry);
    clearImmediate(completing);
  }

  return {
    writer, drafts, start, register: (writer: WriterIdentity) => publications.postMessage({ writer }), stop,
    // The receiving world reports a processed letter once its device record is completed.
    onPeerLettersCompleted(listener: () => void) { peerLettersCompleted = listener; },
    async close() {
      stop();
      try { await finished; } finally {
        publications.close();
        roundCommits.close();
        wakeups.close();
        await closeFinalReaders();
      }
    },
  };
}
