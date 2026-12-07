import { createHash } from 'node:crypto';
import type { FailedReceipt, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type {
  AuthenticatedCaller, CommandKey, DomainChanges, RowRef, TransactionPort, TransactionReader,
} from './ports.js';

function requestDigest({ method, target, params, expectedVersion }: WireCommandEnvelope): string {
  // Wire values are JSON. Sort object keys recursively; array order carries meaning.
  const canonical = JSON.stringify({ method, target, params, expectedVersion }, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function writeConflict(commandId: string, location: string): FailedReceipt {
  return { commandId, status: 'failed', error: {
    code: 'WRITE_CONFLICT', correlationId: commandId, location, retry: 'reconcileFirst',
  } };
}

// Storage reports a failed conditional row change after undoing the change set.
export class RowVersionConflict extends Error {}

export interface CommandDecision<Result extends Record<string, unknown>> {
  changes: DomainChanges;
  result: Result;
  status: 'received' | 'applied';
  actionId?: string;
}

export interface CommandHandler<Result extends Record<string, unknown> = Record<string, unknown>> {
  // Which authoritative row the envelope's expectedVersion refers to for this operation.
  versionedRow?(command: WireCommandEnvelope, caller: AuthenticatedCaller, tx: TransactionReader): RowRef | FailedReceipt;
  decide(tx: TransactionReader, command: WireCommandEnvelope, caller: AuthenticatedCaller):
    CommandDecision<Result> | FailedReceipt;
  // Results can include information supplied by storage when the rows are applied.
  projectResult?(tx: TransactionReader, result: Result, commitSequence: number): Result;
}

export function execute<Result extends Record<string, unknown>>(
  writer: TransactionPort, command: WireCommandEnvelope, caller: AuthenticatedCaller,
  handler: CommandHandler<Result>,
): Receipt<Result> {
  return writer.commit<Result>(command, caller, tx => {
    const key: CommandKey = {
      companyId: tx.company.companyId, sourceDeviceId: caller.source.deviceId, principal: caller.principal,
      subjectId: caller.subjectId, sourceGeneration: caller.sourceGeneration, commandId: command.commandId,
    };
    const digest = requestDigest(command);
    const previous = tx.findReceipt(key);
    if (previous) {
      if (previous.requestDigest !== digest) return writeConflict(command.commandId, 'commandId');
      const receipt = previous.receipt as Receipt<Result>;
      if (!('result' in receipt) || !handler.projectResult) return receipt;
      return { ...receipt, result: handler.projectResult(tx, receipt.result, receipt.commitSequence) };
    }
    if (command.expectedVersion !== undefined) {
      const ref = handler.versionedRow?.(command, caller, tx);
      if (ref && 'error' in ref) return ref;
      if (!ref || (tx.readRow(ref)?.version ?? 0) !== command.expectedVersion) {
        return writeConflict(command.commandId, 'expectedVersion');
      }
    }
    const decision = handler.decide(tx, command, caller);
    if (!('changes' in decision)) return decision;
    try {
      tx.apply(decision.changes);
    } catch (error) {
      if (error instanceof RowVersionConflict) return writeConflict(command.commandId, error.message);
      throw error;
    }
    const receipt: Receipt<Result> = {
      commandId: command.commandId, commitSequence: tx.commitSequence, status: decision.status,
      result: handler.projectResult?.(tx, decision.result, tx.commitSequence) ?? decision.result,
      ...(decision.actionId !== undefined && { actionId: decision.actionId }),
    };
    tx.saveReceipt(key, { requestDigest: digest, receipt });
    return receipt;
  });
}
