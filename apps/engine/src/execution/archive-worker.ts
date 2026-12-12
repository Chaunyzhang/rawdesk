import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import { repairArchivedMembers } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller, DomainChanges, TransactionReader, VersionedRow } from '@rawdesk/command-runtime/ports';
import type { Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { organizationWorker } from '@rawdesk/organization/relations';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import type { Commit } from '../runtime/writer-commands.js';
import { placementRunner } from './handoff-worker.js';

function combine(changes: DomainChanges[]): DomainChanges {
  return {
    rows: changes.flatMap(change => change.rows ?? []),
    deletes: changes.flatMap(change => change.deletes ?? []),
    events: changes.flatMap(change => change.events ?? []),
    outbox: changes.flatMap(change => change.outbox ?? []),
    outboxDeletes: changes.flatMap(change => change.outboxDeletes ?? []),
    reviewedMail: changes.flatMap(change => change.reviewedMail ?? []),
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
      const changes = [archived.changes];
      const staged = new Map<string, VersionedRow>();
      const view: TransactionReader = { ...tx, readRow: ref => staged.get(ref.domain + '\0' + ref.id) ?? tx.readRow(ref) };
      let actionId: string | undefined;
      for (const { ref, expectedVersion, next } of archived.changes.rows ?? []) {
        if (ref.domain !== 'organization.role' || !next.value.archived || expectedVersion === undefined) continue;
        const target = { ...tx.world, roleId: ref.id };
        const worker = organizationWorker(tx, ref.id);
        const { current } = occupancyOf(tx, target, false);
        if (worker?.archived || (!worker && !current?.sessionId)) continue;
        const closed = close.decide(view, {
          protocolMajor: command.protocolMajor, commandId: command.commandId, method: 'occupancy.close', target,
          ...(worker ? { params: {} } : { expectedVersion, params: { kind: 'placement', occupancyGeneration: current?.occupancyGeneration } }),
        }, caller);
        if ('error' in closed) return closed;
        actionId ??= closed.actionId;
        changes.push(closed.changes);
        for (const row of closed.changes.rows ?? []) staged.set(row.ref.domain + '\0' + row.ref.id, row.next);
      }
      return actionId ? { ...archived, actionId, changes: combine(changes) } : archived;
    },
  };
}

export function repairArchivedOrganizations(commit: Commit, actor: AuthenticatedCaller, placementHandlers: object) {
  const runner = placementRunner(placementHandlers);
  if (!runner) throw new Error('Placement execution runner is unavailable');
  const handler = archiveWorkerHandler(repairArchivedMembers, runner.closeHandler);
  return commit('organization.repairArchive', tx => {
    const decision = handler.decide(tx, { protocolMajor: 1, method: 'organization.archive', commandId: randomUUID(),
      target: tx.world, params: {} }, actor);
    if ('error' in decision) return decision;
    if (decision.changes.rows?.length) tx.apply(decision.changes);
    return undefined;
  });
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
