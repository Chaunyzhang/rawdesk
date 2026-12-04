import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import type { Activation, BuildRef, DatabaseCompatibility, HandoffTicket, ProxyWatermark, SignedBaseline,
  SignedBuild, VersionSelection, WriterAcquired, WriterIdentity } from '@rawdesk/contracts/update';
import type { TransactionReader, WriteTransaction } from './ports.js';
import type { ActivationPort } from './update-ports.js';

export type HandoffRequest = Parameters<ActivationPort['handoff']>[0];
export type PreparedLaunch = HandoffRequest & {
  firstBaselineDigest: string;
  migrationDigest: string;
  before: DatabaseCompatibility;
  after: DatabaseCompatibility;
};

export const writerRef = { domain: 'runtime.writer', id: 'current' };
// Tickets and activations are immutable. This pointer identifies the outstanding
// cut even in the interval before the next writer has acquired its epoch.
const handoffHead = { domain: 'runtime.handoffHead', id: 'current' };
const preparedRef = (updateId: string, launch: string) =>
  ({ domain: 'runtime.prepared', id: JSON.stringify([updateId, launch]) });
const activationRef = (updateId: string, epoch: number) =>
  ({ domain: 'runtime.activation', id: JSON.stringify([updateId, epoch]) });

function put(tx: WriteTransaction, ref: typeof writerRef, value: Record<string, unknown>) {
  const version = tx.readRow(ref)?.version ?? 0;
  tx.apply({ rows: [{ ref, expectedVersion: version, next: { version: version + 1, value } }] });
}

function event(tx: WriteTransaction, kind: string, updateId: string, data: Record<string, unknown>) {
  tx.apply({ events: [{ kind, eventId: randomUUID(), target: tx.company, commandId: updateId, data }] });
}

export function currentWriter(tx: TransactionReader) {
  return tx.readRow(writerRef)?.value as WriterIdentity | undefined;
}

export function currentHandoff(tx: TransactionReader): HandoffTicket | undefined {
  const head = tx.readRow(handoffHead);
  if (!head) return;
  const row = tx.readRow({ domain: 'runtime.handoff', id: String(head.value.ticketId) });
  if (!row) throw new Error('Missing current handoff ticket');
  return row.value as HandoffTicket;
}

function handoffOrigin(tx: TransactionReader, request: HandoffRequest): BuildRef {
  const head = tx.readRow(handoffHead)?.value;
  if (head?.updateId !== request.updateId) return request.previousWriter.build;
  if (head.originBuild) return head.originBuild as BuildRef;
  // A head written before originBuild points either to the published candidate
  // (the outgoing build was healthy) or back to the retained healthy build.
  const ticket = currentHandoff(tx)!;
  const published = tx.readRow({ domain: 'runtime.build', id: request.updateId })?.value as SignedBuild | undefined;
  if (!published) throw new Error('Missing registered build for current handoff');
  return same(ticket.nextBuild, published.manifest.build) ? ticket.previousWriter.build : ticket.nextBuild;
}

export function sameEpoch(a: WriterIdentity, b: WriterIdentity) {
  return a.writerEpoch === b.writerEpoch && same(a.company, b.company) && same(a.build, b.build);
}

export function acquiredWriter(t: HandoffTicket): WriterIdentity {
  return { company: t.previousWriter.company, engineLaunchId: t.nextEngineLaunchId,
    build: t.nextBuild, writerEpoch: t.previousWriter.writerEpoch + 1 };
}

export function writerPhase(tx: TransactionReader, writer: WriterIdentity) {
  if (!same(currentWriter(tx), writer)) return 'stale';
  // Keep the per-command check independent of the number of live proxy streams.
  const head = tx.readRow(handoffHead)?.value;
  if (!head) return writer.writerEpoch === 1 ? 'active' : 'stale';
  if (head.fromEpoch === writer.writerEpoch) return 'released';
  if (head.fromEpoch !== writer.writerEpoch - 1) return 'stale';
  const activation = tx.readRow(activationRef(String(head.updateId), writer.writerEpoch))?.value as Activation | undefined;
  if (!activation) return 'acquired';
  return sameEpoch(activation.writer, writer) ? 'active' : 'stale';
}

// The supervisor supplies the previous identity after confirming the old launch exited.
// Compare the full identity so a delayed restart cannot reclaim a newer process's writer.
export function startInstalledWriter(tx: WriteTransaction, writer: WriterIdentity, previous?: WriterIdentity) {
  const current = currentWriter(tx);
  if (same(current, writer)) return writer;
  if (!same(tx.company, writer.company) || !same(current, previous) || (current
    ? !sameEpoch(current, writer) || writerPhase(tx, current) !== 'active'
    : writer.writerEpoch !== 1)) throw new Error('Installed writer differs from current execution');
  put(tx, writerRef, writer);
  return writer;
}

