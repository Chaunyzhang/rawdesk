import { hostSystemEnvironment } from './host-platform.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import { localIpcPath, localFailure } from '@rawdesk/device-transport/local';
import { hostObservationRequest, type HostMessageHandler, type HostSession, type HostMessage, type OriginalDispatch } from './host-session.js';
import type { hostTools } from './host-tools.js';
import type { WriterCall } from './runtime/engine-control.js';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { managedCliPathFromSearchPath, managedToolShellEnvironment } from '@rawdesk/system-integrations/git/managed-tools';
import * as startTreeMod from './start-tree.js';

export function holderLaunchMessages(deps: { local: InstanceAddress; instanceRoot: string; stopping(): boolean }) {
  const { local, instanceRoot, stopping } = deps;
  type LaunchSession = Pick<HostSession, 'current' | 'previous' | 'versionRoot' | 'dir' | 'send'> & { original?: Omit<OriginalDispatch, 'lines'> | undefined };
  const launch = async ({ current, previous, original, versionRoot, dir, send }: LaunchSession, message: HostMessage) => {
    const { child: host, tree: { launchId }, open } = current;
    try {
      if (!original) throw new Error('Retained host has no open dispatch');
      const { challenge, workspace, wrapperPath, enginePid } = original;
      const start = message.params ?? {};
      if (message.method === 'resume') {
        if (!previous) throw new Error('No live host to resume');
        await current.vendor?.resume(open, challenge, () => stopping() || current.closing === true);
        const round = createConnection(localIpcPath(dir, 'round.sock'));
        try {
          await once(round, 'connect');
          round.write(JSON.stringify({ round: open.permit.binding.round, tree: open.tree, header: { ...previous.header, requestId: randomUUID() } }) + '\n');
          let reply = '';
          for await (const data of round) reply += data.toString();
          if (reply !== 'ok') throw new Error('Proxy did not bind the next round');
        } finally { round.destroy(); }
      }
      if (message.method === 'launch' && start.cwd !== workspace.cwd) throw new Error('CLI workspace mismatch');
      if (message.method === 'launch') {
        const managedCli = managedCliPathFromSearchPath(wrapperPath);
        current.environment = { ...hostSystemEnvironment(), ...start.env as NodeJS.ProcessEnv,
          ...managedToolShellEnvironment(), PATH: wrapperPath, ...(managedCli && { RAWDESK_CLI: managedCli }) };
        start.env = current.environment;
      }
      const bootstrap = {
        ...start, local, header: challenge.header, tree: open.tree, round: open.permit.binding.round,
        sharedHost: !!current.vendor, supervisorPid: process.pid, hostPid: host.pid, enginePid, ...(original.ownership && { ownership: original.ownership }), sockets: dir,
        spool: join(instanceRoot, 'trees', launchId, 'spool'), configFile: join(instanceRoot, 'execution.json'),
        ...(process.platform === 'darwin' && { identityProgram: join(versionRoot, 'bin/process-identity') }),
      };
      if (stopping() || current.closing) throw localFailure('HOST_OFFLINE');
      const starting = (current.vendor?.start ?? startTreeMod.startTree)(challenge, { ...open.header, requestId: challenge.header.requestId }, {
        instanceRoot, versionRoot, executable: nativeProgram(versionRoot), args: [],
        controlSocket: localIpcPath(dir, 'control.sock'), environment: { RAWDESK_TREE_LAUNCH: JSON.stringify(bootstrap) },
        proxyHeader: requestId => ({ ...(previous?.header ?? challenge.header), requestId }),
        async ready(pid) {
          const deadline = performance.now() + 30_000;
          while (!existsSync(join(dir, 'ready'))) {
            if (stopping() || current.closing) throw Error('Proxy startup cancelled');
            if (performance.now() >= deadline) throw Error('Proxy did not publish ready');
            process.kill(pid, 0);
            await delay(20);
          }
        },
      });
      current.start = starting;
      const identity = await starting;
      if (current.closing || stopping()) return;
      // The host's pending launch resolves only after the writer commits this OS report.
      current.verified = true;
      send({ id: message.id, method: 'confirm', params: identity });
    } catch (error) {
      if (host.connected) host.send({ id: message.id, error: String(error) });
    }
  };
  const resource = async ({ current }: Pick<HostSession, 'current'>, message: HostMessage) => {
    try {
      if (!current.vendor) throw Error('Missing vendor allocation');
      const { phase, version, milestone, models } = message.params;
      if (models) await current.vendor.models(models as Parameters<typeof current.vendor.models>[0]);
      else if (milestone) await current.vendor.milestone(milestone as Parameters<typeof current.vendor.milestone>[0]);
      else if (phase === 'idle' || phase === 'hot' || phase === 'finished') await current.vendor.sample(phase, typeof version === 'string' ? version : undefined);
      else throw Error('Unknown vendor resource phase');
      // The host may close while a sample or model list is being written. Its reply then has nowhere to go.
      if (current.child.connected) current.child.send({ id: message.id, result: true }, () => {});
    } catch (error) { if (current.child.connected) current.child.send({ id: message.id, error: String(error) }, () => {}); }
  };
  return { resource, opened: (session: HostSession) => session.opened(), launch, resume: launch };
}

