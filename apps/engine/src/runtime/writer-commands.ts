import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { RegisteredOwnerControl } from '@rawdesk/command-runtime/owner-authorize';
import type { AuthenticatedCaller, WriteTransaction, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { localFailure } from '@rawdesk/device-transport/local';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { runtimeKey } from './writer-config.js';

export type CompanyCommand = (command: WireCommandEnvelope, caller: AuthenticatedCaller, registered?: RegisteredOwnerControl) => unknown;
export type WriterAction = (value: any) => unknown;
export type Commit = <T>(method: string, run: (tx: WriteTransaction) => T, caller?: AuthenticatedCaller) => T;
export interface WriterState {
  active: boolean;
  relinquished: boolean;
  closing: boolean;
}

export function companyCommit(writer: TransactionPort, company: CompanyAddress, actor: AuthenticatedCaller): Commit {
  return function commit<T>(method: string, run: (tx: WriteTransaction) => T, caller = actor): T {
    const cmd = { protocolMajor: 1, commandId: randomUUID(), method, target: company, params: {} };
    let result!: T;
    const receipt = writer.commit(cmd, caller, tx => {
      result = run(tx);
      return { status: 'applied', commandId: cmd.commandId, commitSequence: tx.commitSequence, result: {} };
    });
    if ('error' in receipt) throw receipt.error;
    return result;
  };
}

export function writerControl(identity: WriterIdentity, db: DatabaseSync, actions: ReadonlyMap<string, WriterAction>): CompanyCommand {
  return async command => {
    const { key, writer: target, action, value } = command.params as { key: string; writer: WriterIdentity; action: string; value: unknown };
    if (!runtimeKey || key !== runtimeKey || !isDeepStrictEqual(identity, target)) throw localFailure('ACCESS_DENIED');
    const handle = actions.get(action);
    if (!handle) throw localFailure('INVALID_ARGUMENT');
    const reply = handle(value);
    const result = reply instanceof Promise ? await reply : reply;
    return { status: 'applied', commandId: command.commandId, commitSequence: watermark(db), result };
  };
}
