import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import type { SessionToken } from '@rawdesk/contracts/work';

// Opt-in diagnostics only. Normal delivery uses the durable mailbox. A
// notification is a hint to recheck visibility, never a source of contents.
export function readSignals() {
  const listeners = new Map<string, Set<() => void>>();
  const notify = (key: string) => listeners.get(key)?.forEach(finish => finish());
  function observe(writer: TransactionPort): TransactionPort {
    return { commit(command, caller, run) {
      if (!listeners.size) return writer.commit(command, caller, run);
      const keys = new Set<string>();
      const record = (key: string) => { if (listeners.has(key)) keys.add(key); };
      const result = writer.commit(command, caller, tx => run({ ...tx, apply(changes) {
        tx.apply(changes);
        for (const { ref, next } of changes.rows ?? []) {
          const value = next.value;
          if (ref.domain === 'session.token') record('session:' + ref.id);
          if (ref.domain === 'conversations.roundDelivery' && value.state === 'queued') {
            const message = value.message as { role?: { roleId?: string } } | undefined;
            if (message?.role?.roleId) record('mail:' + message.role.roleId);
          }
          if (ref.domain === 'occupancy.attempt') {
            const binding = value.binding as { round?: { role?: { roleId?: string } } } | undefined;
            if (binding?.round?.role?.roleId) record('role:' + binding.round.role.roleId);
          } else if (ref.domain.startsWith('occupancy.')) record('role:' + ref.id);
          if (ref.domain.startsWith('assignments.')) record('job:' + (value.assignmentId ?? ref.id));
        }
        for (const { ref } of changes.deletes ?? []) {
          if (ref.domain.startsWith('occupancy.')) record('role:' + ref.id);
          if (ref.domain.startsWith('assignments.')) record('job:' + ref.id);
          if (ref.domain === 'session.token') record('session:' + ref.id);
        }
      } }));
      if (!('error' in result)) keys.forEach(notify);
      return result;
    } };
  }

  return {
    observe,
    forget(token: string) { notify('session:' + token); },
    watch(session: SessionToken, target: string, ms: number) {
      const keys = new Set([target, 'session:' + session.tokenDigest, 'mail:' + session.role.roleId, 'role:' + session.role.roleId]);
      const ready = Promise.withResolvers<void>();
      const finish = () => {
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
      return { ready: ready.promise, close: finish };
    },
  };
}
