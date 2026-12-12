import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { transferableAbortSignal } from 'node:util';
import { Worker } from 'node:worker_threads';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { BuildRef, ProxyWatermark, SignedBuild, UpdateTicket, WriterIdentity } from '@rawdesk/contracts/update';
import type { LocalEndpoint } from '@rawdesk/device-transport/local';
import { wrapperMarker } from '@rawdesk/system-integrations/git/resolve';
import type { startSupervisor } from '../start.js';
import { installedBuildVerifier, versionDirectory } from './launcher.js';
import { fault, note } from '@rawdesk/diagnostics/log';
import { recordAudit } from '@rawdesk/diagnostics/audit';

export type WriterCall = (writer: WriterIdentity, action: string, value?: unknown, signal?: AbortSignal) => Promise<unknown>;

export function transient(error: unknown) {
  const reason = error as { code?: string; errcode?: number; error?: { code?: string } } | undefined;
  return ['WRITE_CONFLICT', 'HOST_OFFLINE', 'EFFECT_UNKNOWN', 'SQLITE_BUSY', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE']
    .includes(reason?.error?.code ?? reason?.code ?? '') || reason?.errcode === 5 || reason?.errcode === 6;
}

// Load the installed engine's read-only execution reader and activation protocol on
// a private thread. Queries and rollback still work after the selected child dies.
export function startEngineControl(endpoint: LocalEndpoint, versionRoot: string, key: string, supervisor: Awaited<ReturnType<typeof startSupervisor>>) {
  const { instanceRoot } = endpoint;
  const toolPath = (process.env.PATH ?? '').split(delimiter)
    .filter(directory => isAbsolute(directory) && !existsSync(join(directory, wrapperMarker))).join(delimiter);
  const control = new Worker(join(versionRoot, 'bin/engine.js'), { workerData: { runtimeControl: true, endpoint, key, toolPath } });
  const calls = new Map<number, ReturnType<typeof Promise.withResolvers<any>>>();
  let nextCall = 0;
  let controlFailure: Error | undefined;
  control.on('message', ({ id, result, error, buildStatus }) => {
    if (buildStatus) { supervisor.publish(buildStatus); return; }
    const call = calls.get(id);
    if (!call) return;
    calls.delete(id);
    if (error) call.reject(error);
    else call.resolve(result);
  });
  control.on('error', error => { controlFailure = error; fault(error, { segment: 'engine-control' }); });
  control.once('exit', code => {
    if (code !== 0) note({ kind: 'crash', segment: 'engine-control', code: 'exit-' + code, result: 'thread-exit' });
    controlFailure ??= new Error('Engine control reader exited');
    for (const call of calls.values()) call.reject(controlFailure);
    calls.clear();
  });
  async function call<T>(action: string, value: unknown, options: { stopped?: boolean; positions?: ProxyWatermark[] } = {}, signal?: AbortSignal): Promise<T> {
    if (controlFailure) throw controlFailure;
    const id = ++nextCall;
    const result = Promise.withResolvers<T>();
    calls.set(id, result);
    const cancellation = signal && transferableAbortSignal(signal);
    control.postMessage({ id, action, value, ...options, signal: cancellation }, cancellation ? [cancellation] : []);
    return result.promise;
  }
  const inspect = () => call<{ writers: WriterIdentity[]; initial: WorldAddress[];
    merges: { world: WorldAddress; actionId: string; repository: string; updateId?: string; retentionOwner?: string }[]; publications: {
    ticket: UpdateTicket; candidate: BuildRef; initiatingRoleId: string }[] }>('inspect', {});
  const manifestAt = (directory: string) => call<SignedBuild>('manifest', { directory });
  const verifyInstalled = installedBuildVerifier(instanceRoot, build => manifestAt(join(instanceRoot, versionDirectory(build))));
  // Every check of a signed build is audited, accepted or refused, by build id.
  const verifyBuild: typeof verifyInstalled = async (...args) => {
    const build = args[0] as { buildId?: string };
    const audit = (result: string) => recordAudit({ auditId: randomUUID(), atMs: Date.now(), kind: 'signedBuild', actorKind: 'updater',
      targetRef: build?.buildId ?? 'unknown', operation: 'build.verify', result }, error => fault(error, { segment: 'build-audit', category: 'disk' }));
    try { const verified = await verifyInstalled(...args); audit('verified'); return verified; }
    catch (error) { audit('refused'); throw error; }
  };
  const writerCall = (writer: WriterIdentity, action: string, value?: unknown, signal?: AbortSignal) => call('writer', { writer, action, value }, {}, signal);
  return { call, inspect, manifestAt, verifyBuild, writerCall, terminate: () => control.terminate(), get failure() { return controlFailure; } };
}
