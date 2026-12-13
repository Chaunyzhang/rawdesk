import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { executionDigest, type ExecutionIntent } from '@rawdesk/contracts/harness';
import { localFailure, socketDirectory } from '@rawdesk/device-transport/local';
import { hostDispatch } from '../../src/host-dispatch.js';
import { officialPeerHost } from '../../src/peer-host.js';
import { peerDecisions } from '../../src/peer-decisions.js';
import type { Host, HostPeer } from '../../src/host-session.js';
import { SharedTreePeer } from '../../src/shared-tree-peer.js';
import * as startTreeMod from '../../src/start-tree.js';
import * as vendorHostsMod from '../../src/vendor-hosts.js';
import { originalRound } from '../support/original-round.js';

afterEach(() => { vi.restoreAllMocks(); });

it('routes interventions on the current generation and binds permission replies to the original one', async () => {
  const { frame: { launch, inputs }, link } = originalRound();
  const { header, permit, tree } = launch, { round } = permit.binding;
  const host = officialPeerHost(tmpdir(), link.execution, tmpdir(), tmpdir());
  const live = { ...link, connectionGeneration: link.connectionGeneration + 1 };
  try {
    const execute = (intent: ExecutionIntent, sessionTree = tree) => {
      const frame = { kind: 'harness.execute' as const, header: { ...header, connectionGeneration: live.connectionGeneration },
        intent, session: { tree: sessionTree, driverLaunchId: 'driver', vendorInstanceId: 'vendor' }, target: { round,
          vendorSessionId: 'vendor', vendorConnectionGeneration: 1 }, permit, originalRequestId: 'original' };
      return host.control(launch, live, { action: 'execute', frame: { ...frame, parameterDigest: intent.kind === 'formReply' || intent.kind === 'permissionReply' ? 'original-digest' : executionDigest({ ...frame, intent }) },
        tree, round, requestId: header.requestId }, new AbortController().signal);
    };
    for (const intent of [{ kind: 'intervene', inputs }, { kind: 'formReply', answers: [{ fieldId: 'a', text: 'answer' }] },
      { kind: 'stopSubagent', child: { taskId: 'child', taskGeneration: 1 } }] as ExecutionIntent[])
      expect(await execute(intent)).toMatchObject({ state: 'notSent' });
    await expect(execute({ kind: 'interrupt' }, { ...tree, treeGeneration: 9 })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await expect(execute({ kind: 'permissionReply', actionId: 'a', basis: 'notListed', decision: 'allow', toolCallId: 'tool' }))
      .rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  } finally { host.detach(); }
});

it.each([true, false])('preserves the live child permission in either report order (%s)', async childFirst => {
  const dir = await mkdtemp(join(tmpdir(), 'fxa-site-'));
  const { frame: { launch }, link } = originalRound();
  const host = { tree: launch.tree, child: new EventEmitter(), seat: launch.permit.binding.round, environment: {} } as unknown as Host;
  const decisions = peerDecisions(dir, dir, new Map([[host.tree.launchId, host]]));
  const target = { round: launch.permit.binding.round, vendorSessionId: 'v', vendorConnectionGeneration: 1 };
  const ask = { kind: 'driver.approvalPending', target, vendorRequestId: 'q', sourceRef: 'raw', toolCallId: 't' };
  const child = { kind: 'driver.subagent', event: 'approvalPending', target, requestId: 'q', child: { taskId: 'c', taskGeneration: 1 } };
  const controller = new AbortController();
  const query = { actionId: JSON.stringify([target.round.attemptId, 'action', 'raw', 't']) };
  const observe = () => decisions.observe(link.world, link.connectionGeneration, link.engineLaunchId, query);
  try {
    await decisions.bind(host, dir, dir, launch, controller.signal, async () => ({}));
    for (const report of childFirst ? [child, ask] : [ask, child]) decisions.reported(host, report);
    decisions.reported(host, { kind: 'driver.terminal', target });
    expect(await observe()).toMatchObject({ native: ask });
    decisions.reported(host, { ...child, event: 'terminal' });
    expect(await observe()).not.toHaveProperty('native');
  } finally { controller.abort(); await rm(dir, { recursive: true, force: true }); }
});

it.each(['disconnect', 'kill-false', 'kill-throws'] as const)('retires a SharedTreePeer cleanly on %s without leaking listeners or timing out', async mode => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'rd-peer-retire-')));
  const { frame, link, context } = originalRound();
  const root = join(scratch, 'instance');
  const versionRoot = join(scratch, 'version');
  const work = join(scratch, 'work');
  const executable = join(scratch, 'claude');
  await mkdir(join(root, 'cfg'), { recursive: true });
  await mkdir(join(versionRoot, 'bin'), { recursive: true });
  await mkdir(work, { recursive: true });
  const sockets = socketDirectory({ instanceId: link.execution.instanceId, instanceRoot: root });
  await writeFile(executable, '');
  await writeFile(join(versionRoot, 'bin', 'cli.js'), '');
  await writeFile(join(root, 'workspace-roots.json'), JSON.stringify([
    { rootId: frame.launch.workspace.rootId, ownerDeviceId: link.execution.deviceId, localPath: work },
  ]));
  await writeFile(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      [context.account.registration.configRef]: {
        driverId: context.account.registration.driverId,
        configDir: join(root, 'cfg'),
        executable,
        driverVersion: frame.launch.permit.binding.driverVersion,
        estimatedMicros: 1,
        windows: [],
        authMode: context.account.registration.authMode,
      },
    },
  }));

  let sharedPeer: SharedTreePeer | undefined;
  vi.spyOn(vendorHostsMod, 'vendorHosts').mockImplementation((() => {
    const rawEmitter = new EventEmitter();
    const raw = Object.assign(rawEmitter, {
      connected: true,
      disconnect() { this.connected = false; rawEmitter.emit('disconnect'); },
      send(msg: { method?: string }) {
        if (msg.method === 'open') queueMicrotask(() => sharedPeer!.emit('message', { method: 'opened' }));
        return true;
      },
      kill() {
        if (mode === 'kill-false') return false;
        if (mode === 'kill-throws') throw new Error('IPC channel closed');
        raw.connected = false;
        queueMicrotask(() => rawEmitter.emit('disconnect'));
        return true;
      },
    }) as unknown as HostPeer;
    sharedPeer = new SharedTreePeer(raw);
    const allocate = async () => ({
      peer: sharedPeer!,
      hostLaunchId: 'host-1',
      beforeOpen: async () => {},
      onRecycle() {},
      resume: async () => {},
      start: async () => { throw Error('unexpected start'); },
      models: async () => {},
      milestone: async () => {},
      sample: async () => {},
      release: async () => {},
    });
    return Object.assign(allocate, {
      capacityFor: async () => ({ pool: { read: async () => undefined, release: async () => {} } }),
      capacityStatus: async () => ({ availableBytes: 1, queuedLaunchIds: [] }),
      detach() {},
    });
  }) as never);

  const host = officialPeerHost(root, link.execution, versionRoot, sockets);
  try {
    await host.run(frame, context, new AbortController().signal, async () => ({}));
    const exitsBefore = sharedPeer!.listenerCount('exit');
    const disconnectsBefore = sharedPeer!.listenerCount('disconnect');
    if (mode === 'kill-throws') {
      await expect(host.retire(frame.launch)).rejects.toThrow('IPC channel closed');
    } else {
      await host.retire(frame.launch);
    }
    expect(sharedPeer!.listenerCount('exit')).toBe(exitsBefore);
    expect(sharedPeer!.listenerCount('disconnect')).toBe(mode === 'disconnect' ? 0 : disconnectsBefore);
  } finally {
    host.detach();
    await rm(scratch, { recursive: true, force: true });
  }
});

