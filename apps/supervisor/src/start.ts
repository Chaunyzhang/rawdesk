import { AsyncLocalStorage } from 'node:async_hooks';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fstatSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { platformLayout, type EngineEndpointRegistration } from '@rawdesk/contracts/base';
import * as localTransport from '@rawdesk/device-transport/local';
import {
  localFailure, readLocalIdentity, socketPath, type LocalEndpoint,
} from '@rawdesk/device-transport/local';
import type { UpdateStatus } from '@rawdesk/contracts/update';
import { operations } from '@rawdesk/contracts/update/operations';
import { getValidator } from '@rawdesk/contracts/update/validate';
import type { RuntimeSupervisor } from './runtime/rollback.js';
import { versionDirectory } from './runtime/launcher.js';
import { collectChildExit, installCrashCapture } from '@rawdesk/diagnostics/crash';
import { createDiagnostics, installDiagnostics, processDiagnostics } from '@rawdesk/diagnostics/log';
import { startMetrics } from '@rawdesk/diagnostics/metrics';

import { instanceConfiguration, startPairing, type PairOptions } from './pairing.js';
import * as portPreviewMod from '@rawdesk/device-transport/port-preview';
import { combinePreviewOperations } from '@rawdesk/device-transport/port-preview';
import * as listeners from '@rawdesk/system-integrations/ports/listeners';
import * as nativeOwnerService from '@rawdesk/system-integrations/native-owner/service';
import { fault } from '@rawdesk/diagnostics/log';
import { setAuditRoot } from '@rawdesk/diagnostics/audit';

const testSupervisorEnv = new AsyncLocalStorage<Record<string, string | undefined>>();

export function runWithTestSupervisorEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  return testSupervisorEnv.run(env, fn);
}

export class CandidatePreflightError extends Error {}

