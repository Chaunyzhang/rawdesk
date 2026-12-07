import { markHostOpen } from './open-timing.js';
import { runClaudeHost, type ClaudeBootstrap, type ClaudeChannel } from './claude-host.js';
import { randomUUID } from 'node:crypto';
import type { DriverHandshake } from '@rawdesk/contracts/driver';
import type { EngineEndpointRegistration } from '@rawdesk/contracts/base';
import type { ExecutionFrame } from '@rawdesk/contracts/harness';
import { HostedSessions } from './sessions.js';
import { vendorSession, type VendorBoot } from './vendor-session.js';

export function serveSharedHost(hostLaunchId: string) {
  type Session = Awaited<ReturnType<typeof vendorSession>>;
  type Slot = { session: Promise<Session>; pending: Map<string, PromiseWithResolvers<unknown> & { method: string }> };
  const trees = new Map<string, Slot>();
  let hosts: HostedSessions | undefined;
  let monitor: NodeJS.Timeout | undefined;
  function observeHost() {
    const rssBytes = process.memoryUsage.rss();
    if (rssBytes <= 512 * 1024 ** 2 || !process.connected) return;
    clearInterval(monitor);
    process.send!({ hostLaunchId, rssBytes });
  }
  const send = (treeId: string, message: object) => { if (process.connected) process.send!({ treeId, message }, undefined, undefined, () => {}); };
  type Incoming = Parameters<Parameters<ClaudeChannel['messages']>[0]>[0];
  const claude = new Map<string, { queued: Incoming[]; receive?: Parameters<ClaudeChannel['messages']>[0]; disconnected?: () => void }>();
  async function receive(treeId: string, message: VendorBoot & { method: string; id: string; result?: unknown;
    error?: string; frame: ExecutionFrame; registration: EngineEndpointRegistration; challenge: DriverHandshake | VendorBoot['challenge'] }) {
    markHostOpen(message);
    const existing = claude.get(treeId);
    if (existing) {
      if (existing.receive) existing.receive(message); else existing.queued.push(message);
      return;
    }
    let slot = trees.get(treeId);
    if (message.method === 'open' || message.method === 'prepareResume' || message.method === 'adoptLive') {
      const { driverId, execution } = message.config.account.registration;
      if (treeId !== message.open.tree.launchId || execution.instanceId !== process.env.RAWDESK_INSTANCE_ID ||
          execution.deviceId !== message.open.header.receiver.deviceId || message.open.header.receiver.instanceId !== execution.instanceId)
        throw Error('Wrong tree or execution instance');
      hosts ??= new HostedSessions(driverId, message.config.driverVersion, hostLaunchId);
      if (driverId === 'claude') {
        monitor ??= setInterval(observeHost, 1000).unref();
        const channel: NonNullable<ReturnType<typeof claude.get>> = { queued: [] };
        claude.set(treeId, channel);
        function close() {
          if (!claude.delete(treeId)) return;
          if (process.connected) process.send!({ treeId, closed: true });
        }
        void runClaudeHost(message as unknown as ClaudeBootstrap, { connected: () => !!process.connected,
          send(packet, done) { if (process.connected) process.send!({ treeId, message: packet }, undefined, undefined, done); },
          messages(run) { channel.receive = run; for (const packet of channel.queued.splice(0)) run(packet); }, disconnected(run) { channel.disconnected = run; }, close,
        }, hosts).catch(error => { if (message.method === 'adoptLive') send(treeId, { id: message.id, method: 'adopted', error: String(error) }); send(treeId, { method: 'unconfirmed', params: { reason: String(error), openFailed: true } }); close(); });
        return;
      }
      if (!slot) {
        const pending: Slot['pending'] = new Map();
        function call<T>(method: string, params?: unknown) {
          if (!process.connected) return Promise.reject(Error('Supervisor disconnected'));
          const id = randomUUID();
          const rpc = Promise.withResolvers<unknown>();
          pending.set(id, { ...rpc, method });
          process.send!({ treeId, message: { method, params, id } }, undefined, undefined, (error: Error | null) => { if (error) rpc.reject(error); });
          return rpc.promise.finally(() => pending.delete(id)) as Promise<T>;
        }
        function engineDetached() {
          for (const rpc of pending.values()) {
            if (rpc.method === 'issuedIntervention') rpc.reject(Error('Engine disconnected'));
          }
        }
        slot = { pending, session: vendorSession(message, hosts, call, reason =>
          send(treeId, { method: 'unconfirmed', params: { reason: String(reason) } }), engineDetached) };
        trees.set(treeId, slot);
      }
      if (message.method === 'prepareResume') {
        try {
          const result = await (await slot.session).prepareResume((message as typeof message & { positions: import('@rawdesk/contracts/driver').StreamPosition[] }).positions);
          send(treeId, { method: 'preparedResume', id: message.id, result });
        } catch (error) { send(treeId, { method: 'preparedResume', id: message.id, error: String(error) }); }
        return;
      }
      await (await slot.session).open(message);
      send(treeId, { method: 'opened' });
      return;
    }
    if (message.method === 'releaseSession') {
      trees.delete(treeId);
      try {
        if (slot) {
          for (const p of slot.pending.values()) p.reject(Error('Vendor session released'));
          await (await slot.session).close();
        }
      } finally { if (process.connected) process.send!({ treeId, closed: true }); }
      return;
    }
    if (!slot) return;
    const pending = slot.pending.get(message.id);
    if (pending) { if (message.error) pending.reject(Error(message.error)); else pending.resolve(message.result); return; }
    const session = await slot.session;
    if (message.method === 'resumeStatus') {
      try { send(treeId, { method: 'resumedStatus', id: message.id, result: session.resumeStatus() }); }
      catch (error) { send(treeId, { method: 'resumedStatus', id: message.id, error: String(error) }); }
      return;
    }
    if (message.method === 'sealSession') {
      const cut = message as typeof message & { target: import('@rawdesk/contracts/driver').VendorRoundRef; positions: import('@rawdesk/contracts/driver').StreamPosition[]; through: number };
      try { send(treeId, { method: 'sessionSealed', id: message.id, result: await session.seal(cut.target, cut.through, cut.positions) }); }
      catch (error) { send(treeId, { method: 'sessionSealed', id: message.id, error: String(error) }); }
      return;
    }
    if (message.method === 'disconnect') { session.disconnect((message as { remoteApproval?: boolean }).remoteApproval === true); return; }
    if (message.method === 'accountProbe') {
      try { send(treeId, { method: 'accountProbed', id: message.id, result: await session.accountStatus() }); }
      catch { send(treeId, { method: 'accountProbed', id: message.id }); }
      return;
    }
    if (message.method === 'execute') {
      try { send(treeId, { method: 'controlled', id: message.id, result: await session.execute(message.frame) }); }
      catch (error) { send(treeId, { method: 'controlled', id: message.id, error: String(error) }); }
    } else if (message.method === 'reattach') {
      const challenge = message.challenge as unknown as DriverHandshake;
      try { await session.reattach(message.registration, challenge); send(treeId, { method: 'attached', id: challenge.challenge }); }
      catch (error) { send(treeId, { method: 'attached', id: challenge.challenge, error: String(error) }); }
    } else if (message.method === 'mail') send(treeId, { method: 'controlled', id: message.id, result: { notSent: true } });
  }
  process.on('message', (packet: { treeId: string; message: Parameters<typeof receive>[1] }) => {
    void receive(packet.treeId, packet.message).catch(error => send(packet.treeId, { method: 'unconfirmed',
      params: { reason: String(error), openFailed: packet.message.method === 'open' } }));
  });
  process.once('disconnect', () => {
    for (const channel of claude.values()) channel.disconnected?.();
    for (const slot of trees.values()) {
      for (const p of slot.pending.values()) p.reject(Error('Supervisor disconnected'));
      void slot.session.then(session => session.disconnect()).catch(() => {});
    }
  });
}