it('formats structured unconfirmed reasons and skips writing to destroyed sockets in hostDispatch', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'rd-dispatch-reason-'));
  const { frame, link, context } = originalRound();
  const local = link.execution;
  const open = {
    ...frame.launch,
    header: { ...frame.launch.header, sender: local, receiver: local, engineLaunchId: 'eng-1' },
    permit: { ...frame.launch.permit, binding: { ...frame.launch.permit.binding, execution: local } },
  };
  const serve = hostDispatch({
    key: 'token',
    local,
    hosts: new Map(),
    resolvingSeats: new Set(),
    stopping: () => false,
    releaseSeatTree: async () => {},
    serveHost: (() => {}) as never,
    handlers: new Map(),
    instanceRoot: scratch,
    sockets: join(scratch, 'sockets'),
    supervisor: { endpointFor: () => ({ engineLaunchId: 'eng-1' }) } as never,
  });

  async function dispatchOnce(destroySocket: boolean, failure: unknown) {
    let reply = '';
    const writes: string[] = [];
    const socket = new Duplex({
      read() {},
      write(chunk, _enc, done) {
        const text = String(chunk);
        writes.push(text);
        reply += text;
        done();
      },
    });
    vi.spyOn(startTreeMod, 'resolveWorkspace').mockImplementationOnce(async () => {
      if (destroySocket) socket.destroy();
      throw failure;
    });
    socket.push(JSON.stringify({
      token: 'token',
      open,
      challenge: { kind: 'tree.challenge', tree: open.tree, challenge: 'c', header: open.header },
      config: { account: context.account },
      enginePid: process.pid,
    }) + '\n');
    socket.push(null);
    await serve(socket as never, scratch, 'eng-1');
    return { reply, writes, destroyed: socket.destroyed || socket.writableEnded };
  }

  try {
    const missing = await dispatchOnce(false, Object.assign(new Error('realpath /private/missing'), { code: 'ENOENT' }));
    expect(JSON.parse(missing.reply.trim())).toEqual({ method: 'unconfirmed', params: { reason: 'WORKSPACE_UNAVAILABLE' } });

    const structured = await dispatchOnce(false, localFailure('HOST_OFFLINE', undefined, 'local'));
    expect(JSON.parse(structured.reply.trim())).toEqual({ method: 'unconfirmed', params: { reason: 'HOST_OFFLINE (local)' } });
    expect(structured.destroyed).toBe(true);

    const destroyedResult = await dispatchOnce(true, { error: { code: 'HOST_OFFLINE', location: 'ignored' } });
    expect(destroyedResult.writes).toEqual([]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
