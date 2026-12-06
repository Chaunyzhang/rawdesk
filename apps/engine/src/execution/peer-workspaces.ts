import { createHash } from 'node:crypto';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import { canonicalJson, type CompanyAddress, type Receipt, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkWorkspaceTransferReceipt, sameInstance } from '@rawdesk/contracts/devices';
import { operations } from '@rawdesk/contracts/devices/operations';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import type { SessionToken, TransferWorkspaceParams, WorkspaceFileContents, WorkspaceLocation, WorkspaceWriteReceipt } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { recordFileReceipt } from '@rawdesk/workspaces/files';
import type { Start } from '../runtime/writer-config.js';
import type { EngineAssembly } from '../server.js';
import { broker, BrokerNotConnected } from './broker.js';

type Reader = NonNullable<EngineAssembly['readers']>[string];
type Effect = 'workspaces.write' | 'workspaces.transfer';

async function dispatch(options: Start, companyId: string, wire: WireCommandEnvelope, signal?: AbortSignal, occurrence?: string) {
  const value = await broker<Record<string, unknown>>(options, { workspaces: { companyId, wire, occurrence } }, signal)
    .catch(error => {
      if (error instanceof BrokerNotConnected) throw localFailure('HOST_OFFLINE', wire.commandId);
      throw error;
    });
  const operation = operations[wire.method as keyof typeof operations];
  if (!getValidator(operation.result)(value)) throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId);
  if (value.position && !sameInstance((value.position as { target: WireCommandEnvelope['target'] }).target, wire.target))
    throw localFailure('PEER_IDENTITY_MISMATCH', wire.commandId);
  if (wire.method === 'workspaces.read') {
    const { revision } = value as WorkspaceFileContents;
    const observed = wire.params.revision ? revision : revision.location;
    if (canonicalJson(observed) !== canonicalJson(wire.params.revision ?? wire.params.location))
      throw localFailure('WRITE_CONFLICT', wire.commandId);
  }
  if (wire.method === 'workspaces.diff' && canonicalJson(value.files ?? value.commits) !== canonicalJson(wire.params))
    throw localFailure('WRITE_CONFLICT', wire.commandId);
  return value;
}

export function workspaceReaders(options: Start): Record<string, Reader> {
  const read: Reader = async function* (wire, ctx) {
    const session = (ctx.caller as AuthenticatedCaller & { session?: SessionToken }).session;
    const companyId = session?.role.companyId ?? (ctx.companyIds?.length === 1 ? ctx.companyIds[0] : undefined);
    if (!companyId) {
      const failure = localFailure('INVALID_ARGUMENT', wire.commandId);
      failure.error.location = 'workspace.company';
      throw failure;
    }
    ctx.company(companyId);
    yield await dispatch(options, companyId, wire, ctx.signal);
  };
  return {
    'workspaces.list': read, 'workspaces.find': read, 'workspaces.read': read,
    'workspaces.diff': read, 'workspaces.gitGraph': read,
  };
}

export function workspaceCommands(options: Start, company: CompanyAddress, writer: TransactionPort,
  pending: Map<string, Promise<Receipt>>) {
  async function perform(wire: WireCommandEnvelope, caller: AuthenticatedCaller, occurrence: string): Promise<Receipt> {
    const ref = { domain: 'workspaces.action', id: occurrence };
    let saved: Receipt | undefined;
    const admitted = execute(writer, wire, caller, {
      decide: () => ({ status: 'received', result: {}, changes: { rows: [
        { ref, expectedVersion: 0, next: { version: 1, value: {} } },
      ] } }),
      projectResult(tx, result) {
        saved = tx.readRow(ref)?.value.receipt as Receipt | undefined;
        return result;
      },
    });
    if ('error' in admitted || (saved && saved.status !== 'received')) return saved ?? admitted;
    const result = await dispatch(options, company.companyId, wire, undefined, occurrence);
    if (wire.method === 'workspaces.transfer') {
      const error = checkWorkspaceTransferReceipt({ commandId: wire.commandId, params: wire.params as TransferWorkspaceParams }, result);
      if (error) throw localFailure(error, wire.commandId);
    }
    return writer.commit(wire, caller, tx => {
      const prior = tx.readRow(ref)!;
      const pending = result.state === 'transferring' || (wire.method === 'workspaces.write' && result.state === 'unknown');
      const status = pending ? 'received' : 'applied';
      const receipt = { commandId: wire.commandId, status, commitSequence: tx.commitSequence, result } satisfies Receipt;
      if (wire.method === 'workspaces.write') {
        if (result.commandId !== wire.commandId) throw localFailure('WRITE_CONFLICT', wire.commandId);
        try {
          tx.apply(recordFileReceipt(tx, { source: company, sourceGeneration: caller.sourceGeneration }, occurrence,
            wire.params.location as WorkspaceLocation, { ...result, commandId: occurrence } as WorkspaceWriteReceipt));
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === 'INVALID_ARGUMENT' || code === 'WRITE_CONFLICT') throw localFailure(code, wire.commandId);
          throw error;
        }
      }
      tx.apply({ rows: [{ ref, expectedVersion: prior.version, next: { version: prior.version + 1, value: { receipt } } }] });
      return receipt;
    });
  }
  async function command(wire: WireCommandEnvelope, caller: AuthenticatedCaller) {
    const occurrence = createHash('sha256').update(canonicalJson([company, caller.source.deviceId, caller.principal,
      caller.subjectId, caller.sourceGeneration, wire.commandId])).digest('hex');
    const key = 'workspace:' + occurrence;
    const run = () => perform(wire, caller, occurrence);
    const next = (pending.get(key) ?? Promise.resolve()).then(run, run);
    pending.set(key, next);
    try { return await next; }
    finally { if (pending.get(key) === next) pending.delete(key); }
  }
  return [['workspaces.write', command], ['workspaces.transfer', command]] satisfies [Effect, typeof command][];
}