// Only the incumbent writes this fact, after the candidate has finished on the disposable copy.
export function recordPreparation(tx: WriteTransaction, writer: WriterIdentity, prepared: PreparedLaunch) {
  const { updateId, firstBaselineDigest, nextBuild, nextEngineLaunchId } = prepared;
  if (!same(currentWriter(tx), writer) || !same(prepared.previousWriter, writer) ||
      writer.engineLaunchId === nextEngineLaunchId) throw new Error('Preparation does not address this handoff');
  const baseline = tx.readRow({ domain: 'runtime.baseline', id: updateId })?.value as SignedBaseline | undefined;
  const build = tx.readRow({ domain: 'runtime.build', id: updateId })?.value as SignedBuild | undefined;
  if (!baseline || baseline.proof.manifestDigest !== firstBaselineDigest || !build) {
    throw new Error('Missing registered build or first baseline');
  }
  if (!same(build.manifest.build, nextBuild) && !same(handoffOrigin(tx, prepared), nextBuild)) {
    throw new Error('Build differs from update and original healthy build');
  }
  const ref = preparedRef(updateId, nextEngineLaunchId);
  const found = tx.readRow(ref);
  if (found) {
    if (!same(found.value, prepared)) throw new Error('Conflicting prepared launch');
  } else {
    put(tx, ref, prepared);
    event(tx, 'runtime.prepared', updateId, prepared);
  }
  return prepared;
}

export function recordRollbackCommand(tx: WriteTransaction, updateId: string, source: { key: string; commandId: string }) {
  const ref = { domain: 'runtime.rollbackCommand', id: source.key };
  const previous = tx.readRow(ref)?.value;
  if (previous) {
    if (previous.updateId !== updateId || previous.commandId !== source.commandId) throw new Error('Rollback command already bound');
    return;
  }
  put(tx, ref, { updateId, commandId: source.commandId });
  tx.apply({ events: [{ kind: 'runtime.rollbackRequested', eventId: JSON.stringify([ref.domain, ref.id]), target: tx.company,
    commandId: source.commandId, causeId: updateId, data: { updateId } }] });
}

export function releaseWriter(tx: WriteTransaction, writer: WriterIdentity, request: HandoffRequest,
  watermarks: (tx: TransactionReader) => ProxyWatermark[], nowMs: number, lifetimeMs: number): HandoffTicket {
  if (!same(request.previousWriter, writer) || !same(currentWriter(tx), writer)) throw new Error('Stale handoff writer');
  const { rollbackCommands = [], ...handoff } = request;
  const { updateId, nextBuild, nextEngineLaunchId } = handoff;
  const prepared = tx.readRow(preparedRef(updateId, nextEngineLaunchId))?.value;
  if (!prepared || !same(prepared.previousWriter, writer) || !same(prepared.nextBuild, nextBuild)) {
    throw new Error('No matching prepared launch');
  }
  const prior = currentHandoff(tx);
  const originBuild = handoffOrigin(tx, request);
  for (const command of rollbackCommands) recordRollbackCommand(tx, updateId, command);
  if (prior && same(prior.previousWriter, writer) && prior.expiresAtMs > nowMs) {
    if (prior.updateId === updateId && prior.nextEngineLaunchId === nextEngineLaunchId && same(prior.nextBuild, nextBuild)) {
      return prior;
    }
    if (prior.updateId !== updateId || !same(nextBuild, originBuild)) throw new Error('Handoff already outstanding');
  }
  if (writerPhase(tx, writer) === 'acquired' &&
      (prior?.updateId !== updateId || !same(nextBuild, originBuild))) {
    throw new Error('Unactivated writer can only hand back to the original healthy build');
  }
  const ticket = { ...handoff, ticketId: randomUUID(), expiresAtMs: nowMs + lifetimeMs,
    commitSequence: tx.commitSequence, proxyWatermarks: watermarks(tx) };
  put(tx, { domain: 'runtime.handoff', id: ticket.ticketId }, ticket);
  put(tx, handoffHead, { ticketId: ticket.ticketId, updateId, fromEpoch: writer.writerEpoch, originBuild });
  event(tx, 'runtime.handedOff', updateId, ticket);
  return ticket;
}

export function acquireWriter(tx: WriteTransaction, writer: WriterIdentity, ticket: HandoffTicket,
  nowMs: number, migrate: (prepared: PreparedLaunch) => void): WriterAcquired {
  const prepared = tx.readRow(preparedRef(ticket.updateId, writer.engineLaunchId))?.value as PreparedLaunch | undefined;
  if (!same(currentHandoff(tx), ticket) || !same(acquiredWriter(ticket), writer) ||
      !prepared || !same(prepared.previousWriter, ticket.previousWriter) || !same(prepared.nextBuild, writer.build)) {
    throw new Error('Handoff ticket or prepared launch differs');
  }
  const receipt = { updateId: ticket.updateId, ticketId: ticket.ticketId, writer };
  if (same(currentWriter(tx), writer)) return receipt;
  if (!same(currentWriter(tx), ticket.previousWriter) || ticket.expiresAtMs <= nowMs) throw new Error('Stale or expired handoff');
  put(tx, writerRef, writer);
  migrate(prepared);
  event(tx, 'runtime.writerAcquired', ticket.updateId, receipt);
  return receipt;
}

export function activateWriter(tx: WriteTransaction, writer: WriterIdentity, selection: VersionSelection,
  registered: VersionSelection | undefined): Activation {
  const ticket = currentHandoff(tx);
  if (!ticket || !same(selection, registered) || ticket.updateId !== selection.updateId ||
      !same(writer, selection.writer) || !same(currentWriter(tx), writer) || !same(acquiredWriter(ticket), writer)) {
    throw new Error('Supervisor selection does not match the acquired writer');
  }
  const ref = activationRef(ticket.updateId, writer.writerEpoch);
  const prior = tx.readRow(ref);
  if (prior) return prior.value as Activation;
  const activation = { updateId: ticket.updateId, writer, commitSequence: tx.commitSequence };
  put(tx, ref, activation);
  event(tx, 'runtime.activated', ticket.updateId, activation);
  return activation;
}
