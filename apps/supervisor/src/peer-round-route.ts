import { executorSessionRpc } from './peer-rpc.js';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { CompanyAddress, InstanceAddress, InstanceConfiguration } from '@rawdesk/contracts/base';
import { sameCompany, sameInstance } from '@rawdesk/contracts/devices';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import type { AuthenticatedExecutionLink } from '@rawdesk/contracts/devices/execution';
import type { LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { peerExecutor, type PeerLaunch } from './peer-executor.js';
import { officialPeerHost } from './peer-host.js';
import type { startPairing, PairOptions } from './pairing.js';
import type { DispatchHandler } from './host-dispatch.js';

type Pairing = Awaited<ReturnType<typeof startPairing>>;
type Writer = (company: CompanyAddress, engineLaunchId: string, value: object) => Promise<unknown>;
const validLaunch = roundValidator('#/definitions/RemoteLaunchPermit') as (value: unknown) => value is PeerLaunch;
const validTree = roundValidator('#/definitions/TreeRef');
const validRole = baseValidator('#/definitions/RoleAddress');
const validAccount = harnessValidator('#/definitions/RegisteredAccount');
const validSession = driverValidator('#/definitions/VendorRoundRef');

const executorOps: LanPorts['operations'] = {
  'execution.describe': { kind: 'query', version: 1 }, 'execution.openRound': { kind: 'command', version: 1 },
  'execution.lookup': { kind: 'query', version: 1 }, 'execution.release': { kind: 'command', version: 1 },
  'execution.accountProbe': { kind: 'query', version: 1 }
};
const peerRpcOperations = {
  'execution.rpc': { kind: 'command', version: 1 },
  'execution.rpcLookup': { kind: 'query', version: 1 },
  'execution.rpcLink': { kind: 'query', version: 1 },
} satisfies LanPorts['operations'];
const companyOps: LanPorts['operations'] = { 'execution.roundCallback': { kind: 'command', version: 1 }, ...peerRpcOperations };
type RpcWriter = {
  current(company: CompanyAddress): string | undefined;
  call(company: CompanyAddress, engineLaunchId: string, action: PeerRpcAction, value?: object): Promise<unknown>;
};
export function peerRoundRoute(endpoint: LocalEndpoint, versionRoot: string, pairing: () => Pick<Pairing, 'live' | 'request'> & Partial<Pick<Pairing, 'onLink'>>) {
  let writer: Writer | undefined;
  let rpcWriter: RpcWriter | undefined;
  let rpc: ReturnType<typeof executorSessionRpc> | undefined;
  let runtime: ReturnType<typeof officialPeerHost> | undefined;
  function options(config: InstanceConfiguration): PairOptions {
    const { address: local, mode } = config;
    if (mode === 'executor') rpc = executorSessionRpc(endpoint.instanceRoot, local, versionRoot, () => {
      const route = pairing();
      return { ...route, onLink: route.onLink ?? (() => () => {}) };
    });
    const host = mode === 'executor' ? officialPeerHost(endpoint.instanceRoot, local, versionRoot, socketDirectory(endpoint), rpc) : undefined;
    runtime = host;
    const executor = host && peerExecutor(endpoint.instanceRoot, local, host.run, host);
    const operations = host ? executorOps : companyOps;
    return { ...(host && executor && { async metrics(company?: CompanyAddress) {
      const sample = await host.metrics(company);
      return { ...sample, queuedLaunchIds: [...new Set([...sample.queuedLaunchIds, ...executor.pending()])] };
    } }), ...(rpc && { sessionRpc: rpc.local }), remote: { operations, async *deliver(_kind, wire, hello, signal) {
      const route = pairing();
      const live = route.live(hello.source.address);
      if (!live || !equal(live.peer, hello.source) || live.connectionGeneration !== hello.connectionGeneration) throw localFailure('HOST_OFFLINE');
      const p = wire.params as Record<string, any>;
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw localFailure('INVALID_ARGUMENT');
      if (!host || !executor) {
        if (Object.hasOwn(peerRpcOperations, wire.method)) {
          const company = wire.target as CompanyAddress;
          if (!rpcWriter || !company.companyId || !sameInstance(company, local) || live.peer.mode !== 'executor' ||
              !live.peer.allowedCompanies?.some(allowed => sameCompany(allowed, company)))
            throw localFailure('ACCESS_DENIED', wire.commandId);
          const engineLaunchId = rpcWriter.current(company);
          if (!engineLaunchId) throw localFailure('HOST_OFFLINE', wire.commandId);
          if (wire.method === 'execution.rpcLink') {
            try { await rpcWriter.call(company, engineLaunchId, 'peerRpcLink'); }
            catch (reason) {
              if ((reason as { error?: { code?: string } })?.error?.code === 'INVALID_ARGUMENT')
                throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId);
              throw reason;
            }
            yield { engineLaunchId };
            return;
          }
          const link = { company, execution: live.peer.address, engineLaunchId, trustVersion: live.trustVersion,
            subject: { peer: live.peer, connectionGeneration: live.connectionGeneration }, connectionGeneration: live.connectionGeneration,
            commandVersions: Object.fromEntries(Object.entries(peerRpcOperations).map(([key, op]) => [key, op.version])) };
          if (p.frame?.originalRequestId !== wire.commandId) throw localFailure('INVALID_ARGUMENT', wire.commandId);
          yield await rpcWriter.call(company, engineLaunchId, wire.method === 'execution.rpc' ? 'peerRpc' : 'peerRpcLookup', { frame: p.frame, link });
          return;
        }
        const { launch, method, params } = p;
        if (wire.method !== 'execution.roundCallback' || !writer || live.peer.mode !== 'executor') throw localFailure('ACCESS_DENIED');
        const company = wire.target as CompanyAddress;
        if (!validLaunch(launch) || typeof method !== 'string' || !params || typeof params !== 'object' ||
            (method === 'failed' && typeof params.uncertain !== 'boolean')) throw localFailure('INVALID_ARGUMENT');
        if (!sameCompany(launch.permit.binding.round.role, company) || !sameInstance(company, local) ||
            !sameInstance(launch.permit.binding.execution, live.peer.address)) throw localFailure('ACCESS_DENIED');
        const peer = { company, execution: live.peer.address, subject: { peer: live.peer, connectionGeneration: live.connectionGeneration },
          trustVersion: live.trustVersion, connectionGeneration: live.connectionGeneration, engineLaunchId: launch.header.engineLaunchId };
        yield await writer(company, launch.header.engineLaunchId, { launch, peer, method, params });
        return;
      }
      if (hello.source.mode !== 'company' || !hello.source.companyId) throw localFailure('ACCESS_DENIED');
      const company = { ...hello.source.address, companyId: hello.source.companyId };
      if (typeof p.engineLaunchId !== 'string' || !p.engineLaunchId) throw localFailure('INVALID_ARGUMENT');
      const link: AuthenticatedExecutionLink = { company, execution: local, engineLaunchId: p.engineLaunchId,
        connectionGeneration: live.connectionGeneration, commandVersions: Object.fromEntries(Object.entries(operations).map(([key, op]) => [key, op.version])) };
      switch (wire.method) {
        case 'execution.describe': yield await host.describe(p.account, p.model); return;
        case 'execution.lookup':
          if (!validLaunch(p.original)) throw localFailure('INVALID_ARGUMENT');
          yield await executor.lookup(link, p.original); return;
        case 'execution.release':
          if (!validRole(p.seat?.role) || !Number.isSafeInteger(p.seat.occupancyGeneration) ||
              !Array.isArray(p.seat.trees) || !p.seat.trees.every((tree: unknown) => validTree(tree))) throw localFailure('INVALID_ARGUMENT');
          yield await executor.release(link, p.seat, host.retire); return;
        case 'execution.accountProbe':
          if (!validTree(p.probe?.tree) || !validSession(p.probe.session) || !validAccount(p.probe.account))
            throw localFailure('INVALID_ARGUMENT');
          if (!await executor.ownsProbe(company, p.probe.tree, p.probe.session.round, p.probe.account)) throw localFailure('ACCESS_DENIED');
          yield await host.probe(p.probe, company, signal); return;
        case 'execution.openRound': {
          yield await executor.open(link, p.frame, p.context, live.signal, (method, params) =>
            route.request(live.peer, live.connectionGeneration, 'command', { protocolMajor: 1, commandId: randomUUID(),
              method: 'execution.roundCallback', target: company, params: { launch: p.frame.launch, method, params } }, live.signal));
          return;
        }
        default: throw localFailure('PROTOCOL_UNSUPPORTED');
      }
    } } };
  }
  function companyDispatch(bind: Writer, local: InstanceAddress, endpointFor: (id: string) => { engineLaunchId: string } | undefined): DispatchHandler {
    writer = bind;
    return async (p, socket, engineLaunchId) => {
      const stop = new AbortController();
      socket.once('close', () => stop.abort());
      try {
        const company = p.link?.company ?? p.company;
        const execution = p.link?.execution ?? p.execution;
        if (!company || !execution || !sameInstance(company, local) || endpointFor(company.companyId)?.engineLaunchId !== engineLaunchId)
          throw localFailure('ACCESS_DENIED');
        const route = pairing(), live = route.live(execution);
        if (!live || live.peer.mode !== 'executor' || (p.link && (p.link.connectionGeneration !== live.connectionGeneration ||
            p.link.trustVersion !== live.trustVersion || p.link.engineLaunchId !== engineLaunchId))) throw localFailure('HOST_OFFLINE');
        const methods = { connect: 'execution.describe', open: 'execution.openRound', lookup: 'execution.lookup',
          release: 'execution.release', accountProbe: 'execution.accountProbe' };
        if (!Object.hasOwn(methods, p.method)) throw localFailure('PROTOCOL_UNSUPPORTED');
        const method = methods[p.method as keyof typeof methods];
        const args = p.method === 'connect' ? { account: p.account, model: p.model } : p.method === 'open' ? { frame: p.frame, context: p.context } :
          p.method === 'lookup' ? { original: p.original } : p.method === 'release' ? { seat: p.seat } : { probe: p.probe };
        const result = p.method === 'connect' && (!p.account || !live.commandVersions['execution.describe']) ? {} : await route.request(live.peer, live.connectionGeneration,
          executorOps[method]!.kind === 'query' ? 'query' : 'command', { protocolMajor: 1, commandId: randomUUID(), target: execution, method,
            params: { ...args, engineLaunchId } }, stop.signal);
        const value = p.method === 'connect' ? { ...(result as object), accountRef: p.accountRef, company, execution, engineLaunchId,
          connectionGeneration: live.connectionGeneration, trustVersion: live.trustVersion, commandVersions: live.commandVersions,
          subject: { peer: live.peer, connectionGeneration: live.connectionGeneration } } : result;
        socket.end(JSON.stringify({ value }) + '\n');
      } catch (error) { if (!socket.destroyed) socket.end(JSON.stringify({ error: (error as any)?.error ?? localFailure('EFFECT_UNKNOWN').error }) + '\n'); }
    };
  }
  return { options, companyDispatch, rpcWriter(bind: RpcWriter) { rpcWriter = bind; },
    start() { if (rpc && pairing().onLink) rpc.start(); },
    close() { rpc?.close(); runtime?.detach(); } };
}

export type PeerRpcAction = 'peerRpc' | 'peerRpcLookup' | 'peerRpcLink';

export function activePeerRpcWriter(writers: ReadonlyMap<string, WriterIdentity>, transfers: ReadonlyMap<string, unknown>,
  endpointFor: (companyId: string) => { engineLaunchId: string } | undefined,
  writerCall: (writer: WriterIdentity, action: PeerRpcAction, value?: unknown) => Promise<unknown>) {
  function active({ companyId }: CompanyAddress) {
    if (transfers.has(companyId)) return;
    const writer = writers.get(companyId);
    if (writer && endpointFor(companyId)?.engineLaunchId === writer.engineLaunchId) return writer;
  }
  return {
    current(company: CompanyAddress) { return active(company)?.engineLaunchId; },
    call(company: CompanyAddress, launch: string, action: PeerRpcAction, value?: object) {
      const writer = active(company);
      if (!writer || writer.engineLaunchId !== launch) throw localFailure('HOST_OFFLINE');
      return writerCall(writer, action, value);
    },
  };
}
