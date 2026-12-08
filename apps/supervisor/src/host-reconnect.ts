import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { DriverHandshake } from '@rawdesk/contracts/driver';
import type { ProcessIdentity, TreeChallenge, TreeRef } from '@rawdesk/contracts/tree';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { localIpcPath, localFailure } from '@rawdesk/device-transport/local';
import {
  readProcessSnapshot, sameProcess, socketPeerPid, verifyTreeIdentity,
} from '@rawdesk/process-platform/process-identity';
import { challengeTree } from './control.js';
import { type openDevInstance, reapProcesses, reportErrors, waitForDevStop } from './dev-instance.js';
import { readOriginalAdmission, type OpenRound, type HostPeer, type Host, type hostSessions } from './host-session.js';
import type { hostTrees } from './host-trees.js';
import { recordedIdentity } from './inventory.js';
import { reconnectInventory, registerTreeController } from './reconnect.js';
import type { WriterCall } from './runtime/engine-control.js';

export async function attachDriver(local: InstanceAddress, host: Host) {
  const { challenge, writer } = host.handoff!;
  const registration = { ...local, engineLaunchId: writer.engineLaunchId };
  const reply = Promise.withResolvers<void>();
  const received = (message: { method?: string; id?: string; error?: string }) => {
    if (message.method === 'attached' && message.id === challenge.challenge) {
      if (message.error) reply.reject(new Error(message.error));
      else reply.resolve();
    }
  };
  const closed = () => host.handoff?.identity ? reply.reject(localFailure('HOST_OFFLINE')) : reply.resolve();
  const moved = () => reply.reject(localFailure('HOST_OFFLINE'));
  host.child.on('message', received);
  host.child.once('exit', closed).once('carrierChanged', moved).once('disconnect', closed);
  try {
    if (!host.child.connected) { closed(); return await reply.promise; }
    host.child.send({ method: 'reattach', registration, challenge }, error => {
      if (error && host.child.connected) reply.reject(error);
      else if (error) closed();
    });
    await reply.promise;
    host.registration = registration;
  } finally { host.child.off('message', received); host.child.off('exit', closed).off('carrierChanged', moved).off('disconnect', closed); }
}