export function launchMessages(deps: Parameters<typeof holderLaunchMessages>[0]): Record<string, HostMessageHandler> {
  return holderLaunchMessages(deps);
}

export function reportMessages(deps: {
  closeToolReports: ReturnType<typeof hostTools>['closeToolReports']; writerCall: WriterCall; onError(error: unknown): void;
}): Record<string, HostMessageHandler> {
  const { closeToolReports, writerCall, onError } = deps;
  const failure: HostMessageHandler = async ({ current, original, opening, beginOpenFailure, send, releaseOpen, handedOver, reportLoss }, message) => {
    const observation = current.observation;
    const source = hostObservationRequest(current);
    const failedOpen = message.params?.openFailed === true;
    // A resumed open always reports its own outcome, after any vendor loss it caused; only that outcome names a refusal.
    if (message.method === 'unconfirmed' && original?.resume && opening?.() && !failedOpen) return;
    if (handedOver()) {
      if (failedOpen) await releaseOpen();
      await reportLoss(String(message.params?.reason || message.method), observation, source).catch(onError);
      if (failedOpen) current.socket?.end();
    } else {
      if (failedOpen) beginOpenFailure?.();
      send(message);
      if (failedOpen) {
        const sock = current.socket;
        if (sock) {
          const closed = typeof sock.once === 'function' && !sock.closed && !sock.destroyed
            ? new Promise<void>(resolve => sock.once('close', () => resolve()))
            : undefined;
          await closed;
          sock.end();
        }
        await releaseOpen();
      }
    }
  };
  const relay: HostMessageHandler = ({ send }, message) => send(message);
  return {
    async issuedIntervention({ current, send }, message) {
      if (!current.handoff) { send(message); return; }
      const { writer, link } = current.handoff;
      try {
        const result = await writerCall(writer, 'issuedIntervention', { id: message.params, link, round: current.open.permit.binding.round });
        current.child.send({ id: message.id, result });
      } catch (error) { current.child.send({ id: message.id, error: String(error) }); }
    },
    credentials: relay,
    consume: relay,
    async openRejected({ current, releaseOpen }) {
      // The world writer already acknowledged the driver's original rejection.
      await releaseOpen();
      current.socket?.end();
    },
    invalidDriverReport: failure,
    unconfirmed: failure,
    report({ current, send }, message) {
      closeToolReports(current, message.params);
      send(message);
    },
    async retire({ current, finish }, message) {
      if (!current.handoff) return;
      const host = current.child;
      try { await finish(); if (host.connected) host.send({ id: message.id, result: true }, () => {}); }
      catch (error) { if (host.connected) host.send({ id: message.id, error: String(error) }, () => {}); }
    },
    async handoffReport({ current, takeReaders, finish }, message) {
      closeToolReports(current, message.params);
      const { child: host, open } = current;
      const target = current.handoff;
      if (!target) return;
      try {
        takeReaders();
        if (message.params.kind === 'driver.terminal') await finish();
        const attemptId = open.permit.binding.round.attemptId;
        const result = message.params.kind === 'driver.checkpoint'
          ? await writerCall(target.writer, target.identity ? 'reconnectCheckpoint' : 'checkpoint',
            { ...target, attemptId, checkpoint: message.params })
          : await writerCall(target.writer, target.identity ? 'reconnectReport' : 'report',
            { link: target.link, tree: current.tree, attemptId, report: message.params });
        if (message.params.kind === 'driver.checkpoint' && current.handoff === target)
          current.observation = (result as { observation?: unknown } | undefined)?.observation;
        if (host.connected) host.send({ id: message.id, result }, () => {});
      } catch (error) { if (host.connected) host.send({ id: message.id, error: String(error) }, () => {}); }
    },
  };
}
