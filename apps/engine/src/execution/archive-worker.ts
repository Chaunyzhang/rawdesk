import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';

type Command = (command: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<Receipt>;

/**
 * Archiving a temporary Worker that is still open also closes it, exactly as occupancy.close does: the seat is
 * released, its session revoked and it leaves its groups. To a role (and to the owner) "archive" and "close" a
 * finished Worker mean the same thing; before this, archive only marked the organization entry and left the Worker
 * running, listed and receiving mail nobody would read.
 *
 * The archive is recorded first, as asked (a stale expectedVersion fails it and closes nothing), so the owner's
 * notice reads as an archive. The close then runs as its own command under a derived id: a retried archive replays
 * its receipt and finishes a close that did not happen.
 */
export function archiveClosesWorker(db: DatabaseSync, archive: Command, close: Command): Command {
  const row = db.prepare(`SELECT value_json FROM current_rows WHERE domain='organization.worker' AND id=?`);
  const openWorker = (id: string) => {
    const found = row.get(id);
    const worker = found && JSON.parse(String(found.value_json)) as { role: RoleAddress; archived?: boolean };
    return worker && !worker.archived ? worker : undefined;
  };
  return async (command, caller) => {
    const subject = command.params?.subject as { kind?: unknown; id?: unknown } | undefined;
    const worker = subject?.kind === 'role' && typeof subject.id === 'string' ? openWorker(subject.id) : undefined;
    const archived = await archive(command, caller);
    if (!worker || 'error' in archived) return archived;
    const closed = await close({ protocolMajor: command.protocolMajor, commandId: command.commandId + '/close',
      method: 'occupancy.close', target: worker.role, params: {} }, caller);
    if ('error' in closed) return { ...closed, commandId: command.commandId, error: { ...closed.error, correlationId: command.commandId } };
    return archived;
  };
}
