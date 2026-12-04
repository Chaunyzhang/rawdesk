import { isDeepStrictEqual } from 'node:util';
import type { RequestEnvelope, RoleAddress } from '@rawdesk/contracts/base';
import type { InterruptParams, InterruptReceipt } from '@rawdesk/contracts/intervention';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { releaseUnsentAttempt } from './attempt.js';

type Reader = Parameters<typeof releaseUnsentAttempt>[0];
export const interruptRef = (attemptId: string) => ({ domain: 'occupancy.interrupt', id: attemptId });
export const interruptCommandRef = (role: RoleAddress, commandId: string) =>
  ({ domain: 'occupancy.interruptCommand', id: JSON.stringify([role.roleId, commandId]) });

export function recordInterrupt(tx: Reader, receipt: InterruptReceipt) {
  const ref = interruptRef(receipt.round.attemptId);
  const row = tx.readRow(ref);
  const prior = row?.value as InterruptReceipt | undefined;
  if (prior && (prior.commandId !== receipt.commandId || !isDeepStrictEqual(prior.round, receipt.round)))
    throw new Error('Cancel receipt belongs to another intent');
  if (prior?.terminal && receipt.terminal && !isDeepStrictEqual(prior.terminal, receipt.terminal))
    throw new Error('Conflicting terminal evidence');
  if (prior?.replyRef && receipt.replyRef && prior.replyRef !== receipt.replyRef &&
      !(prior.cancelState === 'unconfirmed' && receipt.cancelState === 'vendorAcknowledged'))
    throw new Error('Conflicting cancel reply');
  const result = { ...prior, ...receipt };
  if (prior && prior.cancelState !== receipt.cancelState) {
    const forward = (prior.cancelState === 'awaitingReady' && ['sent', 'unconfirmed', 'withdrawnBeforeSend'].includes(receipt.cancelState)) ||
      (prior.cancelState === 'sent' && ['vendorAcknowledged', 'unconfirmed'].includes(receipt.cancelState)) ||
      (prior.cancelState === 'unconfirmed' && receipt.cancelState === 'vendorAcknowledged');
    if (!forward) throw new Error('Invalid cancel state transition');
  }
  if (result.cancelState === 'vendorAcknowledged' && !result.replyRef) throw new Error('Missing cancel reply');
  if (isDeepStrictEqual(prior, result)) return { rows: [], events: [] };
  const version = row?.version ?? 0;
  return { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: result } }],
    events: [{ eventId: JSON.stringify([ref.domain, ref.id, version + 1]), kind: ref.domain,
      target: receipt.round.role, commandId: receipt.commandId, causeId: ref.id, data: result }] };
}

function conflict(message: string) {
  return Object.assign(new Error(message), { code: 'WRITE_CONFLICT' as const });
}

// One action per attempt. All requesting command IDs can look up its subsequent evidence.
export function interrupt(tx: Reader, request: RequestEnvelope<'occupancy.interrupt', RoleAddress, InterruptParams>) {
  const { round } = request.params;
  const { commandId, target } = request;
  const attempt = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })?.value as RoundAttempt | undefined;
  if (!attempt || !isDeepStrictEqual(target, round.role) || !isDeepStrictEqual(attempt.binding.round, round))
    throw conflict('Interrupt target differs from selected attempt');
  const prior = tx.readRow(interruptRef(round.attemptId))?.value as InterruptReceipt | undefined;
  const alias = interruptCommandRef(target, commandId);
  const existing = tx.readRow(alias);
  if (existing && existing.value.attemptId !== round.attemptId) throw conflict('Command already targets another attempt');
  const aliases = existing ? [] : [{ ref: alias, expectedVersion: 0, next: { version: 1, value: { attemptId: round.attemptId } } }];
  if (prior) return { result: prior, changes: { rows: aliases, events: [] } };
  const current = tx.readRow({ domain: 'occupancy.current', id: target.roleId })?.value;
  if (current?.attemptId !== round.attemptId || current.occupancyGeneration !== round.occupancyGeneration ||
      current.sessionId !== round.sessionId || attempt.terminalSourceId ||
      !['starting', 'inRound', 'waitingOwner', 'needsReconciliation'].includes(attempt.state))
    throw conflict('Selected attempt is no longer active');
  const unsent = attempt.state === 'starting' && attempt.inputState === 'intentRecorded' &&
    !tx.readRow({ domain: 'execution.send', id: round.attemptId });
  const result: InterruptReceipt = { round, commandId, cancelState: unsent ? 'withdrawnBeforeSend' : 'awaitingReady' };
  const changes = recordInterrupt(tx, result);
  return { result, changes: { ...changes, rows: [...aliases, ...changes.rows,
    ...(unsent ? releaseUnsentAttempt(tx, round).rows : [])] } };
}
