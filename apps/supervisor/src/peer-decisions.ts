import { join } from 'node:path';
import { inventoryKey, publishRecord, readRecord } from './inventory.js';
import type { ActionResult, ApprovalCard } from '@rawdesk/contracts/approval';
import type { HostMessage } from './host-session.js';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { isDeepStrictEqual as equal } from 'node:util';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import { sameCompany } from '@rawdesk/contracts/devices';
import { localFailure, localIpcPath } from '@rawdesk/device-transport/local';
import { reconcileManagedMerge } from '@rawdesk/system-integrations/git/merge';
import { randomUUID } from 'node:crypto';
import { getValidator } from '@rawdesk/contracts/round/validate';
import { approvalCheckFailure, mergeReadEnvironment, type ManagedToolSource } from '@rawdesk/system-integrations/git/managed-tools';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { toolSessions } from './host-tools.js';
import type { Host } from './host-session.js';
import type { PeerLaunch, PeerReport } from './peer-executor.js';

const validLaunch = getValidator('#/definitions/RemoteLaunchPermit');
const nonempty = (value: unknown) => typeof value === 'string' && !!value.trim();
type ReceiptKey = { original: PeerLaunch; actionId: string; consumptionId: string };
type Decision = { check?: ReceiptKey; actionId?: string; changed?: boolean; pinBase?: boolean; cached?: boolean; preview?: boolean };
export function peerDecisions(root: string, sockets: string, hosts: Map<string, Host>) {
  const sites = new Map<Host, { launch: PeerLaunch; signal: AbortSignal; report: PeerReport; stop(): void;
    cwd: string; mergeReads: Map<string, ManagedToolSource>; children: Map<string, unknown>; native: Map<string, Record<string, any>> }>();
  // Only the qualified receipt is persisted. Tool arguments and process environments stay on the live tree.
  const origins = new WeakMap<Host, PeerLaunch>();
  const receiptFile = ({ original, actionId, consumptionId }: ReceiptKey) => join(root, 'peer-action-receipts',
    inventoryKey([original.tree.launchId, actionId, consumptionId]) + '.json');
  function site(host: Host) {
    const current = sites.get(host);
    if (!current || current.signal.aborted || host.closing || hosts.get(host.tree.launchId) !== host)
      throw localFailure('HOST_OFFLINE');
    return current;
  }
  let programs: ReturnType<typeof resolveGitTools> | undefined;
  const sessions = toolSessions({ sockets, hosts, gitTools: () => programs ??= resolveGitTools(), signalFor: host => site(host).signal,
      async ledger(host, method, source, data) {
        if (method === 'record' && 'result' in data) {
          const result = data.result as ActionResult;
          if (result.consumptionId && result.state !== 'unknown') {
            const key = { original: origins.get(host)!, actionId: source.binding.actionId, consumptionId: result.consumptionId };
            await publishRecord(receiptFile(key), { key, result }, true);
          }
        }
        const current = site(host);
        const response = await current.report('managedTool', { method, source, ...data });
        if (method === 'checkRelease' && !response.reason && source.observed.target.kind === 'pullRequestMerge')
          current.mergeReads.set(source.binding.actionId, source);
        return response;
      } });
  async function bind(host: Host, dir: string, cwd: string, launch: PeerLaunch, link: AbortSignal, report: PeerReport) {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, link]);
    const peers = new Set<Socket>();
    const server = createServer(socket => {
      peers.add(socket);
      socket.on('error', () => socket.destroy()).once('close', () => peers.delete(socket));
      void sessions.serveTool(socket, host).catch(() => socket.end(JSON.stringify({ exitCode: 1, reason: '原工具调用无法核实。' }) + '\n'));
    });
    const entry = { launch, signal, report, cwd, children: new Map<string, unknown>(), mergeReads: new Map<string, ManagedToolSource>(), native: new Map<string, Record<string, any>>(), stop() {
      if (sites.get(host) !== entry) return;
      signal.removeEventListener('abort', entry.stop);
      lifetime.abort();
      sites.delete(host);
      host.child.off('exit', entry.stop);
      host.environment = {};
      for (const socket of peers) socket.destroy();
      server.close();
      void sessions.forgetHost(host.child);
    } };
    origins.set(host, launch);
    sites.set(host, entry);
    try {
      signal.throwIfAborted();
      server.listen(localIpcPath(dir, 'git.sock'));
      await once(server, 'listening', { signal });
      signal.throwIfAborted();
      signal.addEventListener('abort', entry.stop, { once: true });
      host.child.once('exit', entry.stop);
    } catch (error) { entry.stop(); throw error; }
  }
  return { bind, close(host: Host) { sites.get(host)?.stop(); },
    permission(host: Host, message: HostMessage) {
      site(host);
      return sessions.permission(host, message);
    },
    reported(host: Host, report: Record<string, any>) {
      const current = sites.get(host);
      if (!current) return;
      sessions.closeToolReports(host, report);
      const key = (id: string) => JSON.stringify([report.target.round.attemptId, id]);
      if (report.kind === 'driver.subagent' && report.event === 'approvalPending') {
        current.children.set(key(report.requestId), report.child);
      } else if (report.kind === 'driver.approvalPending') {
        current.native.set(JSON.stringify([report.target.round.attemptId, 'action', report.sourceRef, report.toolCallId]), report);
      } else if (report.kind === 'driver.terminal' || report.kind === 'driver.vendorReply' || report.kind === 'driver.toolResult' ||
          report.kind === 'driver.subagent' && report.event === 'terminal') {
        for (const [id, request] of current.native) {
          if (!equal(request.target.round, report.target.round)) continue;
          const child = current.children.get(key(request.vendorRequestId));
          const done = report.kind === 'driver.terminal' ? !child : report.kind === 'driver.subagent' ? equal(child, report.child) :
            report.kind === 'driver.vendorReply' ? request.vendorRequestId === report.vendorRequestId : request.toolCallId === report.toolCallId;
          if (done) { current.native.delete(id); current.children.delete(key(request.vendorRequestId)); }
        }
        if (report.kind === 'driver.vendorReply') current.children.delete(key(report.vendorRequestId));
        if (report.kind === 'driver.subagent') for (const [id, child] of current.children)
          if (JSON.parse(id)[0] === report.target.round.attemptId && equal(child, report.child)) current.children.delete(id);
      }
    },
    async observe(company: CompanyAddress, generation: number, engine: string, query: Decision) {
      if (!query || typeof query !== 'object') throw localFailure('INVALID_ARGUMENT');
      if (query.check !== undefined) {
        if (!query.check || !validLaunch(query.check.original) || !nonempty(query.check.actionId) || !nonempty(query.check.consumptionId))
          throw localFailure('INVALID_ARGUMENT');
        const key = query.check;
        if (!sameCompany(key.original.permit.binding.round.role, company)) throw localFailure('ACCESS_DENIED');
        const receipt = await readRecord<{ key: ReceiptKey; result: ActionResult }>(receiptFile(key));
        if (receipt && equal(key, receipt.key)) return { result: receipt.result };
        const host = hosts.get(key.original.tree.launchId);
        const entry = host && sites.get(host);
        const source = entry?.mergeReads.get(key.actionId);
        if (!host || !entry || !source || !equal(entry.launch, key.original) ||
            entry.launch.header.connectionGeneration !== generation || entry.launch.header.engineLaunchId !== engine) return {};
        const tools = await (programs ??= resolveGitTools());
        const env = await mergeReadEnvironment(host.environment, entry.cwd);
        site(host);
        const { card } = await entry.report('managedTool', { method: 'mergeRead', source, consumptionId: key.consumptionId }) as { card: ApprovalCard<'wire'> };
        site(host);
        const result = await reconcileManagedMerge(card, tools, entry.cwd, env);
        if (result.state === 'confirmed') await publishRecord(receiptFile(key), { key, result }, true);
        return { result };
      }
      if (query.actionId !== undefined && !nonempty(query.actionId) ||
          [query.changed, query.cached, query.preview, query.pinBase].some(flag => flag !== undefined && typeof flag !== 'boolean'))
        throw localFailure('INVALID_ARGUMENT');
      if (query.changed) { await sessions.observe(company, query); return {}; }
      if (!nonempty(query.actionId)) throw localFailure('INVALID_ARGUMENT');
      let source;
      try { source = await sessions.observe(company, query); }
      catch (error) {
        if (error && typeof error === 'object' && 'error' in error) throw error;
        throw { error: approvalCheckFailure(error, randomUUID()) };
      }
      for (const [host, entry] of sites) {
        const native = query.actionId && entry.native.get(query.actionId);
        if ((!native && !equal(source?.tree, host.tree)) || !sameCompany(entry.launch.permit.binding.round.role, company) ||
            entry.launch.header.connectionGeneration !== generation || entry.launch.header.engineLaunchId !== engine) continue;
        site(host);
        return { launch: entry.launch, source, native: native || undefined };
      }
      return {};
    }
  };
}
