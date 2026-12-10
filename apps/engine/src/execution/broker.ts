import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isLocalOwner } from '@rawdesk/command-runtime/session-caller';
import type { DeliveryServices } from '@rawdesk/artifact-store/delivery';
import { createDeliveryStore } from '@rawdesk/artifact-store/delivery';
import type { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CommandError } from '@rawdesk/contracts/base';
import type { TreeRef } from '@rawdesk/contracts/driver';
import { connectWithSignal, localFailure, socketDirectory, localIpcPath } from '@rawdesk/device-transport/local';
import type { WorldRead, WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import type { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import type { Start } from '../runtime/writer-config.js';
import type { MailIntent } from './wake.js';

export type ReadWorld = (query: WorldRead) => Promise<WorldSnapshot>;
export function failure(reason: unknown, commandId: string) {
  const value = reason as Partial<CommandError> & { error?: CommandError; hint?: unknown };
  const error = value?.error ?? value;
  const hint = typeof value?.hint === 'string' ? { hint: value.hint } : {};
  return error?.code && error.location && error.retry ? { error: { code: error.code, location: error.location,
    retry: error.retry, correlationId: commandId }, ...hint } : localFailure('EFFECT_UNKNOWN', commandId);
}

type Holder = ReturnType<typeof createWorktreeHolder> & {
  releaseTree(seat: Pick<MailIntent['round'], 'role' | 'occupancyGeneration'> & { tree: TreeRef }): Promise<void>;
  closeWorker(seat: Pick<MailIntent['round'], 'role' | 'occupancyGeneration'> & { trees: TreeRef[] }): Promise<void>;
};
export async function holder<K extends keyof Holder>(options: Start, method: K, argument: Parameters<Holder[K]>[0]): Promise<Awaited<ReturnType<Holder[K]>>> {
  return broker<Awaited<ReturnType<Holder[K]>>>(options, { holder: { method, argument } });
}
export class BrokerNotConnected extends Error {}

export type TestBroker = (options: Start, payload: object, signal?: AbortSignal) => Promise<unknown>;

export async function broker<T>(options: Start & { testBroker?: TestBroker }, payload: object, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new BrokerNotConnected('Dispatch was cancelled before connect', { cause: signal.reason });
  if (options.testBroker) return await options.testBroker(options, payload, signal) as T;
  const socket = connectWithSignal({ path: localIpcPath(socketDirectory(options.endpoint), 'dispatch-' + options.launch + '.sock') }, signal);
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

export function deliveryStore(options: Start, worldId: string, read: ReadWorld) {
  const snapshot = (query: WorldRead): DeliveryServices['readWorld'] => async (world, project) => {
    const { rows } = await read(query);
    return project({ world, readRow: ref => rows.find(r => r.ref.domain === ref.domain && r.ref.id === ref.id)?.row });
  };
  const services: DeliveryServices = {
    holder: options.instance,
    root: join(options.endpoint.instanceRoot, 'worlds', 'world-' + encodeURIComponent(worldId), 'artifacts'),
    worktrees: { resolve: ref => holder(options, 'resolve', ref), identify: tree => holder(options, 'identify', tree) },
    readWorld: snapshot({ domains: ['assignments.assignment', 'workspaces.worktree', 'artifacts.version'] }),
    canRead(tx, caller, assignment) {
      if (caller.principal === 'owner') return isLocalOwner(caller, tx.world);
      const session = (caller as ReturnType<typeof sessionCaller>).session;
      return session?.role.worldId === tx.world.worldId &&
        (session.scope === 'world' || (assignment.scope === 'node' && session.scopeId === assignment.scopeId)) &&
        tx.readRow({ domain: 'session.token', id: session.tokenDigest })?.value.revoked === false;
    },
  };
  const store = createDeliveryStore(services);
  return { ...store, read(request, caller) {
    const session = (caller as ReturnType<typeof sessionCaller>).session;
    const world = request.target;
    const viewer = { author: { ...world, kind: caller.principal, subjectId: caller.subjectId }, trustedOwner: isLocalOwner(caller, world) };
    const readWorld = snapshot({ artifact: { world, ref: request.params.ref, viewer, tokenDigest: session?.tokenDigest } });
    return createDeliveryStore({ ...services, readWorld }).read(request, caller);
  } } satisfies typeof store;
}
