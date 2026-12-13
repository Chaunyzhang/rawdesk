import type { RowRef, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { SessionToken } from '@rawdesk/contracts/work';

// Waiting reads never take or acknowledge mail. A committed notification is
// a hint to recheck visibility, never a source of contents.
export function readSignals() {
  const listeners = new Map<string, Set<() => void>>();
  // Coalesce the notification only. Each caller still checks its session and reads its own authorized snapshot.
  type Signal = { ready: Promise<void>; users: number; finish: () => void };
  const waiting = new Map<string, Signal>();
  function lease(id: string, signal: Signal) {
    signal.users++;
    let released = false;
    return {
      ready: signal.ready,
      get settled() { return waiting.get(id) !== signal; },
      close() {
        if (released) return;
        released = true;
        if (--signal.users === 0) signal.finish();
      },
    };
  }
  const notify = (key: string) => listeners.get(key)?.forEach(finish => finish());
  const assignmentChild = (domain: string) => domain === 'workspaces.worktree' || domain === 'artifacts.version' ||
    domain === 'artifacts.deliveryReceipt';
  function observe(writer: TransactionPort): TransactionPort {
    return { commit(command, caller, run) {
      if (!listeners.size) return writer.commit(command, caller, run);
      const keys = new Set<string>();
      const record = (key: string) => { if (listeners.has(key)) keys.add(key); };
      function changed(tx: TransactionReader, ref: RowRef, value?: Record<string, unknown>) {
        if (ref.domain === 'session.token') record('session:' + ref.id);
        if (ref.domain === 'occupancy.attempt') {
          const binding = value?.binding as { round?: { role?: { roleId?: string } } } | undefined;
          if (binding?.round?.role?.roleId) record('role:' + binding.round.role.roleId);
        } else if (ref.domain.startsWith('occupancy.')) record('role:' + ref.id);
        if (ref.domain.startsWith('assignments.')) record('job:' + (value?.assignmentId ?? ref.id));
        if (ref.domain === 'conversations.roundDelivery') {
          // A launch can fail without changing the assignment version. Only
          // subscribers to that assignment need to re-read its queued reason.
          const message = value?.message as { messageId?: string } | undefined;
          if (message?.messageId) {
            const mail = tx.readRow({ domain: 'conversations.message', id: message.messageId })?.value;
            if (mail?.causeKind === 'assignment' && mail.causeId) record('job:' + mail.causeId);
          }
        }
        if (assignmentChild(ref.domain) && value?.assignmentId)
          record('job:' + value.assignmentId);
      }
      const result = writer.commit(command, caller, tx => run({ ...tx, apply(changes) {
        // Attempts and delivery rows are keyed by their own ids. Resolve the
        // parent before deletion, then notify only after a successful commit.
        for (const { ref } of changes.deletes ?? []) {
          const nested = ref.domain === 'occupancy.attempt' || ref.domain === 'conversations.roundDelivery' || ref.domain.startsWith('assignments.') || assignmentChild(ref.domain);
          changed(tx, ref, nested ? tx.readRow(ref)?.value : undefined);
        }
        tx.apply(changes);
        for (const { ref, next } of changes.rows ?? []) {
          changed(tx, ref, next.value);
          if (ref.domain === 'conversations.roundDelivery' && next.value.state === 'queued') {
            const message = next.value.message as { role?: { roleId?: string } } | undefined;
            if (message?.role?.roleId) record('mail:' + message.role.roleId);
          }
        }
      } }));
      if (!('error' in result)) keys.forEach(notify);
      return result;
    } };
  }

  return {
    observe,
    forget(token: string) { notify('session:' + token); },
    watch(session: SessionToken, target: string, ms: number, attempt?: string) {
      // waitMs is an upper bound. A later joiner can wake sooner but never extends an existing deadline.
      const id = JSON.stringify([session.tokenDigest, attempt, target, ms]);
      const existing = waiting.get(id);
      if (existing) return lease(id, existing);
      const keys = new Set([target, 'session:' + session.tokenDigest, 'mail:' + session.role.roleId, 'role:' + session.role.roleId]);
      const ready = Promise.withResolvers<void>();
      const finish = () => {
        if (waiting.get(id)?.finish !== finish) return;
        waiting.delete(id);
        clearTimeout(timer);
        for (const key of keys) {
          const callbacks = listeners.get(key);
          callbacks?.delete(finish);
          if (!callbacks?.size) listeners.delete(key);
        }
        ready.resolve();
      };
      const timer = setTimeout(finish, ms);
      for (const key of keys) {
        let callbacks = listeners.get(key);
        if (!callbacks) listeners.set(key, callbacks = new Set());
        callbacks.add(finish);
      }
      const signal = { ready: ready.promise, users: 0, finish };
      waiting.set(id, signal);
      return lease(id, signal);
    },
  };
}
