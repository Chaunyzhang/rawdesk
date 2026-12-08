import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { BroadcastChannel } from 'node:worker_threads';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import { type WorldAddress, type Message, type RoleAddress } from '@rawdesk/contracts/base';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { recordDelivery, queuedDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { collectControlEvent } from '../execution/round-activity.js';
import { applyPendingCollection, reconcilePending, type PendingSourceRow, type ReconcileMemoryEntry } from '../memory/consume-final.js';
import type { FinalReaders } from './final-reader.js';
import { type Start, configurationBytes } from './writer-config.js';
import { collectRoundNotice, type DraftSink, type RoundNotice } from './round-updates.js';

export function startCollection({ finalReader, closeFinalReaders }: FinalReaders, options: Start, world: WorldAddress, db: DatabaseSync, transactions: TransactionPort) {
  const reader = () => finalReader(options, world.worldId);
  const publications = new BroadcastChannel(options.launch + '/published');
  const roundCommits = new BroadcastChannel(options.launch + '/' + world.worldId + '/roundCommits');
  const wakeups = new BroadcastChannel(options.launch + '/' + world.worldId);
  const stopped = new AbortController();
  const drafts: DraftSink = input => reader().request({ kind: 'speechDraft', input });
  const hasPendingStmt = db.prepare('SELECT 1 FROM memory_pending_sources LIMIT 1');
  let changed = new AbortController();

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
  }

  return {
    writer, drafts, start, register: (writer: WriterIdentity) => publications.postMessage({ writer }), stop,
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