// Publish fully written installation data once, including when two instances start together.
function installFile(path: string, data: string) {
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
  try { linkSync(tmp, path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally { unlinkSync(tmp); }
}

export function installLocalIdentity(endpoint: LocalEndpoint, expectedDeviceId?: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(endpoint.instanceId) || basename(endpoint.instanceRoot) !== endpoint.instanceId) {
    throw localFailure('INSTANCE_MISMATCH');
  }
  mkdirSync(endpoint.instanceRoot, { recursive: true, mode: 0o700 });
  const deviceFile = join(dirname(dirname(endpoint.instanceRoot)), 'device-id');
  installFile(deviceFile, expectedDeviceId ?? randomUUID());
  const instance = { deviceId: readFileSync(deviceFile, 'utf8'), instanceId: endpoint.instanceId };
  if (expectedDeviceId !== undefined && instance.deviceId !== expectedDeviceId) throw localFailure('INSTANCE_MISMATCH');
  installFile(join(endpoint.instanceRoot, 'local-identity.json'),
    JSON.stringify({ instance, key: randomBytes(32).toString('hex') }));
  const installed = readLocalIdentity(endpoint).instance;
  if (installed.deviceId !== instance.deviceId) throw localFailure('INSTANCE_MISMATCH');
  return installed;
}

export function localStartSlots(requested: number, actualNofile: number): number {
  return Math.floor(requested * Math.min(1, actualNofile / 65536));
}

// The launcher runs current/bin/supervisor.js with the selected version as cwd.
export async function startSupervisor(endpoint: LocalEndpoint, versionRoot: string,
  runtimeReady: Promise<Pick<RuntimeSupervisor, 'handle' | 'status' | 'restartDesktop'>>, key: string,
  waitForTransfer?: (worldId?: string) => Promise<unknown> | undefined, pairingOptions?: PairOptions | ((config: ReturnType<typeof instanceConfiguration>) => PairOptions)) {
  const instance = installLocalIdentity(endpoint);
  const children = new Map<string, ChildProcess>();
  const worldLaunches = new Map<string, string>();
  const firstWriter = Promise.withResolvers<void>();
  let published: EngineEndpointRegistration | undefined;
  function endpointFor(worldId?: string) {
    const launch = (worldId ? worldLaunches.get(worldId) : undefined) ?? published?.engineLaunchId;
    if (launch && children.get(launch)?.connected) return { ...instance, engineLaunchId: launch };
    if (!worldId) {
      for (const other of worldLaunches.values()) {
        if (children.get(other)?.connected) return { ...instance, engineLaunchId: other };
      }
    }
  }
  const envStore = testSupervisorEnv.getStore();
  const effectiveEnv = envStore ? { ...process.env, ...envStore } : process.env;
  const exited = Promise.withResolvers<void>();
  const build = basename(versionRoot);
  const diagnostics = processDiagnostics()?.root === endpoint.instanceRoot && processDiagnostics()!.identity.component === 'supervisor'
    ? processDiagnostics()! : installDiagnostics(createDiagnostics({ root: endpoint.instanceRoot, component: 'supervisor', build, launchId: randomUUID() }));
  const crashes = new Map<string, string>();
  setAuditRoot(endpoint.instanceRoot);
  const actualNofile = Number(process.platform === 'win32' ? effectiveEnv.RAWDESK_HANDLE_CAPACITY : effectiveEnv.RAWDESK_NOFILE);
  if (!Number.isSafeInteger(actualNofile) || actualNofile < 1) throw new Error('Missing launcher descriptor limit');
  if (process.platform !== 'win32' && actualNofile < 65536) {
    diagnostics.note({ kind: 'process', segment: 'descriptor-limit', result: 'nofile-limited', readings: { nofile: actualNofile, wanted: 65536 } });
  }
  const lockFd = effectiveEnv.RAWDESK_SUPERVISOR_LOCK_FD;
  if (process.platform !== 'win32' && lockFd !== undefined) {
    const held = fstatSync(Number(lockFd));
    const lock = statSync(join(endpoint.instanceRoot, 'supervisor.lock'));
    if (held.dev !== lock.dev || held.ino !== lock.ino) throw localFailure('INSTANCE_MISMATCH');
    rmSync(socketPath(endpoint, 'supervisor'), { force: true });
  }
  const changes = new Set<(status: UpdateStatus) => void>();
  const validate = getValidator();
  const config = instanceConfiguration(endpoint, instance, effectiveEnv);
  const preview = portPreviewMod.portPreviewHost(instance, listeners.listenerReader());
  const basePairing = typeof pairingOptions === 'function' ? pairingOptions(config) : pairingOptions;
  const identity = basePairing?.identity ?? (config.kind === 'production'
    ? { open: () => nativeOwnerService.bindDeviceIdentity(config, endpoint.instanceRoot).open() } : undefined);
  const pairing = await startPairing(endpoint, config, {
    ...basePairing, ...(identity && { identity }), remote: combinePreviewOperations(basePairing?.remote, preview.remote),
  }, preview);
  const listener = await localTransport.listenLocal(endpoint, 'supervisor', (frame, source, signal) => logged(frame, signal, serve(frame, source, signal)), pairing.preview)
    .catch(async error => { await pairing.close(); throw error; });
  // Every request through the supervisor gets one operation line and one trace segment.
  async function* logged(frame: { kind: string; request?: { method?: unknown; commandId?: unknown } }, signal: AbortSignal, inner: AsyncGenerator<unknown>) {
    const started = performance.now();
    const method = typeof frame.request?.method === 'string' ? frame.request.method : frame.kind;
    const commandId = typeof frame.request?.commandId === 'string' ? frame.request.commandId : undefined;
    const kind = frame.kind === 'command' || frame.kind === 'subscription' ? frame.kind : 'query';
    const segment = diagnostics.span('supervisor.' + kind, { commandId });
    let result = 'ok';
    try {
      let first = true;
      for await (const value of inner) {
        if (first && kind !== 'subscription') diagnostics.op({ method, commandId, kind, result: 'read', durationMs: performance.now() - started });
        first = false;
        yield value;
      }
    } catch (error) {
      const code = (error as { error?: { code?: string } })?.error?.code;
      result = code ?? 'EFFECT_UNKNOWN';
      if (!code) diagnostics.fault(error, { commandId, method, segment: 'supervisor.' + kind });
      diagnostics.op({ method, commandId, kind, result, durationMs: performance.now() - started });
      throw error;
    } finally {
      if (kind === 'subscription' && result === 'ok') diagnostics.op({ method, commandId, kind, result: signal.aborted ? 'closed' : 'ended', durationMs: performance.now() - started });
      segment.end(result);
    }
  }
  async function* serve({ kind, worldId, mailWriter, request }: Parameters<Parameters<typeof localTransport.listenLocal>[2]>[0],
    source: Parameters<Parameters<typeof localTransport.listenLocal>[2]>[1], signal: AbortSignal) {
    if (kind === 'executorSession' && config.mode === 'executor' && basePairing?.sessionRpc) {
      yield await basePairing.sessionRpc(request, source, signal);
      return;
    }
    if (kind === 'discover') {
      if (config.mode === 'executor') throw localFailure('HOST_OFFLINE');
      // A fresh client first discovers the instance without a world. Its old
      // default endpoint can already be gone while a replacement is acquiring.
      if ((mailWriter && worldId) || (!worldId && !endpointFor())) await waitForTransfer?.(worldId);
      if (!endpointFor(worldId)) await firstWriter.promise;
      const registration = endpointFor(worldId);
      if (!registration) throw localFailure('HOST_OFFLINE');
      yield registration;
      return;
    }
    if (request && typeof request.method === 'string' && pairing.handles(request.method)) {
      yield* pairing.local(kind, request, source, signal);
      return;
    }
    if (config.mode === 'executor') throw localFailure('HOST_OFFLINE', request?.commandId);
    const operation = operations[request?.method as keyof typeof operations];
    if (!operation || kind !== operation.kind || !validate(request)) throw localFailure('INVALID_ARGUMENT', request?.commandId);
    if (request.target.deviceId !== instance.deviceId || request.target.instanceId !== instance.instanceId)
      throw localFailure('INSTANCE_MISMATCH', request.commandId);
    const runtime = await runtimeReady;
    if (request.method !== 'runtime.watchStatus') {
      yield await runtime.handle(request, { source, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 });
      return;
    }
    const { desktopBuild, updateId } = request.params;
    const queue: UpdateStatus[] = [];
    let wake = Promise.withResolvers<void>();
    const deliver = (status: UpdateStatus) => {
      if (updateId !== undefined && status.updateId !== updateId) return;
      queue.push(status);
      wake.resolve();
    };
    const closed = once(signal, 'abort').then(() => {});
    changes.add(deliver);
    let restarting: number | undefined;
    try {
      const first = await runtime.status(updateId as string | undefined);
      if (!queue.length) deliver(first);
      while (!signal.aborted) {
        const status = queue.shift();
        if (!status) {
          wake = Promise.withResolvers<void>();
          await Promise.race([wake.promise, closed]);
          continue;
        }
        const selected = status.selection?.writer;
        if (desktopBuild && selected && status.updateId && status.activation &&
            ['activated', 'observing', 'healthy', 'rolledBack'].includes(status.stage) &&
            basename(versionDirectory(selected.build)) !== desktopBuild && restarting !== selected.writerEpoch) {
          restarting = selected.writerEpoch;
          void runtime.restartDesktop(status.updateId, selected, closed).catch(error => fault(error, { segment: 'desktop-restart' }));
        }
        yield status;
      }
    } finally { changes.delete(deliver); }
  }

  const env: NodeJS.ProcessEnv = { ...effectiveEnv, RAWDESK_EXECUTION_LINK: key };
  delete env.RAWDESK_SUPERVISOR_LOCK_FD;
  async function launch(directory: string, launchId: string, bootstrap: object,
    onMessage: (message: any, child: ChildProcess) => void) {
    if (config.mode === 'executor') throw localFailure('HOST_OFFLINE');
    const started = performance.now();
    const child = fork(join(directory, 'bin/engine.js'), [`--instance=${instance.instanceId}`], {
      execPath: join(directory, platformLayout().versionFiles.node), cwd: directory, env, execArgv: [],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    children.set(launchId, child);
    const ready = Promise.withResolvers<void>();
    child.once('error', ready.reject);
    child.once('exit', (code, signal) => {
      const crashId = collectChildExit(endpoint.instanceRoot, { component: 'engine', pid: child.pid, launchId, build: basename(directory),
        exitCode: code, signal, collectedBy: 'supervisor', expected: stopping || child.killed });
      if (crashId) {
        crashes.set(launchId, crashId);
        diagnostics.note({ kind: 'crash', callId: launchId, code: signal ?? 'exit-' + code, segment: 'engine-exit', reason: crashId });
      }
      if (children.get(launchId) === child) children.delete(launchId);
      if (published?.engineLaunchId === launchId) published = undefined;
      ready.reject(localFailure('HOST_OFFLINE'));
    });
    child.on('message', (message: any) => {
      if (message.engineLaunchId === launchId && message.instanceId === instance.instanceId && message.deviceId === instance.deviceId) ready.resolve();
      else if (message.preparationError) {
        const failure = message.preparationError;
        ready.reject(typeof failure === 'string' ? new CandidatePreflightError(failure) : failure);
      }
      else onMessage(message, child);
    });
    child.send({ endpoint, instance, launch: launchId, buildId: basename(directory), ...bootstrap },
      error => { if (error) ready.reject(error); });
    try { await ready.promise; } catch (error) {
      if (children.get(launchId) === child) children.delete(launchId);
      child.kill();
      throw error;
    }
    diagnostics.op({ method: 'engine.launch', commandId: launchId, kind: 'internal', result: 'ready', durationMs: performance.now() - started });
    return child;
  }
  function register(launch: string) {
    if (!children.get(launch)?.connected) throw localFailure('HOST_OFFLINE');
    published = { ...instance, engineLaunchId: launch };
    firstWriter.resolve();
  }
  function registerWorld(worldId: string, launch: string) {
    if (!children.get(launch)?.connected) throw localFailure('HOST_OFFLINE');
    worldLaunches.set(worldId, launch);
  }
  const shutdown = new AbortController();
  let stopping = false;
  async function close() {
    if (stopping) return exited.promise;
    stopping = true;
    shutdown.abort();
    firstWriter.resolve();
    process.off('SIGTERM', stop).off('SIGINT', stop);
    await pairing.close();
    await Promise.all([listener.close(), ...Array.from(children.values(), child => {
      const done = once(child, 'close');
      child.kill();
      return done;
    })]);
    exited.resolve();
  }
  const stop = () => { void close(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return { instance, config, pairing, shutdown: shutdown.signal as AbortSignal, launch, register, registerWorld, endpointFor, children, get writer() { return published; }, close, exited: exited.promise,
    diagnostics, crashOf: (launchId: string) => crashes.get(launchId),
    finishStartup: firstWriter.resolve,
    publish(status: UpdateStatus) { for (const deliver of changes) deliver(status); } };
}
