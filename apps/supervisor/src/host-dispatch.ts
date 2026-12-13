import * as hostPlatform from './host-platform.js';
import { probeHostAccount } from './account-probe.js';
import { wakeHost } from './wake-host.js';
import { vendorHosts, type VendorAllocation, type VendorConfig } from './vendor-hosts.js';
import { sampleActiveTrees } from './host-capacity.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { localIpcPath, localFailure } from '@rawdesk/device-transport/local';
import { installManagedTools } from '@rawdesk/system-integrations/git/managed-tools';
import { readChildStopMeasurement, type OpenRound, type WorkerSeat, type Host, type hostSessions } from './host-session.js';
import type { hostTrees } from './host-trees.js';
import type { WriterCall } from './runtime/engine-control.js';
import * as startTreeMod from './start-tree.js';
import type { startSupervisor } from './start.js';
import { fault } from '@rawdesk/diagnostics/log';

export type DispatchHandler = (request: any, socket: Socket, engineLaunchId: string) => void | Promise<void>;

export function dispatchControls(deps: {
  hosts: Map<string, Host>; writers: Map<string, WriterIdentity>;
  transfers: Map<string, PromiseWithResolvers<WriterIdentity>>; writerCall: WriterCall;
}) {
  const { hosts, writers, transfers, writerCall } = deps;
  return {
    async original(request, socket, engineLaunchId) {
      const { tree, action, value } = request;
      const host = hosts.get(tree.launchId);
      try {
        if (!host || !isDeepStrictEqual(host.tree, tree) || host.header.engineLaunchId !== engineLaunchId ||
            !['archive', 'mcp'].includes(action)) throw localFailure('ACCESS_DENIED');
        if (!isDeepStrictEqual(tree, action === 'archive' ? value.tree : value.request.tree)) throw localFailure('INVALID_ARGUMENT');
        const worldId = host.seat.role.worldId;
        const writer = await (transfers.get(worldId)?.promise ?? writers.get(worldId));
        if (!writer) throw localFailure('HOST_OFFLINE');
        socket.end(JSON.stringify({ value: await writerCall(writer, action, value) }) + '\n');
      } catch (reason) {
        socket.end(JSON.stringify({ error: (reason as { error?: unknown })?.error ?? localFailure('EFFECT_UNKNOWN').error }) + '\n');
      }
    },
    control(request, socket) {
      const { launchId, message } = request;
      const host = hosts.get(launchId)?.child;
      // Nothing reaches a host that is gone. A host that takes over announces its held turn again, and the engine resends the decline.
      if (!host?.connected && ['mail', 'execute', 'declineVendorTurn'].includes(message.method)) {
        socket.end(JSON.stringify({ value: message.method === 'execute' ? { state: 'notSent', sourceRef: message.frame.header.requestId } :
          { notSent: true } }) + '\n');
        return;
      }
      if (!host?.connected || !['mail', 'execute', 'declineVendorTurn'].includes(message.method)) throw localFailure('EFFECT_UNKNOWN');
      const id = randomUUID();
      const response = (reply: { id: string; method: string; error?: string; result?: unknown }) => {
        if (reply.method !== 'controlled' || reply.id !== id) return;
        clear();
        socket.end(JSON.stringify({ value: reply.result, error: reply.error }) + '\n');
      };
      const clear = () => {
        host.off('message', response).off('exit', closed).off('disconnect', closed).off('carrierChanged', closed);
        socket.off('close', clear);
      };
      const closed = () => { clear(); socket.destroy(); };
      host.on('message', response).once('exit', closed).once('disconnect', closed).once('carrierChanged', closed);
      socket.once('close', clear);
      host.send({ ...message, id }, error => { if (error) closed(); });
    },
  } satisfies Record<string, DispatchHandler>;
}

function unconfirmedReason(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'error' in error && error.error && typeof error.error === 'object') {
    const detail = error.error as { code?: unknown; location?: unknown; message?: unknown };
    if (typeof detail.message === 'string' && detail.message) return detail.message;
    const code = typeof detail.code === 'string' ? detail.code : undefined;
    const location = typeof detail.location === 'string' ? detail.location : undefined;
    if (code) return location ? `${code} (${location})` : code;
    return JSON.stringify(error.error);
  }
  return typeof error === 'string' ? error : String(error);
}

