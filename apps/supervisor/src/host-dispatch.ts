import { probeHostAccount } from './account-probe.js';
import { versionHost } from './version-host.js';
import { wakeHost } from './wake-host.js';
import { vendorHosts, type VendorAllocation, type VendorConfig } from './vendor-hosts.js';
import { sampleActiveTrees } from './host-capacity.js';
import { fork } from 'node:child_process';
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
import type { OpenRound, WorkerSeat, Host, hostSessions } from './host-session.js';
import type { hostTrees } from './host-trees.js';
import type { WriterCall } from './runtime/engine-control.js';
import { resolveWorkspace } from './start-tree.js';
import type { startSupervisor } from './start.js';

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
        const companyId = host.seat.role.companyId;
        const writer = await (transfers.get(companyId)?.promise ?? writers.get(companyId));
        if (!writer) throw localFailure('HOST_OFFLINE');
        socket.end(JSON.stringify({ value: await writerCall(writer, action, value) }) + '\n');
      } catch (reason) {
        socket.end(JSON.stringify({ error: (reason as { error?: unknown })?.error ?? localFailure('EFFECT_UNKNOWN').error }) + '\n');
      }
    },
    control(request, socket) {
      const { launchId, message } = request;
      const host = hosts.get(launchId)?.child;
      if (!host?.connected && (message.method === 'mail' || message.method === 'execute')) {
        socket.end(JSON.stringify({ value: message.method === 'mail' ? { notSent: true } :
          { state: 'notSent', sourceRef: message.frame.header.requestId } }) + '\n');
        return;
      }
      if (!host?.connected || !['mail', 'execute'].includes(message.method)) throw localFailure('EFFECT_UNKNOWN');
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

export function hostDispatch(deps: {
  key: string; local: InstanceAddress; supervisor: Awaited<ReturnType<typeof startSupervisor>>; instanceRoot: string;
  sockets: string; hosts: Map<string, Host>; resolvingSeats: Set<WorkerSeat>; stopping(): boolean;
  releaseSeatTree: ReturnType<typeof hostTrees>['releaseSeatTree']; serveHost: ReturnType<typeof hostSessions>;
  verifyBuild?: Parameters<typeof versionHost>[5];
  recordHost?: Parameters<typeof vendorHosts>[2];
  handlers: ReadonlyMap<string, DispatchHandler>;
}) {
  const { key, local, supervisor, instanceRoot, sockets, hosts, resolvingSeats, stopping, releaseSeatTree, serveHost, handlers } = deps;
  const triggers = wakeHost(instanceRoot, local, sockets, hosts, releaseSeatTree);
  const allocate = vendorHosts(instanceRoot, local, deps.recordHost);
  const versions = deps.verifyBuild && versionHost(instanceRoot, local, sockets, hosts, allocate, deps.verifyBuild, triggers.register);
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
      const { company, source, cursor, cwd, env, resolve } = initial.wakeHost;
      if (company.deviceId !== local.deviceId || company.instanceId !== local.instanceId ||
          supervisor.endpointFor(company.companyId)?.engineLaunchId !== engineLaunchId) throw localFailure('ACCESS_DENIED');
      const abort = new AbortController();
      socket.once('close', () => abort.abort());
      try {
        if (initial.wakeHost.childStopMeasurement) {
          const { session, runtime } = initial.wakeHost.childStopMeasurement;
          const value = await versions?.childStopMeasurement(versionRoot, company, session, runtime);
          socket.end(JSON.stringify({ value }) + '\n');
          return;
        }
        if (initial.wakeHost.boundary) {
          if (!versions) throw localFailure('PROTOCOL_UNSUPPORTED');
          const value = await versions.control(versionRoot, company, initial.wakeHost.enginePid,
            supervisor.endpointFor(company.companyId)!, initial.wakeHost.boundary);
          socket.end(JSON.stringify({ value }) + '\n');
          return;
        }
        const wait = initial.wakeHost.wait;
        if (wait && wait.target.round.role.companyId !== company.companyId) throw localFailure('INSTANCE_MISMATCH');
        const probe = initial.wakeHost.accountProbe;
        if (probe && probe.session.round.role.companyId !== company.companyId) throw localFailure('INSTANCE_MISMATCH');
        const value = probe ? await probeHostAccount(instanceRoot, versionRoot, hosts, probe, abort.signal) : wait ? await triggers.releaseWait(wait.target, wait.session, versionRoot) : source ? await triggers.page(source, cursor, cwd, env, abort.signal)
          : resolve ? await resolveWorkspace(instanceRoot, local, resolve) : { ...await triggers.observe(company, versionRoot),
            ...(versions && { boundaries: await versions.offers(company, versionRoot, initial.wakeHost.boundaryRoles ?? []) }) };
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
    const registration = supervisor.endpointFor(open.permit.binding.round.role.companyId);
    if (registration?.engineLaunchId !== engineLaunchId || open.header.engineLaunchId !== engineLaunchId ||
      !isDeepStrictEqual(open.header.sender, local) || !isDeepStrictEqual(open.header.receiver, local) ||
      !isDeepStrictEqual(open.tree, challenge.tree) || !isDeepStrictEqual(open.permit.binding.execution, local))
      throw localFailure('ACCESS_DENIED');
    const source = initial.replacesPrepared ?? initial.resume?.sourceTree;
    if (source && !/^[0-9a-f-]{36}$/.test(source.launchId)) throw localFailure('INVALID_ARGUMENT');
    const meterSource = initial.resume && source && { tree: source, checkpoint: join(instanceRoot, 'trees', source.launchId, 'driver.json') };
    let legacySettings: { settingsVersion: string; systemPrompt: string } | undefined;
    let replacementProgram: string | undefined;
    if (initial.replacesPrepared) {
      if (!versions) throw localFailure('PROTOCOL_UNSUPPORTED');
      const selected = await versions.replacement(initial.replacesPrepared, open);
      versionRoot = selected.directory;
      replacementProgram = selected.executable;
      legacySettings = selected.legacySettings;
    }
    const { launchId } = open.tree;
    if (!/^[0-9a-f-]{36}$/.test(launchId)) throw localFailure('INVALID_ARGUMENT');
    const send = (message: object) => socket.write(JSON.stringify(message) + '\n');
    const { role, occupancyGeneration } = open.permit.binding.round;
    if (initial.wakeGeneration) {
      const { deviceId, instanceId, companyId } = role;
      const observed = await triggers.observe({ deviceId, instanceId, companyId }, versionRoot);
      if (!observed.ready || observed.generation !== initial.wakeGeneration) {
        socket.end(JSON.stringify({ method: 'unconfirmed', params: { wakeDeferred: true, reason: 'Wake host observation changed before send' } }) + '\n');
        return;
      }
    }
    const seat = { role, occupancyGeneration };
    const dir = join(sockets, launchId);
    const previous = hosts.get(launchId);
    resolvingSeats.add(seat);
    let workspace: Awaited<ReturnType<typeof resolveWorkspace>>;
    let wrapperPath: string;
    let vendor: VendorAllocation | undefined;
    let reserving = true;
    const cancelled = () => stopping() || socket.destroyed || hosts.get(launchId)?.closing === true;
    try {
      await previous?.vendor?.beforeOpen();
      workspace = await resolveWorkspace(instanceRoot, local, open.workspace);
      if (!previous) mkdirSync(dir, { mode: 0o700 });
      wrapperPath = previous?.environment.PATH ?? await installManagedTools(join(instanceRoot, 'trees', launchId, 'bin'),
        [process.execPath, join(versionRoot, 'bin/cli.js'), '--managed-tool', localIpcPath(dir, 'git.sock')], process.env.PATH);
      if (cancelled()) throw localFailure('HOST_OFFLINE');
      vendor = previous?.vendor ?? await allocate(config as VendorConfig, versionRoot, open, challenge,
        () => (reserving && !resolvingSeats.has(seat)) || cancelled());
      if (!resolvingSeats.has(seat) || cancelled()) throw new Error('Worker closed before host launch');
    } catch (error) {
      if (!previous && vendor) {
        try { await vendor.release(); } catch (reason) { console.error('Vendor allocation release', launchId, reason); }
        finally { vendor.peer.kill(); }
      }
      if (previous && isDeepStrictEqual(previous.seat, seat) && isDeepStrictEqual(previous.tree, open.tree))
        await releaseSeatTree({ ...seat, tree: open.tree });
      send({ method: 'unconfirmed', params: { reason: error instanceof Error ? error.message : String(error) } });
      socket.end();
      return;
    } finally { reserving = false; resolvingSeats.delete(seat); }
    const host = previous?.child ?? vendor?.peer ?? fork(join(versionRoot, 'bin/driver-host.js'), [], {
      detached: true, execArgv: [],
      env: { PATH: process.env.PATH, RAWDESK_INSTANCE_ID: local.instanceId }, stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    });
    previous?.socket?.end();
    const current: Host = { versionRoot: previous?.versionRoot ?? versionRoot, child: host, ...(vendor && { vendor }), socket, header: previous?.header ?? challenge.header, seat,
      open, credentialNames: initial.credentialNames ?? {}, environment: previous?.environment ?? {},
      tree: open.tree, registration, generation: open.header.connectionGeneration, verified: previous?.verified ?? false };
    if (versions && !previous) {
      const requested = (config as VendorConfig).executable;
      const path = await versions.register(versionRoot, open, config as VendorConfig, current.credentialNames, replacementProgram, legacySettings)
        .catch(error => { console.error('Session version evidence', launchId, String(error)); });
      if (replacementProgram || path) current.pinnedProgram = { requested, path: replacementProgram ?? path! };
    }
    triggers.register(current, previous);
    return serveHost(current, previous, current.versionRoot ?? versionRoot, { lines, workspace, config, enginePid, challenge, wrapperPath, ...(meterSource && { meterSource }), ...(legacySettings && { legacySettings }), ...(initial.resume && { resume: initial.resume }) });
  }
  return Object.assign(serve, { detachShared: allocate.detach });
}