export class RetainedHost extends EventEmitter implements HostPeer {
  constructor(readonly identity: ProcessIdentity, private readonly peer: Socket, private readonly shared = false) {
    super();
    peer.once('close', () => { this.emit('disconnect'); this.emit('exit'); });
  }
  get pid() { return this.identity.pid; }
  get connected() { return !this.peer.destroyed; }
  send(message: object, done?: (error: Error | null) => void) {
    this.peer.write(JSON.stringify(message) + '\n', error => done?.(error ?? null));
  }
  disconnect() { this.peer.destroy(); }
  async terminate(versionRoot: string) {
    if (this.shared) {
      if (!this.connected) return;
      const closed = once(this, 'exit');
      this.send({ method: 'releaseSession' });
      await closed;
      return;
    }
    const alive = async () => {
      const current = (await readProcessSnapshot(versionRoot)).get(this.pid);
      return current && sameProcess(current, this.identity);
    };
    if (!await alive()) return;
    try { process.kill(this.pid, 'SIGTERM'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    while (await alive()) await delay(10);
  }
}

export function hostReconnect(deps: {
  instanceRoot: string; versionRoot: string; local: InstanceAddress; sockets: string; writers: Map<string, WriterIdentity>;
  hosts: Map<string, Host>; writerCall: WriterCall; treePositions: ReturnType<typeof hostTrees>['treePositions'];
  stopping(): boolean; serveHost: ReturnType<typeof hostSessions>;
}) {
  const { instanceRoot, versionRoot, local, sockets, writers, hosts, writerCall, treePositions, stopping, serveHost } = deps;
  async function reattach(writer: WriterIdentity) {
    const positions = await treePositions(writer.world);
    await Promise.all(positions.map(async proxy => {
      const host = hosts.get(proxy.tree.launchId);
      if (!host || host.registration.engineLaunchId === writer.engineLaunchId) return;
      const priorGeneration = host.generation;
      const observation = await writerCall(writer, 'registerHostObservation', { round: host.open.permit.binding.round, tree: host.tree,
        connectionGeneration: priorGeneration, engineLaunchId: host.registration.engineLaunchId });
      if (hosts.get(proxy.tree.launchId) !== host || host.generation !== priorGeneration) return;
      host.observation = observation;
      const challenge = { kind: 'driver.handshake' as const, tree: proxy.tree, challenge: randomUUID(),
        header: { ...host.header, requestId: randomUUID(), engineLaunchId: writer.engineLaunchId,
          connectionGeneration: host.generation + 1 } };
      const link = { local, peer: local, engineLaunchId: writer.engineLaunchId, connectionGeneration: challenge.header.connectionGeneration };
      host.generation = link.connectionGeneration;
      host.handoff = { writer, challenge, proxy, link };
      await attachDriver(local, host);
    }));
  }

  async function reconnectHosts() {
    type Observation = { generation: number; identity: { engineLaunchId: string;
      open: Parameters<typeof readOriginalAdmission>[1] & { driverLaunchId?: string } } };
    type Candidate = { id: string; tree: TreeRef; observation: Observation };
    const rounds = new Map<string, Candidate & { writer: WriterIdentity }>();
    for (const writer of writers.values()) {
      const result = await writerCall(writer, 'reconnectRounds') as { rounds: Candidate[] };
      for (const round of result.rounds) if (!hosts.has(round.tree.launchId)) rounds.set(round.tree.launchId, { ...round, writer });
    }
    if (!rounds.size) return;
    const bindings = new Map<string, { request: TreeChallenge; permit: OpenRound['permit']; observation: Observation }>();
    const drivers = new Map<string, number>();
    const results = await reconnectInventory(instanceRoot, versionRoot, local, {
      async binding(controller, tree) {
        const round = rounds.get(tree.launchId);
        if (!round || !isDeepStrictEqual(controller, local) || !isDeepStrictEqual(round.tree, tree))
          throw new Error('No matching world send');
        const binding = await writerCall(round.writer, 'beginReconnect', { attemptId: round.id, observation: round.observation }) as {
          request: TreeChallenge; permit: OpenRound['permit']; observation: Observation };
        bindings.set(tree.launchId, binding);
        return { ...binding, proxyHeader: binding.request.header };
      },
      async register(entry, header) {
        drivers.set(entry.tree.launchId, await registerTreeController(versionRoot, entry, header));
      },
      async report(identity) {
        const { tree } = identity;
        const { writer } = rounds.get(tree.launchId)!;
        const { request, permit } = bindings.get(tree.launchId)!;
        const { role, occupancyGeneration } = permit.binding.round;
        const peer = createConnection(localIpcPath(join(sockets, tree.launchId), 'sdk.sock'));
        peer.on('error', () => peer.destroy());
        const lines = createInterface({ input: peer });
        const messages = lines[Symbol.asyncIterator]();
        try {
          await once(peer, 'connect');
          const pid = await socketPeerPid(versionRoot, peer);
          if (peer.destroyed) throw localFailure('HOST_OFFLINE');
          if (pid !== drivers.get(tree.launchId)) throw localFailure('ACCESS_DENIED');
          const first = await messages.next();
          if (first.done) throw localFailure('HOST_OFFLINE');
          const hello = JSON.parse(first.value);
          if (hello.method !== 'retained' || !isDeepStrictEqual(hello.params.tree, tree) ||
              !isDeepStrictEqual(hello.params.round, permit.binding.round)) throw localFailure('INSTANCE_MISMATCH');
          const driver = (await readProcessSnapshot(versionRoot)).get(pid);
          if (!driver || peer.destroyed || stopping()) throw localFailure('HOST_OFFLINE');
          const child = new RetainedHost(driver, peer, hello.params.sharedHost === true);
          const { header } = request;
          const challenge: DriverHandshake = { ...request, kind: 'driver.handshake' };
          const link = { local, peer: header.receiver, engineLaunchId: writer.engineLaunchId,
            connectionGeneration: header.connectionGeneration };
          const host: Host = { child, header, observation: bindings.get(tree.launchId)!.observation, open: { permit, tree, header }, tree, seat: { role, occupancyGeneration },
            registration: { ...local, engineLaunchId: writer.engineLaunchId }, generation: link.connectionGeneration,
            verified: true, environment: hello.params.environment, credentialNames: hello.params.credentialNames,
            handoff: { identity, writer, link, challenge, proxy: { tree, positions: identity.positions } } };
          void (async () => {
            for await (const line of messages) child.emit('message', JSON.parse(line));
          })().catch(() => peer.destroy());
          await serveHost(host, undefined, versionRoot);
        } catch (error) { peer.destroy(); throw error; }
      },
    }).catch(error => [...rounds.values()].map(({ tree }) => ({ tree, status: 'unconfirmed' as const, reason: String(error) })));
    const byLaunch = new Map(results.map(entry => [entry.tree.launchId, entry]));
    await Promise.all([...rounds.values()].map(async ({ id, tree, writer, observation }) => {
      const result = byLaunch.get(tree.launchId);
      if (result?.status === 'reported') return;
      try {
        const registered = bindings.get(tree.launchId)?.observation ?? observation;
        const { open, engineLaunchId } = registered.identity;
        if (open.driverLaunchId) {
          const saved = await readOriginalAdmission(instanceRoot, open).catch(() => undefined);
          if (saved?.receipt.state === 'notSent' && saved.driverLaunchId === open.driverLaunchId) {
            const link = { local, peer: local, engineLaunchId, connectionGeneration: registered.generation };
            await writerCall(writer, 'report', { observation: registered, tree, attemptId: id, link,
              report: { kind: 'driver.openRejected', attemptId: id, permitId: open.permit.permitId, dispatch: 'notSent',
                header: { protocolMajor: 1, sender: local, receiver: local, engineLaunchId, connectionGeneration: registered.generation,
                  requestId: open.requestId }, error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: open.requestId } } });
            return;
          }
        }
        await writerCall(writer, 'markUnconfirmed', { observation: registered,
          reason: result?.reason ?? 'Original tree missing from inventory' });
      } catch (error) {
        console.error('Could not mark original round unconfirmed', id, error);
      }
    }));
  }
  return { reattach, reconnectHosts };
}

export async function stopDevelopmentHosts(deps: {
  development: ReturnType<typeof openDevInstance>; hosts: Map<string, Host>; local: InstanceAddress; sockets: string; versionRoot: string;
}) {
  const { development, hosts, local, sockets, versionRoot } = deps;
  const owned = [...hosts.values()];
  for (const host of owned) host.closing = true;
  const errors: unknown[] = [];
  // Registration and tree startup publish the identities needed to reap detached children.
  try { await waitForDevStop(Promise.allSettled(owned.map(host => host.start)), 4000); }
  catch (error) { errors.push(error); }
  try {
    await development.stopTrees(async entry => {
      const host = hosts.get(entry.tree.launchId);
      return { execution: local, tree: host?.tree ?? entry.tree, async stopAndWait() {
        // Old, disconnected and incomplete launches are reconciled from the inventory after bootout.
        if (!host?.verified || !host.finish || !entry.proxy) return;
        if (entry.controlSocket !== localIpcPath(join(sockets, entry.tree.launchId), 'control.sock')) throw new Error('INSTANCE_MISMATCH: control socket for ' + entry.tree.launchId);
        const snapshot = await readProcessSnapshot(versionRoot);
        const running = (original: ProcessIdentity) => {
          const live = snapshot.get(original.pid);
          return live && sameProcess(original, live);
        };
        if (!running(entry.proxy) || (entry.agent && !running(entry.agent))) return;
        const challenge: TreeChallenge = { kind: 'tree.challenge', tree: entry.tree, challenge: randomUUID(),
          header: { ...host.header, requestId: randomUUID() } };
        const reply = await waitForDevStop(challengeTree(entry.controlSocket, challenge), 4000);
        if (!verifyTreeIdentity(snapshot, recordedIdentity(entry), challenge, reply)) throw new Error('INSTANCE_MISMATCH: original tree ' + entry.tree.launchId);
        await waitForDevStop(host.finish(), 4000);
        await development.reapTree(entry, versionRoot);
      } };
    });
  } catch (error) { errors.push(error); }
  const retained: { process: ProcessIdentity }[] = [];
  for (const host of owned) {
    if (host.child instanceof RetainedHost) retained.push({ process: host.child.identity });
    else {
      try { host.child.kill?.('SIGKILL'); } catch (error) { errors.push(error); }
    }
  }
  try { await reapProcesses(versionRoot, retained); } catch (error) { errors.push(error); }
  reportErrors(errors);
}
