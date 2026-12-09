import type { DatabaseSync } from 'node:sqlite';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, DomainChanges } from '@rawdesk/command-runtime/ports';
import type { Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { placementRunner } from './handoff-worker.js';

function combine(first: DomainChanges, second: DomainChanges): DomainChanges {
  return {
    rows: [...first.rows ?? [], ...second.rows ?? []],
    deletes: [...first.deletes ?? [], ...second.deletes ?? []],
    events: [...first.events ?? [], ...second.events ?? []],
    outbox: [...first.outbox ?? [], ...second.outbox ?? []],
    outboxDeletes: [...first.outboxDeletes ?? [], ...second.outboxDeletes ?? []],
    reviewedMail: [...first.reviewedMail ?? [], ...second.reviewedMail ?? []],
  };
}

/**
 * Archiving a temporary Worker that is still open also closes it in the same world transaction,
 * then finishes its seat release through the placement runner: the archive, owner notice, worker
 * close, group removal and handoff registration commit together or fail together with no half-closed
 * state, and retrying with the original commandId after a release failure resumes the same handoff.
 */
export function archiveWorkerHandler(archive: CommandHandler, close: CommandHandler): CommandHandler {
  return {
    ...(archive.versionedRow && { versionedRow: archive.versionedRow }),
    ...(archive.projectResult && { projectResult: archive.projectResult }),
    decide(tx, command, caller) {
      const archived = archive.decide(tx, command, caller);
      if ('error' in archived) return archived;
      const subject = command.params?.subject as { kind?: unknown; id?: unknown } | undefined;
      const worker = subject?.kind === 'role' && typeof subject.id === 'string'
        ? tx.readRow({ domain: 'organization.worker', id: subject.id })?.value as { role?: RoleAddress; archived?: boolean } | undefined
        : undefined;
      if (!worker || worker.archived || !worker.role) return archived;
      const closed = close.decide(tx, {
        protocolMajor: command.protocolMajor,
        commandId: command.commandId,
        method: 'occupancy.close',
        target: worker.role,
        params: {},
      }, caller);
      if ('error' in closed) return closed;
      return {
        status: archived.status,
        result: archived.result,
        ...(closed.actionId !== undefined && { actionId: closed.actionId }),
        changes: combine(archived.changes, closed.changes),
      };
    },
  };
}

export function archiveClosesWorker(
  db: DatabaseSync,
  archive: CommandHandler,
  placementHandlers: object,
  changed?: () => void,
): (command: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<Receipt> {
  const runner = placementRunner(placementHandlers);
  if (!runner) throw new Error('Placement execution runner is unavailable');
  const handler = archiveWorkerHandler(archive, runner.closeHandler);
  return async (command, caller) => {
    const before = watermark(db);
    try {
      return await runner.perform(handler, command, caller);
    } finally {
      if (watermark(db) !== before) changed?.();
    }
  };
}
