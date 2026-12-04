import assert from 'node:assert/strict';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ProcessIdentity, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { claudeDriverVersion, claudeSdkVersion } from '@rawdesk/driver-claude/sdk';
import * as processIdentity from '@rawdesk/process-platform/darwin/process-identity';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import type { SessionCheckpoint } from '../../../src/checkpoint.js';
import type { CallbackEvidence, CapacityGroup, CapacitySession, ExperimentBuild, LiveSession, Request } from '../sdk-capacity.js';
import { device, header, setup } from '../task-7/fixtures.js';
import type { HostCommand, VendorRecord, Work } from '../task-34/experiment-peer.js';

const exec = promisify(execFile);
type Wait = { timeout: number; interval: number };
const compiled = import.meta.url.endsWith('.js');
const peer = fileURLToPath(new URL(compiled ? '../task-34/experiment-peer.js' : '../../../target/test/stage-2/task-34/experiment-peer.js', import.meta.url));
const repo = new URL(compiled ? '../../../../../../' : '../../../../../', import.meta.url);
async function waitFor<T>(read: () => T | Promise<T>, options: Wait): Promise<T> {
  const end = Date.now() + options.timeout;
  for (;;) {
    try { return await read(); } catch (error) { if (Date.now() >= end) throw error; await delay(options.interval); }
  }
}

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
  const pending = new Map<string, PromiseWithResolvers<unknown>>();
  child.on('message', ({ rpcId, value, error, challenge, name }: { rpcId: string; value: unknown; error?: string; challenge?: object; name?: string }) => {
    if (challenge && name) {
      void proxyCall(join(root, name), 'control.sock', challenge).then(result => child.send({ rpcId, challengeReply: JSON.parse(result) }),
        reason => child.send({ rpcId, challengeError: String(reason) }));
      return;
    }
    const request = pending.get(rpcId);
    if (error) request?.reject(new Error(error));
    else request?.resolve(value);
  });
  child.once('close', () => { for (const request of pending.values()) request.reject(new Error('Host exited')); });
  const identity = (await processIdentity.readProcessSnapshot(root)).get(child.pid!);
  assert.ok(identity);
  return { identity, exit, async call<T>(command: HostCommand) {
    const rpcId = randomUUID(), request = Promise.withResolvers<unknown>();
    pending.set(rpcId, request);
    child.send({ ...command, rpcId }, error => { if (error) request.reject(error); });
    const deadline = setTimeout(() => request.reject(Error('No measured host reply for ' + command.method + ' on ' + command.name)), 120000);
    try { return await request.promise as T; } finally { clearTimeout(deadline); pending.delete(rpcId); }
  } };
}

async function proxyCall(directory: string, socketName: string, body: object) {
  const socket = createConnection(join(directory, socketName));
  socket.setTimeout(120000, () => socket.destroy(Error('No measured proxy reply on ' + socketName)));
  socket.end(JSON.stringify(body) + '\n');
  let text = '';
  for await (const chunk of socket) text += chunk;
  return text;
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
  // The host and vendor clocks still record every timeout and latency. Allow
  // the measurement client to collect replies after an overloaded group drains.
  const wait = { timeout: binary ? 120_000 : 15_000, interval: binary ? 100 : 25 };
  const old = await fixtureHost(root, 'old', cleanups);
  const hosts = new Map<number, ProcessIdentity>([[old.identity.pid, old.identity]]);
  let next: Awaited<ReturnType<typeof fixtureHost>> | undefined;
  const attach = new Map<CapacitySession, (replacement: NonNullable<typeof next>, state: SessionCheckpoint) => Promise<void>>();
  async function session(name: string): Promise<CapacitySession> {
    const directory = join(root, name);
    await mkdir(directory);
    const { tree, round } = setup(name, claudeDriverVersion);
    if (binary) {
      const launch = { local: device, header: header(randomUUID()), tree, round, supervisorPid: process.pid, enginePid: process.pid,
        hostPid: old.identity.pid, sharedHost: true, sockets: directory, spool: join(directory, 'spool'),
        configFile: join(root, 'execution.json'), identityProgram: join(root, 'bin/process-identity'), command: process.execPath,
        args: [peer, 'vendor', directory], cwd: directory, env: {} };
      const proc = spawn(binary, [], { env: { RAWDESK_TREE_LAUNCH: JSON.stringify(launch),
        ...(process.env.RAWDESK_TEST_BOOT_PROBE && { DYLD_INSERT_LIBRARIES: process.env.RAWDESK_TEST_BOOT_PROBE }) },
        stdio: ['ignore', 'ignore', 'inherit'] });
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
      manage(proxy, cleanups);
    }
    await waitFor(() => access(join(directory, 'ready')), wait);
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
      }, wait);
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
      }, wait);
      const expired = original.requestId.startsWith('expire-') && await waitFor(async () => {
        assert.ok((await lines(directory, 'expired')).includes(original.requestId));
        return true;
      }, wait);
      const markerCount = (await lines(directory, 'execution-markers')).filter(id => id === original.requestId).length;
      return { request: original, replies, markerCount, outcome: expired ? 'expired' : 'answered' };
    }
    const capacitySession: CapacitySession = {
      async original() {
        const original = await waitFor(() => live('original'), wait);
        target = original.target;
        return original;
      },
      async load(bytes) {
        await send({ kind: 'load', bytes });
        const [hook, permission] = await Promise.all([request('load-hook', 'PreToolUse'), request('load-permission', 'canUseTool')]);
        const [result, h, c] = await Promise.all([
          waitFor(async () => { const result = await status(); assert.ok(result.resultBytes > 0); return result; }, wait),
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
        }, wait);
        return request(id, kind, facts);
      },
      async approve(original) { await host.call({ method: 'approve', name, id: original.requestId }); },
      observe,
      releaseAtSafePoint: () => host.call({ method: 'release', name }),
      async continueOriginal() {
        await send({ kind: 'continue' });
        const output = await waitFor(async () => { const current = await status(); assert.ok(current.output); return current.output; }, wait);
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
      await replacement.call({ method: 'bind', name, generation: generation + 1, identity: inventory });
      generation++;
      host = replacement;
    });
    return capacitySession;
  }

  const sessions: CapacitySession[] = [];
  for (let index = 0; index < size; index++) sessions.push(await session('seat-' + index));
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
    await exec('/usr/bin/xcrun', ['clang', fileURLToPath(new URL('packages/process-platform/native/macos/process-identity.c', repo)),
      '-lproc', '-o', join(root, 'bin/process-identity')]);
    const binary = fileURLToPath(new URL('apps/tree-proxy/target/release/rawdesk-tree-proxy', repo));
    await access(binary);
    return await fixtureGroup(root, cleanups, size, binary);
  } catch (error) {
    for (const close of cleanups.reverse()) await close();
    throw error;
  }
}