export function hostDispatch(deps: {
  key: string; local: InstanceAddress; supervisor: Awaited<ReturnType<typeof startSupervisor>>; instanceRoot: string;
  sockets: string; hosts: Map<string, Host>; resolvingSeats: Set<WorkerSeat>; stopping(): boolean;
  releaseSeatTree: ReturnType<typeof hostTrees>['releaseSeatTree']; serveHost: ReturnType<typeof hostSessions>;
  verifyBuild?: Parameters<typeof readChildStopMeasurement>[2];
  recordHost?: Parameters<typeof vendorHosts>[2];
  handlers: ReadonlyMap<string, DispatchHandler>;
}) {
  const { key, local, supervisor, instanceRoot, sockets, hosts, resolvingSeats, stopping, releaseSeatTree, serveHost, handlers } = deps;
  const triggers = wakeHost(instanceRoot, local, sockets, hosts, releaseSeatTree);
  const allocate = vendorHosts(instanceRoot, local, deps.recordHost);
  // Share only concurrent probes. A directory can be created, removed or
  // retargeted before launch, so the actual open must always resolve again.
  const checks = new Map<string, Promise<boolean>>();
  function checkWorkspace(workspace: Parameters<typeof startTreeMod.resolveWorkspace>[2]) {
    const key = JSON.stringify(workspace);
    let pending = checks.get(key);
    if (!pending) {
      pending = startTreeMod.resolveWorkspace(instanceRoot, local, workspace)
        .then(() => true, () => false).finally(() => checks.delete(key));
      checks.set(key, pending);
    }
    return pending;
  }
  async function serve(socket: Socket, versionRoot: string, engineLaunchId: string) {
    const input = createInterface({ input: socket });
    socket.once('close', () => input.close());
    const lines = input[Symbol.asyncIterator]();
    const first = await lines.next();
    if (first.done) return;
    const initial = JSON.parse(first.value);
    if (initial.token !== key) throw localFailure('ACCESS_DENIED');
    if (initial.occupancy) {
      try {
        const { method, target, params } = initial.occupancy;
        if (method !== 'occupancy.capacity') throw localFailure('PROTOCOL_UNSUPPORTED');
        if (!isDeepStrictEqual(target, local)) throw localFailure('INSTANCE_MISMATCH');
        if (!isDeepStrictEqual(params, {})) throw localFailure('INVALID_ARGUMENT');
        const capacity = await allocate.capacityStatus(versionRoot);
        const identities = await sampleActiveTrees(hosts, instanceRoot, versionRoot);
        socket.end(JSON.stringify({ value: { execution: local, activeTrees: identities, sampledAtMs: Date.now(), ...capacity } }) + '\n');
      } catch (reason) {
        socket.end(JSON.stringify({ error: (reason as { error?: unknown })?.error ?? localFailure('EFFECT_UNKNOWN').error }) + '\n');
      }
      return;
    }
    if (initial.wakeHost) {
      const { world, source, cursor, cwd, env, resolve } = initial.wakeHost;
      if (world.deviceId !== local.deviceId || world.instanceId !== local.instanceId ||
          supervisor.endpointFor(world.worldId)?.engineLaunchId !== engineLaunchId) throw localFailure('ACCESS_DENIED');
      const abort = new AbortController();
      socket.once('close', () => abort.abort());
      try {
        if ('checkWorkspace' in initial.wakeHost) {
          const ok = await checkWorkspace(initial.wakeHost.checkWorkspace);
          socket.end(JSON.stringify({ value: { ok } }) + '\n');
          return;
        }
        if (initial.wakeHost.childStopMeasurement) {
          const { session, runtime } = initial.wakeHost.childStopMeasurement;
          const value = deps.verifyBuild && await readChildStopMeasurement(instanceRoot, hosts, deps.verifyBuild,
            versionRoot, world, session, runtime).catch(() => undefined);
          socket.end(JSON.stringify({ value }) + '\n');
          return;
        }
        const wait = initial.wakeHost.wait;
        if (wait && wait.target.round.role.worldId !== world.worldId) throw localFailure('INSTANCE_MISMATCH');
        const probe = initial.wakeHost.accountProbe;
        if (probe && probe.session.round.role.worldId !== world.worldId) throw localFailure('INSTANCE_MISMATCH');
        const value = probe ? await probeHostAccount(instanceRoot, versionRoot, hosts, probe, abort.signal) : wait ? await triggers.releaseWait(wait.target, wait.session, versionRoot) : source ? await triggers.page(source, cursor, cwd, env, abort.signal)
          : resolve ? await startTreeMod.resolveWorkspace(instanceRoot, local, resolve) : await triggers.observe(world, versionRoot);
        socket.end(JSON.stringify({ value }) + '\n');
      } catch { socket.end(JSON.stringify(localFailure('EFFECT_UNKNOWN')) + '\n'); }
      return;
    }
    for (const [field, handle] of handlers) {
      if (initial[field]) return handle(initial[field], socket, engineLaunchId);
    }
    const { open, challenge, config, enginePid } = initial as {
      token: string; open: OpenRound; challenge: TreeChallenge; config: object; enginePid: number;
    };
    const registration = supervisor.endpointFor(open.permit.binding.round.role.worldId);
    if (registration?.engineLaunchId !== engineLaunchId || open.header.engineLaunchId !== engineLaunchId ||
      !isDeepStrictEqual(open.header.sender, local) || !isDeepStrictEqual(open.header.receiver, local) ||
      !isDeepStrictEqual(open.tree, challenge.tree) || !isDeepStrictEqual(open.permit.binding.execution, local))
      throw localFailure('ACCESS_DENIED');
    const source = initial.resume?.sourceTree;
    if (source && !/^[0-9a-f-]{36}$/.test(source.launchId)) throw localFailure('INVALID_ARGUMENT');
    const meterSource = initial.resume && source && { tree: source, checkpoint: join(instanceRoot, 'trees', source.launchId, 'driver.json') };
    const { launchId } = open.tree;
    if (!/^[0-9a-f-]{36}$/.test(launchId)) throw localFailure('INVALID_ARGUMENT');
    const send = (message: object) => socket.write(JSON.stringify(message) + '\n');
    const { role, occupancyGeneration } = open.permit.binding.round;
    if (initial.wakeGeneration) {
      const { deviceId, instanceId, worldId } = role;
      const observed = await triggers.observe({ deviceId, instanceId, worldId }, versionRoot);
      if (!observed.ready || observed.generation !== initial.wakeGeneration) {
        socket.end(JSON.stringify({ method: 'unconfirmed', params: { wakeDeferred: true, reason: 'Wake host observation changed before send' } }) + '\n');
        return;
      }
    }
    const seat = { role, occupancyGeneration };
    const dir = join(sockets, launchId);
    const previous = hosts.get(launchId);
    resolvingSeats.add(seat);
    let workspace: Awaited<ReturnType<typeof startTreeMod.resolveWorkspace>>;
    let wrapperPath: string;
    let vendor: VendorAllocation | undefined;
    let reserving = true;
    const cancelled = () => stopping() || socket.destroyed || hosts.get(launchId)?.closing === true;
    try {
      await previous?.vendor?.beforeOpen();
      workspace = await startTreeMod.resolveWorkspace(instanceRoot, local, open.workspace).catch((error: unknown) => {
        if (!(error instanceof Error)) throw error;
        // No local paths on the wire, and never classify a vendor ENOENT as a workspace error.
        throw new Error('WORKSPACE_UNAVAILABLE');
      });
      if (!previous) mkdirSync(dir, { mode: 0o700 });
      wrapperPath = previous?.environment.PATH ?? await installManagedTools(join(instanceRoot, 'trees', launchId, 'bin'),
        [process.execPath, join(versionRoot, 'bin/cli.js'), '--managed-tool', localIpcPath(dir, 'git.sock')],
        process.env.PATH, process.platform, [process.execPath, join(versionRoot, 'bin/cli.js')]);
      if (cancelled()) throw localFailure('HOST_OFFLINE');
      vendor = previous?.vendor ?? await allocate(config as VendorConfig, versionRoot, open, challenge,
        () => (reserving && !resolvingSeats.has(seat)) || cancelled());
      if (!resolvingSeats.has(seat) || cancelled()) throw new Error('Worker closed before host launch');
    } catch (error) {
      if (!previous && vendor) {
        try { await vendor.release(); } catch (reason) { fault(reason, { segment: 'vendor-allocation-release', callId: launchId, category: 'vendor' }); }
        finally { vendor.peer.kill(); }
      }
      if (previous && isDeepStrictEqual(previous.seat, seat) && isDeepStrictEqual(previous.tree, open.tree))
        await releaseSeatTree({ ...seat, tree: open.tree });
      if (!socket.destroyed) {
        send({ method: 'unconfirmed', params: { reason: unconfirmedReason(error) } });
        socket.end();
      }
      return;
    } finally { reserving = false; resolvingSeats.delete(seat); }
    const host = previous?.child ?? vendor?.peer ?? hostPlatform.forkDriverHost(join(versionRoot, 'bin/driver-host.js'), [],
      { PATH: process.env.PATH, RAWDESK_INSTANCE_ID: local.instanceId });
    previous?.socket?.end();
    const current: Host = { versionRoot: previous?.versionRoot ?? versionRoot, child: host, ...(vendor && { vendor }), socket, header: previous?.header ?? challenge.header, seat,
      open, credentialNames: initial.credentialNames ?? {}, environment: previous?.environment ?? {},
      tree: open.tree, registration, generation: open.header.connectionGeneration, verified: previous?.verified ?? false };
    triggers.register(current, previous);
    return serveHost(current, previous, current.versionRoot ?? versionRoot, { lines, workspace, config, enginePid, challenge, wrapperPath, ...(meterSource && { meterSource }), ...(initial.resume && { resume: initial.resume }) });
  }
  return Object.assign(serve, { detachShared: allocate.detach });
}
