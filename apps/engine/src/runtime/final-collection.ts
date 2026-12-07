import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { BroadcastChannel } from 'node:worker_threads';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import type { AuthenticatedCaller, WriteTransaction, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { WorldAddress, Message, RoleAddress } from '@rawdesk/contracts/base';
import { sameWorld } from '@rawdesk/contracts/devices';
import type { CollectionPosition } from '@rawdesk/contracts/original';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { recordDelivery, queuedDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { collectControlEvent, indexRoundControls } from '../execution/round-activity.js';
import { attemptRef, put } from '../execution/wake.js';
import { consumeFinal, applyFinalCollection, type FinalChange, type FinalEntry } from '../memory/consume-final.js';
import type { FinalReaders } from './final-reader.js';
import { type Start, configurationBytes } from './writer-config.js';
import { collectRoundNotice, type DraftSink, type RoundNotice } from './round-updates.js';

function indexMail(tx: WriteTransaction, mail: Message<'wire'>) {
  const key = { domain: 'execution.mailCommand', id: mail.commandId };
  const prior = tx.readRow(key)?.value.messageIds as string[] | undefined;
  put(tx, key, { messageIds: [...prior ?? [], mail.messageId] });
}

export function startCollection({ finalReader, closeFinalReaders }: FinalReaders, options: Start, world: WorldAddress, db: DatabaseSync, transactions: TransactionPort) {
  const reader = () => finalReader(options, world.worldId);
  const publications = new BroadcastChannel(options.launch + '/published');
  const roundCommits = new BroadcastChannel(options.launch + '/' + world.worldId + '/roundCommits');
  const stopped = new AbortController();
  const drafts: DraftSink = input => reader().request({ kind: 'speechDraft', input });
  let changed = new AbortController();
  // Capture all rows in the transaction, including secondary sources made by
  // the event index and the final collection worker. Notify after SQLite commits.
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
    let sourceChanged = false;
    let published = false;
    const result = observed.commit(command, caller, tx => run({ ...tx, apply(changes) {
      tx.apply(changes);
      if (changes.events?.length) {
        sourceChanged = true;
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
        if (ref.domain === 'conversations.message') {
          const mail = next.value as Message<'wire'>;
          const approval = mail.causeKind === 'action' && mail.causeId && !mail.recipients.length
            ? tx.readRow({ domain: 'approvals.action', id: mail.causeId })?.value as ManagedAction<'wire'> | undefined : undefined;
          const original = approval?.binding.mailbox.conversationId === mail.conversationId ? approval.binding.originalAction : undefined;
          const localRecipient = mail.recipients.find(role => sameWorld(role, world));
          const role = original?.round.role ?? (mail.sender.kind === 'role' && sameWorld(mail.sender, world)
            ? { ...world, roleId: mail.sender.subjectId } : localRecipient);
          if (role) {
            const session = (caller as ReturnType<typeof sessionCaller>).session;
            const scope = workScope(tx, mail.scope || mail.businessId ? mail : session ?? {}, localRecipient ?? role);
            const owner = !mail.scope && scope.scope === 'business' ? { businessId: scope.businessId } : scope;
            const attemptId = session && tx.readRow({ domain: 'occupancy.current', id: session.role.roleId })?.value.attemptId;
            const attempt = typeof attemptId === 'string' && tx.readRow(attemptRef(attemptId))?.value as RoundAttempt<'wire'> | undefined;
            const own = attempt && !attempt.terminalSourceId && isDeepStrictEqual(attempt.tree, session.tree) &&
              isDeepStrictEqual(attempt.binding.round.role, role);
            const context = { domain: 'execution.mailContext', id: ref.id };
            if (!tx.readRow(context)) put(tx, context, { occurredAtMs: Date.now(), ...owner, role,
              ...(original ? { round: original.round, settingsVersion: original.settingsVersion } : own && { round: attempt.binding.round, settingsVersion: attempt.binding.settingsVersion }) });
          } else {
            const skipped = { domain: 'execution.mailSkipped', id: ref.id };
            if (!tx.readRow(skipped)) put(tx, skipped, { messageId: mail.messageId });
          }
          indexMail(tx, mail);
          sourceChanged = true;
        }
        if (ref.domain === 'memory.roundSource' || ref.domain === 'approvals.action' || ref.domain === 'approvals.decision')
          sourceChanged = true;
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
    if (sourceChanged && !('error' in result)) {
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
    const upgrade = internal('execution.indexMailCommands');
    observed.commit(upgrade, owner, tx => {
      indexRoundControls(db, tx, owner);
      const marker = { domain: 'execution.mailIndex', id: 'byCommand' };
      if (!tx.readRow(marker)) {
        for (const r of db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' ORDER BY commit_sequence,id").iterate()) {
          indexMail(tx, JSON.parse(String(r.value_json)));
        }
        put(tx, marker, { indexed: true });
      }
      return { status: 'applied', commandId: upgrade.commandId, result: {}, commitSequence: tx.commitSequence };
    });
    started = true;
    collect();
  }
  function collect() {
    if (stopped.signal.aborted) return;
    clearTimeout(retry);
    finished = consumeFinal({
      get sourceChanged() { return changed.signal; },
      position: () => reader().request({ kind: 'position' }) as Promise<CollectionPosition>,
      after: sequence => reader().request({ kind: 'changes', after: sequence }) as Promise<FinalChange[]>,
      resolve: change => reader().request({ kind: 'resolve', change }) as Promise<FinalEntry[]>,
      async write(batch) {
        const cmd = internal('memory.collectFinal');
        let position!: CollectionPosition;
        observed.commit(cmd, owner, tx => {
          position = applyFinalCollection(tx, batch);
          return { status: 'applied', commandId: cmd.commandId, result: {}, commitSequence: tx.commitSequence };
        });
        return position;
      },
    }, stopped.signal).catch(error => {
      finished = undefined;
      if (stopped.signal.aborted) return;
      console.error('Final collection', world.worldId, error);
      // Replay from the durable position even if no more source commits arrive.
      retry = setTimeout(collect, 1000).unref();
    });
  }
  function stop() {
    stopped.abort();
    clearTimeout(retry);
  }
  return { writer, drafts, start, register: (writer: WriterIdentity) => publications.postMessage({ writer }), stop, async close() {
    stop();
    try { await finished; } finally { publications.close(); roundCommits.close(); await closeFinalReaders(); }
  } };
}
