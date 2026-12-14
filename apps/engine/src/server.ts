import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread, workerData, type MessagePort } from 'node:worker_threads';
import { operations, type InstanceAddress, type Receipt, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { listenLocal, localFailure, readLocalIdentity, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { markCommand } from '@rawdesk/diagnostics/control-timing';
import { installCrashCapture } from '@rawdesk/diagnostics/crash';
import { createDiagnostics, installDiagnostics, processDiagnostics } from '@rawdesk/diagnostics/log';
import { startMetrics } from '@rawdesk/diagnostics/metrics';
import { serveWorldWriter } from '@rawdesk/sqlite-store/writer';
import { mailHandlers, mailboxReaders, markMailReceived } from './runtime/mail-routes.js';
import { validateEngineRequest, warmWorldPage } from './runtime/operation-groups.js';
import { openWorlds, type ReadContext, type ReadWorld } from './runtime/world-runtime.js';
import type { firstWorldThreads } from './runtime/world-threads.js';

export { mailHandlers } from './runtime/mail-routes.js';
export { readRoster } from './runtime/world-runtime.js';

export interface EngineStart {
  endpoint: LocalEndpoint;
  instance: InstanceAddress;
  launch: string;
  buildId: string;
  pluginsDir?: string;
}

export function defaultPreinstalledPluginsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const levelsUp = basename(dirname(here)) === 'target' ? ['..', '..', '..', '..'] : ['..', '..', '..'];
  return resolve(here, ...levelsUp, 'plugins');
}

type OperationKind = 'command' | 'query' | 'subscription';
export interface EngineOperationGroup {
  operations: Readonly<Record<string, { kind: OperationKind }>>;
  validate: (request: unknown) => boolean;
}

export interface EngineAssembly {
  groups?: readonly EngineOperationGroup[];
  readers?: Readonly<Record<string, (request: WireCommandEnvelope, context: ReadContext) => AsyncIterable<unknown>>>;
  baseGroup?: boolean;
  worldReader?(id: string): { read: ReadWorld['read']; writerPort(): MessagePort };
  writerEntry?: URL;
  firstWorld?: ReturnType<typeof firstWorldThreads>;
  writerData?: Record<string, unknown>;
  samplePort?(): MessagePort;
}

if (!isMainThread && workerData?.rawdeskMailWriter) serveWorldWriter(mailHandlers(workerData.world, dirname(workerData.path)));

export async function startEngine(options: EngineStart, assembly: EngineAssembly = {}) {
  const { instance, endpoint, launch, buildId } = options;
  if (!isDeepStrictEqual(instance, readLocalIdentity(endpoint).instance)) throw localFailure('INSTANCE_MISMATCH');
  const catalog = new Map<string, { kind: OperationKind; validate: EngineOperationGroup['validate'] }>();
  const worlds = openWorlds(options, assembly, new URL(import.meta.url), () => { void warmWorldPage(catalog); });
  for (const group of [...(assembly.baseGroup === false ? [] : [{ operations, validate: getValidator() }]), ...(assembly.groups ?? [])]) {
    for (const [method, { kind }] of Object.entries(group.operations)) {
      if (catalog.has(method)) throw new Error('Duplicate operation: ' + method);
      catalog.set(method, { kind, validate: group.validate });
    }
  }
  const readers = new Map(Object.entries({ ...worlds.readers, ...mailboxReaders, ...assembly.readers }));
  const diagnostics = processDiagnostics()?.root === endpoint.instanceRoot ? processDiagnostics()!
    : createDiagnostics({ root: endpoint.instanceRoot, component: 'engine', build: buildId, launchId: launch });
  const listener = await listenLocal(endpoint, launch, async function* ({ kind, request }, source, signal) {
    const start = performance.now();
    markMailReceived(endpoint.instanceRoot, request);
    const id = typeof request.commandId === 'string' && request.commandId.length > 0 ? request.commandId : randomUUID();
    const operation = catalog.get(request.method);
    const method = typeof request.method === 'string' ? request.method : 'unknown';
    const opKind = operation?.kind ?? (kind === 'subscription' || kind === 'command' ? kind : 'query');
    const segment = diagnostics.span('engine.' + opKind, { commandId: id });
    const record = (result: string, receipt?: Receipt) => {
      const durationMs = performance.now() - start;
      diagnostics.op({ method, commandId: id, kind: opKind, result, durationMs,
        ...(method === 'tools.call' && worlds.toolFields(request, receipt)) });
      segment.end(result);
    };
    let delivered = 0;
    try {
      validateEngineRequest(kind, request, operation, id);
      markCommand(request, 'enteredMs');
      const caller: AuthenticatedCaller = { source, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
      if (operation.kind === 'command') {
        const receipt = await worlds.write(request, caller, id);
        record('error' in receipt ? receipt.error.code : receipt.status, receipt);
        yield receipt;
        return;
      }
      const read = readers.get(request.method);
      if (!read) throw localFailure('PROTOCOL_UNSUPPORTED', id);
      if (operation.kind === 'subscription') diagnostics.note({ kind: 'subscription', method, commandId: id, result: 'opened' });
      for await (const value of worlds.read(request, caller, signal, id, read)) {
        if (operation.kind === 'query' && delivered === 0) record('read');
        delivered++;
        yield value;
      }
      if (operation.kind === 'subscription') record(signal.aborted ? 'closed' : 'ended');
    } catch (reason) {
      const known = (reason as ReturnType<typeof localFailure> | null)?.error;
      const problem = known ? reason as ReturnType<typeof localFailure> :
        localFailure(operation?.kind === 'command' ? 'EFFECT_UNKNOWN' : 'HOST_OFFLINE', id);
      // The original cause is kept here; the caller only ever sees the stable code.
      if (!known) diagnostics.fault(reason, { commandId: id, method, segment: 'engine.' + opKind });
      record(signal.aborted && operation?.kind === 'subscription' ? 'closed' : problem.error.code);
      throw problem;
    } finally {
      // A consumer that stops reading ends the generator without an error or a result.
      if (delivered && operation?.kind === 'subscription' && !signal.aborted) record('disconnected');
      segment.end('abandoned');
    }
  });
  worlds.prewarm();
  return { registration: { ...instance, engineLaunchId: launch }, async close() {
    await listener.close();
    await worlds.close();
  } };
}

// Called by bin/engine.js. Writer workers load this same module and install only their synchronous handlers.
export async function runEngine(argv = process.argv.slice(2), assembly: EngineAssembly = {}) {
  if (!isMainThread) return;
  if (!process.send) throw new Error('Engine requires supervisor registration');
  const [options] = await once(process, 'message') as [EngineStart];
  if (!argv.includes('--instance=' + options.endpoint.instanceId)) throw localFailure('INSTANCE_MISMATCH');
  const diagnostics = installDiagnostics(createDiagnostics({ root: options.endpoint.instanceRoot, component: 'engine',
    build: options.buildId, launchId: options.launch }));
  installCrashCapture(diagnostics, { interfaceVersion: 'protocol-1' });
  startMetrics(diagnostics);
  const engine = await startEngine(options, assembly);
  const stop = () => { void engine.close().finally(() => process.exit()); };
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  process.send(engine.registration);
}
