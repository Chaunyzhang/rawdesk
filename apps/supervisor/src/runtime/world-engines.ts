import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { basename, join, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type InstanceAddress } from '@rawdesk/contracts/base';
import type { BuildRef, UpdateTicket, WriterIdentity } from '@rawdesk/contracts/update';
import { engineAt, localIpcPath, socketPath, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { type openDevInstance, requestedDevCandidate } from '../dev-instance.js';
import type { hostDispatch } from '../host-dispatch.js';
import type { hostReconnect } from '../host-reconnect.js';
import type { hostTrees } from '../host-trees.js';
import { CandidatePreflightError, type startSupervisor } from '../start.js';
import { transient, type startEngineControl } from './engine-control.js';
import { selectedDirectory, versionDirectory } from './launcher.js';
import { RuntimeSupervisor } from './rollback.js';
import { HandoffTimeout, isActivated, matchesAttempt, readJournal, type RuntimePorts } from './select.js';
import { fault } from '@rawdesk/diagnostics/log';
import { recordAudit } from '@rawdesk/diagnostics/audit';

export function worldEngines(deps: {
  endpoint: LocalEndpoint; versionRoot: string; sockets: string; local: InstanceAddress; supervisor: Awaited<ReturnType<typeof startSupervisor>>;
  development: ReturnType<typeof openDevInstance> | undefined; control: ReturnType<typeof startEngineControl>;
  writers: Map<string, WriterIdentity>; transfers: Map<string, PromiseWithResolvers<WriterIdentity>>; released: Set<string>;
  retire(launchId: string): void; trees: ReturnType<typeof hostTrees>; reconnect: ReturnType<typeof hostReconnect>;
  serve: ReturnType<typeof hostDispatch>; onError(error: unknown): void;
}) {
  const { endpoint, versionRoot, sockets, local, supervisor, development, control, writers, transfers, released, retire,
    trees: { treePositions, spaceFor }, reconnect: { reattach, reconnectHosts }, serve, onError } = deps;
  const { instanceRoot } = endpoint;
  const { call, inspect, manifestAt, verifyBuild, writerCall } = control;
  // select, resume and an owner's rollback may overlap outside Task-30's mutation
  // queue. Only the operation which started a transfer may reject its waiting calls.
  const transition = new AsyncLocalStorage<typeof transfers>();
  function runTransition<T>(run: () => Promise<T>) {
    const owned: typeof transfers = new Map();
    return transition.run(owned, run).catch(error => {
      for (const [worldId, pending] of owned) {
        if (transfers.get(worldId) !== pending) continue;
        transfers.delete(worldId);
        pending.reject(error);
      }
      throw error;
    });
  }

  async function publicationFailure(ticket: UpdateTicket, candidate: BuildRef, error: unknown) {
    if (transient(error)) return;
    // A verifier's evidence can change between preparation and selection. Re-read
    // the installed manifest before attributing a failed handoff to the publication.
    try {
      const { manifest } = await verifyBuild(candidate);
      if (manifest.update?.updateId !== ticket.updateId || manifest.sourceRepository !== ticket.target.pullRequest.repository ||
          manifest.sourceCommit !== ticket.mergeReceipt.resultCommit) return 'Installed candidate differs from the confirmed merge';
    } catch (verification) {
      const code = (verification as NodeJS.ErrnoException)?.code;
      if (verification instanceof Error && verification !== control.failure && (!code || code === 'ENOENT' || code === 'ENOTDIR'))
        return verification.message;
      return;
    }
    if (error instanceof CandidatePreflightError) return error.message;
  }

  const brokers = new Map<string, ReturnType<typeof createServer>>();
  const launching = new Map<string, Promise<void>>();
  async function launch(directory: string, launchId: string, bootstrap: object) {
    if (launching.has(launchId)) return launching.get(launchId);
    if (supervisor.children.get(launchId)?.connected) return;
    const start = async () => {
      // A persisted attempt keeps its launch ID after a supervisor crash. Reclaim
      // only sockets with no listener, under the fixed launcher's instance lock.
      const dispatch = localIpcPath(sockets, 'dispatch-' + launchId + '.sock');
      for (const path of [dispatch, socketPath(endpoint, launchId)]) {
        if (!existsSync(path)) continue;
        const peer = createConnection(path);
        try { await once(peer, 'connect'); throw new Error('Launch is still listening: ' + launchId); }
        catch (reason) {
          if (!['ECONNREFUSED', 'ENOENT'].includes((reason as NodeJS.ErrnoException).code ?? '')) throw reason;
          rmSync(path, { force: true });
        } finally { peer.destroy(); }
      }
      const broker = createServer(socket => {
        socket.on('error', () => socket.destroy());
        void serve(socket, directory, launchId).catch(() => socket.destroy());
      });
      brokers.set(launchId, broker);
      broker.listen(dispatch);
      await once(broker, 'listening');
      const close = () => { broker.close(); brokers.delete(launchId); };
      try {
        const child = await supervisor.launch(directory, launchId, bootstrap, (message, child) => {
          if (message.prepared) {
            const prepared = message.prepared;
            void call('prepared', prepared, { stopped: !supervisor.children.has(prepared.previousWriter.engineLaunchId) })
              .then(() => { if (child.connected) child.send({ prepared: launchId }, () => {}); }, error => {
                onError(error);
                if (child.connected) child.send({ error: error instanceof Error ? { ...error, message: error.message } : error }, () => {});
              });
          } else if (message.published) void scanPublications().catch(onError);
          else if (message.writer?.engineLaunchId === launchId) {
            const writer: WriterIdentity = message.writer;
            if (!writers.has(writer.world.worldId)) {
              supervisor.registerWorld(writer.world.worldId, launchId);
              writers.set(writer.world.worldId, writer);
              void scanPublications().catch(onError);
            }
          }
        });
        child.once('exit', close);
      } catch (error) { close(); throw error; }
    };
    const pending = start();
    launching.set(launchId, pending);
    try { await pending; } finally { launching.delete(launchId); }
  }
  async function prepare(updateId: string, previousWriter: WriterIdentity, nextBuild: BuildRef, nextEngineLaunchId: string) {
    const directory = join(instanceRoot, versionDirectory(nextBuild));
    const signed = await verifyBuild(nextBuild);
    const request = { updateId, previousWriter, nextBuild, nextEngineLaunchId };
    const candidate = { world: previousWriter.world, build: nextBuild, engineLaunchId: nextEngineLaunchId,
      writerEpoch: previousWriter.writerEpoch + 1 };
    await launch(directory, nextEngineLaunchId, { build: nextBuild, previous: [], candidate,
      prepare: { ...request, signed, space: await spaceFor(previousWriter.world) } });
    return request;
  }
  async function withEngine<T>(launch: string, operation: () => Promise<T>): Promise<T> {
    const child = supervisor.children.get(launch);
    if (!child?.connected) throw new HandoffTimeout();
    const gone = Promise.withResolvers<never>();
    const exited = () => gone.reject(new HandoffTimeout());
    child.once('exit', exited);
    try { return await Promise.race([operation(), gone.promise]); }
    catch (error) {
      if (error instanceof HandoffTimeout || !child.connected || child.exitCode !== null || child.signalCode !== null) throw new HandoffTimeout();
      // A checkpoint rejection can reach us before the IPC exit event. Preserve the
      // operation's error only when this exact launch can still answer for itself.
      await Promise.race([engineAt(endpoint, launch).query({ protocolMajor: 1, commandId: randomUUID(),
        method: 'runtime.status', target: local, params: {} }), gone.promise]).catch(() => { throw new HandoffTimeout(); });
      throw error;
    } finally { child.off('exit', exited); }
  }
  const ports: RuntimePorts = {
    async recordRollback(writer, updateId, source) { await call('recordRollback', { writer, updateId, source }); },
    readBuildStatus: updateId => call('buildStatus', { updateId }),
    activation: {
      readExecution: (world, updateId) => call('readExecution', { world, updateId }),
      async handoff(request) {
        const { world } = request.previousWriter;
        let transfer = transfers.get(world.worldId);
        if (!transfer) {
          transfer = Promise.withResolvers<WriterIdentity>();
          void transfer.promise.catch(() => {});
          transfers.set(world.worldId, transfer);
          transition.getStore()?.set(world.worldId, transfer);
        }
        try {
          return await call('handoff', request, { stopped: !supervisor.children.has(request.previousWriter.engineLaunchId),
            positions: await treePositions(world) });
        } catch (error) {
          transfer.reject(error);
          if (transfers.get(world.worldId) === transfer) transfers.delete(world.worldId);
          throw error;
        }
      },
      acquire: ticket => withEngine(ticket.nextEngineLaunchId, () => call('acquire', ticket)),
      activate: selection => withEngine(selection.writer.engineLaunchId, () => call('activate', selection)),
    },
    verify: verifyBuild,
    async registerWriter(writer) {
      const previous = writers.get(writer.world.worldId);
      if (previous && previous.build.buildId !== writer.build.buildId) {
        recordAudit({ auditId: randomUUID(), atMs: Date.now(), kind: 'signedBuild', actorKind: 'updater', targetRef: writer.build.buildId,
          operation: 'build.activate', authorization: previous.build.buildId, result: 'switched', ruleVersion: writer.writerEpoch },
          error => onError(error));
      }
      await withEngine(writer.engineLaunchId, async () => {
        supervisor.register(writer.engineLaunchId);
        supervisor.registerWorld(writer.world.worldId, writer.engineLaunchId);
        writers.set(writer.world.worldId, writer);
        transfers.get(writer.world.worldId)?.resolve(writer);
        transfers.delete(writer.world.worldId);
        if (previous && previous.engineLaunchId !== writer.engineLaunchId) {
          released.add(previous.engineLaunchId);
          retire(previous.engineLaunchId);
        }
        await reattach(writer);
      });
    },
    async running() {
      const registration = supervisor.writer;
      if (!registration) return undefined;
      return engineAt(endpoint, registration.engineLaunchId).query({ protocolMajor: 1, commandId: randomUUID(),
        method: 'runtime.status', target: local, params: {} });
    },
    async prepareRollback(target) {
      supervisor.publish(await runtime.status(target.updateId));
      return prepare(target.updateId, target.writer, target.build, target.engineLaunchId);
    },
    async probe(writer) {
      const running = await ports.running();
      if (running?.engineLaunchId !== writer.engineLaunchId || running.buildId !== basename(versionDirectory(writer.build))) {
        // A selected engine that died points rollback at the crash summary the supervisor collected.
        const crashRef = supervisor.crashOf(writer.engineLaunchId);
        return { reason: 'Selected engine is offline or differs from the running build', ...(crashRef && { crashRef }) };
      }
      await writerCall(writer, 'probe');
    },
    async notifyFailure(observation, initiatingRoleId) {
      const { rejected } = await readJournal(instanceRoot);
      const beforeHandoff = rejected?.some(entry => entry.observation.updateId === observation.updateId) ?? false;
      const { writer } = await ports.activation.readExecution(observation.writer.world, observation.updateId);
      await writerCall(writer, 'notifyFailure', { observation, initiatingRoleId, beforeHandoff });
    },
    async cut(boundary) {
      if (['prepared', 'selectionRecorded', 'activationCommitted'].includes(boundary)) {
        supervisor.publish(await runtime.status((await readJournal(instanceRoot)).updates.at(-1)!.updateId));
      }
    },
    async activated(status) {
      supervisor.publish(status);
      if (status.stage === 'rolledBack') void scanPublications().catch(onError);
    },
  };
  const runtime = new RuntimeSupervisor(instanceRoot, local, ports);

  let retryScan: NodeJS.Timeout | undefined;
  function retryPublications() {
    retryScan ??= setTimeout(() => {
      retryScan = undefined;
      void scanPublications().catch(onError);
    }, 1000).unref();
  }
  let scanning: Promise<void> | undefined;
  let requestedScan = false;
  function scanPublications() {
    requestedScan = true;
    return scanning ??= (async () => {
      while (requestedScan) {
        requestedScan = false;
        const choice = development && requestedDevCandidate(instanceRoot, local.instanceId);
        if (development && !choice) continue;
        const selected = (worldId: string, actionId: string, updateId?: string) =>
          !development || (choice?.worldId === worldId && (choice.reference === actionId || choice.reference === updateId));
        const { merges, publications } = await inspect();
        for (const { world, actionId, repository, updateId, retentionOwner } of merges) {
          if (!selected(world.worldId, actionId, updateId)) continue;
          const writer = writers.get(world.worldId);
          if (!writer) continue;
          try {
            await call('prepareMerge', { writer, actionId, repository, updateId,
              ...(retentionOwner && !supervisor.children.has(retentionOwner) && { stoppedLaunchId: retentionOwner }) });
          } catch (error) { fault(error, { segment: 'prepare-merged-update', callId: actionId }); }
        }
        for (const pub of publications) {
          try {
            const { updateId, world } = pub.ticket;
            if (!selected(world.worldId, pub.ticket.consumption.actionId, updateId)) continue;
            const journal = await readJournal(instanceRoot);
            if (journal.updates.some(row => row.updateId === updateId) ||
                journal.rejected?.some(row => row.observation.updateId === updateId)) continue;
            const last = journal.updates.at(-1);
            if (last && (last.rollbackReason ? last.observation?.outcome !== 'rolledBack' : last.observation?.outcome !== 'healthy')) return;
            const { writer } = await ports.activation.readExecution(world, updateId);
            // An unavailable incumbent or a world on another build will be
            // reconsidered on registration or when the current selection settles.
            if (!supervisor.children.get(writer.engineLaunchId)?.connected ||
                await selectedDirectory(instanceRoot) !== versionDirectory(writer.build)) continue;
            const nextEngineLaunchId = randomUUID();
            const attempt = { ...pub, previousWriter: writer, nextEngineLaunchId };
            try {
              await prepare(updateId, writer, pub.candidate, nextEngineLaunchId);
              const status = await runTransition(() => development ? development.selectCandidate(runtime, attempt) : runtime.select(attempt));
              if (status.stage === 'healthy') supervisor.publish(status);
            } catch (error) {
              const state = await ports.activation.readExecution(world, updateId);
              if (state.writer.engineLaunchId !== nextEngineLaunchId) supervisor.children.get(nextEngineLaunchId)?.kill();
              const failure = isDeepStrictEqual(state.writer, writer) && supervisor.children.get(writer.engineLaunchId)?.connected
                ? await publicationFailure(pub.ticket, pub.candidate, error) : undefined;
              if (!failure) {
                onError(error);
                retryPublications();
                continue;
              }
              await runtime.rejectPublication(attempt, failure);
              supervisor.publish(await runtime.status(updateId));
            }
          } catch (error) { onError(error); }
        }
      }
    })().finally(() => { scanning = undefined; });
  }
  async function boot() {
    const recovering: WriterIdentity[] = [];
    const root = realpathSync(instanceRoot);
    const directory = join(root, await selectedDirectory(root));
    const runningSelected = process.platform === 'win32'
      ? win32.relative(win32.toNamespacedPath(versionRoot), win32.toNamespacedPath(directory)) === ''
      : versionRoot === directory;
    const snapshot = await inspect();
    const record = (await readJournal(instanceRoot)).updates.at(-1);
    const state = record && await ports.activation.readExecution(record.attempt.previousWriter.world, record.updateId);
    const resumeSelected = !record || !state || record.observation?.outcome === 'healthy' ||
      record.observation?.outcome === 'rolledBack' || isActivated(record.selection, state);
    // Each database retains its own acquired build and epoch, including when only
    // one of several worlds has taken the instance's latest version.
    const groups = new Map<string, WriterIdentity[]>();
    if (resumeSelected || snapshot.initial.length) groups.set(directory, []);
    for (const writer of snapshot.writers) {
      if (!resumeSelected && writer.world.worldId === state?.writer.world.worldId) continue;
      const path = join(root, versionDirectory(writer.build));
      const group = groups.get(path) ?? [];
      group.push(writer);
      groups.set(path, group);
    }
    for (const [path, previous] of groups) {
      const id = randomUUID();
      const initial = path === directory ? snapshot.initial : [];
      let build: BuildRef;
      const observing = record && !record.rollbackReason && record.observation?.outcome !== 'healthy' &&
        path === join(root, versionDirectory(record.candidate));
      try {
        if (observing && !runningSelected && path === directory) throw new Error('Fixed launcher fell back to the healthy supervisor');
        build = (observing ? await verifyBuild(record.candidate) : await manifestAt(path)).manifest.build;
        await launch(path, id, { build, previous, initial });
      } catch (error) {
        if (!observing) throw error;
        onError(error);
        continue; // observe() checks the offline candidate and rolls back using the healthy guardian.
      }
      if (path === directory && resumeSelected) supervisor.register(id);
      for (const world of [...previous, ...initial.map(world => ({ world, writerEpoch: 1 }))]) {
        const writer = { ...world, build, engineLaunchId: id };
        supervisor.registerWorld(writer.world.worldId, id);
        writers.set(writer.world.worldId, writer);
        recovering.push(writer);
      }
    }
    if (!resumeSelected && record && state) {
      const { previousWriter, nextBuild: build, nextEngineLaunchId: id, ticket } = record.attempt;
      // A rollback whose new preparation was never recorded goes through prepareHealthy itself.
      if (!record.rollbackReason || ticket || matchesAttempt(state.writer, record.attempt)) {
        const candidate = { world: previousWriter.world, build, engineLaunchId: id, writerEpoch: previousWriter.writerEpoch + 1 };
        try {
          await verifyBuild(build);
          await launch(join(root, versionDirectory(build)), id, { build, previous: [], candidate });
        } catch (error) { onError(error); } // An unavailable candidate is reconciled by advance().
      }
    }
    const resumed = await runTransition(() => runtime.resume());
    await reconnectHosts().catch(onError);
    for (const writer of recovering) if (writers.get(writer.world.worldId) === writer) await writerCall(writer, 'run');
    if (resumed.stage === 'healthy') supervisor.publish(await runtime.status());
    await scanPublications();
  }
  const ready: Pick<RuntimeSupervisor, 'handle' | 'status' | 'restartDesktop'> = {
    handle: (request, caller) => request.method === 'runtime.rollback'
      ? runTransition(() => runtime.handle(request, caller)) : runtime.handle(request, caller),
    status: id => runtime.readStatus(id),
    restartDesktop: (id, writer, closed) => runtime.restartDesktop(id, writer, closed),
  };
  return { boot, scanPublications, ready };
}
