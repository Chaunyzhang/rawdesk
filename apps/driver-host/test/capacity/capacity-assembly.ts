import assert from 'node:assert/strict';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ProcessIdentity, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { claudeDriverVersion, claudeSdkVersion } from '@rawdesk/driver-claude/sdk';
import * as processIdentity from '@rawdesk/process-platform/darwin/process-identity';
import type { SessionCheckpoint } from '../../src/checkpoint.js';
import type { CallbackEvidence, CapacityGroup, CapacitySession, ExperimentBuild, LiveSession, Request } from './sdk-capacity.js';
import { device, header, setup } from '../sessions/fixtures.js';
import type { HostCommand, VendorRecord, Work } from './experiment-peer.js';

const compiled = import.meta.url.endsWith('.js');
const peer = fileURLToPath(new URL(compiled ? './experiment-peer.js' : '../../target/test/capacity/experiment-peer.js', import.meta.url));
const repo = new URL(compiled ? '../../../../../' : '../../../../', import.meta.url);

function manage(child: ChildProcess, cleanups: (() => Promise<void>)[]) {
  const closed = once(child, 'close');
  void closed.catch(() => {});
  const exit = async () => { child.kill(); await closed; };
  cleanups.push(exit);
  return exit;
}

async function fixtureHost(root: string, launch: string, cleanups: (() => Promise<void>)[]) {
  const child = fork(peer, ['host', root, launch], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: {} });
  const exit = manage(child, cleanups);
  const pending = new Map<string, PromiseWithResolvers<unknown> & { label: string }>();
  const events = new EventEmitter();
  child.on('message', ({ rpcId, value, error, challenge, name, event }: {
    rpcId?: string; value?: unknown; error?: string; challenge?: object; name?: string; event?: string;
  }) => {
    if (event === 'changed' && name) { events.emit(name); return; }
    if (challenge && name && rpcId) {
      void proxyCall(join(root, name), 'control.sock', challenge).then(result => child.send({ rpcId, challengeReply: JSON.parse(result) }),
        reason => child.send({ rpcId, challengeError: String(reason) }));
      return;
    }
    const request = rpcId ? pending.get(rpcId) : undefined;
    if (error) request?.reject(new Error(error));
    else request?.resolve(value);
  });
  child.once('close', () => { for (const request of pending.values()) request.reject(new Error('Host exited before ' + request.label)); });
  const identity = (await processIdentity.readProcessSnapshot(root)).get(child.pid!);
  assert.ok(identity);
  return { identity, exit, events, async call<T>(command: HostCommand) {
    const label = command.method + ' on ' + command.name;
    if (child.exitCode !== null || child.signalCode !== null) throw Error('Host exited before ' + label);
    const rpcId = randomUUID(), request = Promise.withResolvers<unknown>();
    pending.set(rpcId, { ...request, label });
    child.send({ ...command, rpcId }, error => { if (error) request.reject(error); });
    try { return await request.promise as T; } finally { pending.delete(rpcId); }
  } };
}

async function proxyCall(directory: string, socketName: string, body: object) {
  const socket = createConnection(join(directory, socketName));
  try {
    socket.end(JSON.stringify(body) + '\n');
    let text = '';
    for await (const chunk of socket) text += chunk;
    return text;
  } finally {
    socket.destroy();
  }
}

