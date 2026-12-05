import { once } from 'node:events';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isLocalOwner } from '@rawdesk/command-runtime/session-caller';
import type { DeliveryServices } from '@rawdesk/artifact-store/delivery';
import { createDeliveryStore } from '@rawdesk/artifact-store/delivery';
import type { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CommandError } from '@rawdesk/contracts/base';
import type { OpenRound } from '@rawdesk/contracts/driver';
import { localFailure, socketDirectory, localIpcPath } from '@rawdesk/device-transport/local';
import type { CompanyRead, CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';
import type { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import type { Start } from '../runtime/writer-config.js';
import type { MailIntent } from './wake.js';

export type ReadCompany = (query: CompanyRead) => Promise<CompanySnapshot>;
export function failure(reason: unknown, commandId: string) {
  const value = reason as Partial<CommandError> & { error?: CommandError };
  const error = value?.error ?? value;
  return error?.code && error.location && error.retry ? { error: { code: error.code, location: error.location,
    retry: error.retry, correlationId: commandId } } : localFailure('EFFECT_UNKNOWN', commandId);
}

type Holder = ReturnType<typeof createWorktreeHolder> & {
  releaseTree(seat: Pick<MailIntent['round'], 'role' | 'occupancyGeneration'> & { tree: OpenRound['tree'] }): Promise<void>;
  closeWorker(seat: Pick<MailIntent['round'], 'role' | 'occupancyGeneration'> & { trees: OpenRound['tree'][] }): Promise<void>;
};
export async function holder<K extends keyof Holder>(options: Start, method: K, argument: Parameters<Holder[K]>[0]): Promise<Awaited<ReturnType<Holder[K]>>> {
  return broker<Awaited<ReturnType<Holder[K]>>>(options, { holder: { method, argument } });
}
export class BrokerNotConnected extends Error {}

export async function broker<T>(options: Start, payload: object, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new BrokerNotConnected('Dispatch was cancelled before connect', { cause: signal.reason });
  const socket = createConnection({ path: localIpcPath(socketDirectory(options.endpoint), 'dispatch-' + options.launch + '.sock'), signal });
  try {
    try { await once(socket, 'connect'); }
    catch (cause) { throw new BrokerNotConnected('Dispatch socket did not connect', { cause }); }
    const lines = createInterface({ input: socket });
    const reply = lines[Symbol.asyncIterator]().next();
    socket.write(JSON.stringify({ token: process.env.RAWDESK_EXECUTION_LINK, ...payload }) + '\n');
    const line = await reply;
    if (line.done) throw localFailure('EFFECT_UNKNOWN');
    const response = JSON.parse(line.value);
    if (response.error) throw response;
    return response.value;
  } finally { socket.destroy(); }
}

export function deliveryStore(options: Start, companyId: string, read: ReadCompany) {
  const snapshot = (query: CompanyRead): DeliveryServices['readCompany'] => async (company, project) => {
    const { rows } = await read(query);
    return project({ company, readRow: ref => rows.find(r => r.ref.domain === ref.domain && r.ref.id === ref.id)?.row });
  };
  const services: DeliveryServices = {
    holder: options.instance,
    root: join(options.endpoint.instanceRoot, 'companies', 'company-' + encodeURIComponent(companyId), 'artifacts'),
    worktrees: { resolve: ref => holder(options, 'resolve', ref), identify: tree => holder(options, 'identify', tree) },
    readCompany: snapshot({ domains: ['assignments.assignment', 'workspaces.worktree', 'artifacts.version'] }),
    canRead(tx, caller, assignment) {
      if (caller.principal === 'owner') return isLocalOwner(caller, tx.company);
      const session = (caller as ReturnType<typeof sessionCaller>).session;
      return session?.role.companyId === tx.company.companyId && (session.businessId === undefined || session.businessId === assignment.businessId) &&
        tx.readRow({ domain: 'session.token', id: session.tokenDigest })?.value.revoked === false;
    },
  };
  const store = createDeliveryStore(services);
  return { ...store, read(request, caller) {
    const session = (caller as ReturnType<typeof sessionCaller>).session;
    const company = request.target;
    const viewer = { author: { ...company, kind: caller.principal, subjectId: caller.subjectId }, trustedOwner: isLocalOwner(caller, company) };
    const readCompany = snapshot({ artifact: { company, ref: request.params.ref, viewer, tokenDigest: session?.tokenDigest } });
    return createDeliveryStore({ ...services, readCompany }).read(request, caller);
  } } satisfies typeof store;
}