async function lines(directory: string, leaf: string) {
  try { return (await readFile(join(directory, leaf), 'utf8')).trim().split('\n').filter(Boolean); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

type Status = {
  requests: Record<string, Pick<Request, 'deadlineAtMs' | 'target'>>;
  resultBytes: number;
  output?: VendorRoundRef;
};

export const build: ExperimentBuild = { source: 'simulatedVendor', driverId: 'claude', compatibilityVersion: claudeDriverVersion,
  sdkVersion: claudeSdkVersion, cliVersion: 'fixture', authMode: 'none', hostBuild: 'fixture',
  sessionConfiguration: 'synthetic Read tool and 1 MiB tool result' };

export async function fixtureGroup(root: string, cleanups: (() => Promise<void>)[], size: number, binary?: string) {
  const stop = new AbortController();
  let closing = false;
  const old = await fixtureHost(root, 'old', cleanups);
  const hosts = new Map<number, ProcessIdentity>([[old.identity.pid, old.identity]]);
  let next: Awaited<ReturnType<typeof fixtureHost>> | undefined;
  const attach = new Map<CapacitySession, (replacement: NonNullable<typeof next>, state: SessionCheckpoint) => Promise<void>>();
  async function session(name: string): Promise<CapacitySession> {
    const directory = join(root, name);
    await mkdir(directory);
    let dirty = 0;
    const listeners = new Set<() => void>();
    const fileWatchers = new Map<string, FSWatcher>();
    const notify = () => { dirty++; syncWatchers(); for (const wake of listeners) wake(); };
    function syncWatchers() {
      for (const leaf of ['vendor', 'writers', 'expired']) {
        const file = join(directory, leaf);
        if (!fileWatchers.has(leaf) && existsSync(file)) {
          const watcher = watch(file, () => notify());
          watcher.on('error', () => {});
          fileWatchers.set(leaf, watcher);
        }
      }
    }
    const dirWatcher = watch(directory, () => notify());
    dirWatcher.on('error', () => {});
    const watchedEvents = new Set<EventEmitter>([old.events]);
    old.events.on(name, notify);
    cleanups.push(async () => {
      dirWatcher.close();
      for (const watcher of fileWatchers.values()) watcher.close();
      fileWatchers.clear();
      for (const events of watchedEvents) events.off(name, notify);
    });
    async function waitFor<T>(read: () => T | Promise<T>): Promise<T> {
      let onWake: (() => void) | undefined;
      const abort = () => onWake?.();
      stop.signal.addEventListener('abort', abort, { once: true });
      try {
        for (;;) {
          const seen = dirty;
          syncWatchers();
          try { return await read(); }
          catch (error) {
            if (stop.signal.aborted) throw Error(String((stop.signal.reason as Error | undefined)?.message ?? stop.signal.reason), { cause: error });
            if (dirty !== seen) continue;
            await new Promise<void>(resolve => {
              onWake = () => { listeners.delete(onWake!); resolve(); };
              listeners.add(onWake);
              if (dirty !== seen || stop.signal.aborted) onWake();
            });
          }
        }
      } finally {
        stop.signal.removeEventListener('abort', abort);
        if (onWake) listeners.delete(onWake);
      }
    }
    const { tree, round } = setup(name, claudeDriverVersion);
    if (binary) {
      const launch = { local: device, header: header(randomUUID()), tree, round, supervisorPid: process.pid, enginePid: process.pid,
        hostPid: old.identity.pid, sharedHost: true, sockets: directory, spool: join(directory, 'spool'),
        configFile: join(root, 'execution.json'), identityProgram: join(root, 'bin/process-identity'), command: process.execPath,
        args: [peer, 'vendor', directory], cwd: directory, env: {} };
      const proc = spawn(binary, [], { env: { RAWDESK_TREE_LAUNCH: JSON.stringify(launch),
        ...(process.env.RAWDESK_TEST_BOOT_PROBE && { DYLD_INSERT_LIBRARIES: process.env.RAWDESK_TEST_BOOT_PROBE }) },
        stdio: ['ignore', 'ignore', 'inherit'] });
      proc.once('exit', (code, sig) => {
        if (!closing) stop.abort(Error(`tree-proxy exited unexpectedly (code=${code ?? 'null'}, signal=${sig ?? 'null'})`));
      });
      const closed = once(proc, 'close');
      cleanups.push(async () => {
        if (proc.exitCode === null && !proc.signalCode) {
          await proxyCall(directory, 'release.sock', { tree, role: round.role, occupancyGeneration: round.occupancyGeneration })
            .catch(() => proc.kill());
        }
        await closed;
      });
    } else {
      const proxy = fork(peer, ['proxy', directory, root, name], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: {} });
      proxy.once('exit', (code, sig) => {
        if (!closing) stop.abort(Error(`fixture proxy exited unexpectedly (code=${code ?? 'null'}, signal=${sig ?? 'null'})`));
      });
      manage(proxy, cleanups);
    }
    await waitFor(() => access(join(directory, 'ready')));
    const identity = () => proxyCall(directory, 'control.sock', { kind: 'tree.challenge', header: header(randomUUID()),
      tree, challenge: randomUUID() }).then(text => JSON.parse(text) as TreeIdentityReport);
    const inventory = await identity();
    let host = old, generation = 1;
    await host.call({ method: 'bind', name, generation, identity: inventory });
    let target: VendorRoundRef;
    const records = async () => (await lines(directory, 'vendor')).map(row => JSON.parse(row) as VendorRecord);
    const status = () => host.call<Status>({ method: 'status', name });
    const send = (work: Work) => host.call({ method: 'work', name, work, target });
    const live = async (when: 'original' | 'continued'): Promise<LiveSession> => {
      const entry = (await records()).find(row => row.kind === when);
      assert.ok(entry && 'sessionId' in entry);
      const current = await identity();
      assert.ok(current.agent && current.activeRound);
      assert.equal(entry.pid, current.agent.pid);
      return { tree: current.tree, agent: current.agent, proxy: current.proxy, pipes: entry.pipes, hostGeneration: generation,
        target: { round: current.activeRound, vendorSessionId: entry.sessionId, vendorConnectionGeneration: 1 } };
    };
    async function request(id: string, kind: Request['kind'], facts?: Status['requests'][string]): Promise<Request> {
      const entry = await waitFor(async () => {
        const original = (await records()).find(row => row.kind === 'request' && row.id === id);
        assert.ok(original?.kind === 'request');
        return original;
      });
      return { requestId: id, target: facts?.target ?? target, kind, startedMs: entry.startedMs, deadlineAtMs: facts?.deadlineAtMs ?? null };
    }
    async function observe(original: Request): Promise<CallbackEvidence> {
      const replies = await waitFor(async () => {
        const receipts = (await records()).filter(row => row.kind === 'reply' && row.id === original.requestId);
        const writers = (await lines(directory, 'writers')).map(line => JSON.parse(line) as { id: string; pid: number })
          .filter(row => row.id === original.requestId);
        assert.ok(receipts.length > 0);
        assert.equal(receipts.length, writers.length);
        return receipts.map((row, index) => {
          assert.ok(row.kind === 'reply');
          const owner = hosts.get(writers[index]!.pid);
          assert.ok(owner);
          return { requestId: row.id, target: original.target, host: owner, receivedMs: row.receivedMs, receivedAtMs: row.receivedAtMs, decision: row.decision };
        });
      });
      const expired = original.requestId.startsWith('expire-') && await waitFor(async () => {
        assert.ok((await lines(directory, 'expired')).includes(original.requestId));
        return true;
      });
      const markerCount = (await lines(directory, 'execution-markers')).filter(id => id === original.requestId).length;
      return { request: original, replies, markerCount, outcome: expired ? 'expired' : 'answered' };
    }
    const capacitySession: CapacitySession = {
      async original() {
        const original = await waitFor(() => live('original'));
        target = original.target;
        return original;
      },
      async load(bytes) {
        await send({ kind: 'load', bytes });
        const [hook, permission] = await Promise.all([request('load-hook', 'PreToolUse'), request('load-permission', 'canUseTool')]);
        const [result, h, c] = await Promise.all([
          waitFor(async () => { const result = await status(); assert.ok(result.resultBytes > 0); return result; }),
          observe(hook), observe(permission),
        ]);
        return { toolResultBytes: result.resultBytes, callbacks: [h, c] };
      },
      async hold(kind, expiry) {
        const id = expiry + '-' + randomUUID();
        await send({ id, kind: kind === 'PreToolUse' ? 'hook' : 'permission' });
        const facts = await waitFor(async () => {
          const facts = (await status()).requests[id];
          assert.ok(facts);
          return facts;
        });
        return request(id, kind, facts);
      },
      async approve(original) { await host.call({ method: 'approve', name, id: original.requestId }); },
      observe,
      releaseAtSafePoint: () => host.call({ method: 'release', name }),
      async continueOriginal() {
        await send({ kind: 'continue' });
        const output = await waitFor(async () => { const current = await status(); assert.ok(current.output); return current.output; });
        return { live: await live('continued'), output };
      },
    };
    attach.set(capacitySession, async (replacement, state) => {
      assert.deepEqual(state.tree, tree);
      assert.deepEqual(state.active?.live.target, target);
      assert.equal(state.host?.generation, generation);
      const bind = await proxyCall(directory, 'host.sock', { header: header(randomUUID()), tree,
        hostPid: replacement.identity.pid, hostGeneration: generation + 1 });
      assert.equal(bind, 'ok');
      if (!watchedEvents.has(replacement.events)) {
        watchedEvents.add(replacement.events);
        replacement.events.on(name, notify);
      }
      await replacement.call({ method: 'bind', name, generation: generation + 1, identity: inventory });
      generation++;
      host = replacement;
    });
    return capacitySession;
  }

  const sessions: CapacitySession[] = [];
  for (let index = 0; index < size; index++) sessions.push(await session('seat-' + index));
  cleanups.push(async () => { closing = true; stop.abort(); });
  return {
    build, versionRoot: root, oldHost: old.identity, sessions,
    async startReplacement() {
      next = await fixtureHost(root, 'new', cleanups);
      hosts.set(next.identity.pid, next.identity);
      return { host: next.identity, reattach: (item: CapacitySession, state: SessionCheckpoint) => attach.get(item)!(next!, state) };
    },
    exitOldHost: old.exit,
    // A successful measurement exits only the old SDK process. The supervisor
    // fixture closes the proxy and its simulated CLI when the group is done.
    async close() { for (const close of cleanups.splice(0).reverse()) await close(); },
  };
}

export async function openCapacityGroup(size: number): Promise<CapacityGroup> {
  const root = await mkdtemp(join(tmpdir(), 'rd-c-'));
  const cleanups: (() => Promise<void>)[] = [() => rm(root, { recursive: true, force: true })];
  try {
    await mkdir(join(root, 'bin'));
    const { testFixture } = await import(new URL('scripts/build.mjs', repo).href) as { testFixture: (name: string) => string };
    await copyFile(testFixture('process-identity'), join(root, 'bin/process-identity'));
    const binary = fileURLToPath(new URL('apps/tree-proxy/target/release/rawdesk-tree-proxy', repo));
    await access(binary);
    return await fixtureGroup(root, cleanups, size, binary);
  } catch (error) {
    for (const close of cleanups.reverse()) await close();
    throw error;
  }
}
