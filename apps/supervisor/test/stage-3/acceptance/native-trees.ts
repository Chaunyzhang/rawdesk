import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, watch } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { platformLayout, type WorldAddress } from '@rawdesk/contracts/base';
import type { FrameHeader, StreamACK, TreeChallenge, TreeControlReceipt, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import { getValidator } from '@rawdesk/contracts/tree/validate';
import type { RoundRef } from '@rawdesk/contracts/round';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { hostSystemEnvironment } from '../../../src/host-platform.js';
import { challengeTree, replyHeader, type PressureBoundary } from '../../../src/control.js';
import { cachedProgram, proxyName } from '../slice-7/approval-programs.js';

const vendor = `
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const lines = createInterface({ input: process.stdin });
const row = Buffer.alloc(16 * 1024, 120);
row[row.length - 1] = 10;
(async () => {
  for await (const line of lines) {
    const command = JSON.parse(line);
    if (command.type === 'control_request') continue;
    for (let i = 0; i < command.rows; i++) if (!process.stdout.write(row)) await once(process.stdout, 'drain');
    if (!process.stdout.write('stage3-output-complete\\n')) await once(process.stdout, 'drain');
  }
})().catch(() => process.exit(1));
`;

// The driver has its own kernel PID. A control connection that used the
// driver's PID could be read as a driver's retirement request.
const driver = `
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { createConnection } = require('node:net');
const { createInterface } = require('node:readline');
const { isDeepStrictEqual: equal } = require('node:util');
const sessions = new Map();

async function collect(message, input, signal) {
  const socket = createConnection({ path: message.output, signal });
  const lines = createInterface({ input: socket });
  const hash = createHash('sha256');
  let through = 0, bytes = 0;
  try {
    socket.write(JSON.stringify(message.challenge) + '\\n');
    for await (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.kind !== 'tree.output' || !equal(frame.tree, message.tree) ||
          !equal(frame.header, message.expectedHeader) || frame.sequence !== ++through)
        throw Error('Output changed its tree, sequence or connection');
      const raw = Buffer.from(frame.bytesBase64, 'base64');
      bytes += raw.length;
      hash.update(raw);
      input.write(JSON.stringify({ kind: 'tree.ack', tree: message.tree, header: message.header,
        position: { consumer: 'driverHost', stream: 'rawOutput', contiguousThrough: through, gaps: [] } }) + '\\n');
      if (bytes >= message.length) return { through, bytes, digest: hash.digest('hex') };
    }
    throw Error('Driver stream closed before the final fixture marker');
  } finally { lines.close(); socket.destroy(); }
}
async function handle(message, signal) {
  const input = createConnection({ path: message.input, signal });
  try {
    await once(input, 'connect');
    input.on('error', () => {});
    if (message.rows !== undefined) {
      input.write(JSON.stringify({ kind: 'tree.stdin', tree: message.tree, header: message.header,
        bytesBase64: Buffer.from(JSON.stringify({ rows: message.rows }) + '\\n').toString('base64') }) + '\\n');
    }
    const result = message.output ? await collect(message, input, signal) : {};
    input.end();
    await once(input, 'close');
    return result;
  } finally { input.destroy(); }
}
process.on('message', message => {
  if (message.cancel !== undefined) { sessions.get(message.cancel)?.abort(); return; }
  const stop = new AbortController();
  sessions.set(message.id, stop);
  void handle(message, stop.signal).then(value => process.send({ id: message.id, value }),
    error => process.send({ id: message.id, error: error.code || error.message })).finally(() => sessions.delete(message.id));
});
process.on('disconnect', () => { for (const stop of sessions.values()) stop.abort(); });
`;

function driverProcess() {
  const child = spawn(process.execPath, ['-e', driver], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
    env: hostSystemEnvironment() });
  const waiting = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
  const stopped = (error: Error) => { for (const pending of waiting.values()) pending.reject(error); };
  child.once('error', stopped);
  child.once('exit', () => stopped(Error('Stage driver fixture exited')));
  child.on('message', (reply: { id: number; value?: unknown; error?: string }) => {
    const pending = waiting.get(reply.id);
    if (reply.error) pending?.reject(Error(reply.error));
    else pending?.resolve(reply.value);
  });
  let id = 0;
  return { child, async run<T>(message: object, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const requestId = ++id, result = Promise.withResolvers<unknown>();
    waiting.set(requestId, result);
    const cancel = () => {
      if (child.connected) child.send({ cancel: requestId }, () => {});
      result.reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      child.send({ ...message, id: requestId }, error => { if (error) result.reject(error); });
      return await result.promise as T;
    } finally {
      signal.removeEventListener('abort', cancel);
      waiting.delete(requestId);
    }
  }, async close() {
    if (child.connected) child.disconnect();
    try { await exited(child); }
    catch { child.kill('SIGKILL'); await exited(child); }
  } };
}

export const rowBytes = 16 * 1024;
export const completeMarker = Buffer.from('stage3-output-complete\n');
const validReceipt = getValidator('#/definitions/TreeControlReceipt');

const candidateCheckout = fileURLToPath(new URL('../../../../../', import.meta.url));
const checkout = existsSync(join(candidateCheckout, 'pnpm-workspace.yaml')) ? candidateCheckout : resolve(candidateCheckout, '..');

export function nativeBuild(fallbackRoot?: string) {
  const selected = process.env.RAWDESK_S3_NATIVE_BUILD;
  if (!selected) {
    const root = resolve(fallbackRoot ?? join(checkout, 'apps/supervisor/target/test/native-candidate'));
    const bin = join(root, platformLayout().versionFiles.binaries);
    const proxy = join(bin, proxyName);
    const sourceProxy = join(checkout, 'apps/tree-proxy/target/release', proxyName);
    if (!existsSync(sourceProxy)) throw Error('Built native tree proxy is missing at ' + sourceProxy);
    mkdirSync(bin, { recursive: true });
    if (!existsSync(proxy)) copyFileSync(sourceProxy, proxy);
    let identityProgram: string | undefined;
    if (process.platform === 'darwin') {
      identityProgram = join(bin, 'process-identity');
      if (!existsSync(identityProgram)) copyFileSync(cachedProgram(checkout, 'process-identity'), identityProgram);
    }
    return { root, proxy, identityProgram };
  }
  const root = resolve(selected);
  const bin = join(root, platformLayout().versionFiles.binaries);
  const proxy = join(bin, proxyName);
  if (!existsSync(proxy)) throw Error('The selected candidate has no native tree proxy for this machine');
  const identityProgram = process.platform === 'darwin' ? join(bin, 'process-identity') : undefined;
  if (identityProgram && !existsSync(identityProgram)) throw Error('The Mac candidate must include process-identity');
  return { root, proxy, identityProgram };
}

async function request(directory: string, leaf: string, message: object, signal: AbortSignal) {
  const socket = createConnection({ path: localIpcPath(directory, leaf), signal });
  const lines = createInterface({ input: socket });
  try {
    socket.write(JSON.stringify(message) + '\n');
    const line = await lines[Symbol.asyncIterator]().next();
    if (line.done) throw Error('Proxy closed ' + leaf + ' without a receipt');
    return line.value;
  } finally { lines.close(); socket.destroy(); }
}

function whenReady(path: string, signal: AbortSignal) {
  const ready = Promise.withResolvers<void>();
  const abort = () => ready.reject(signal.reason);
  const file = join(path, 'ready');
  const observe = () => { if (existsSync(file)) ready.resolve(); };
  const watcher = watch(path, { persistent: false }, observe);
  watcher.on('error', err => ready.reject(err));
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  observe();
  return ready.promise.finally(() => { watcher.close(); signal.removeEventListener('abort', abort); });
}

async function exited(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await once(child, 'exit', { signal: AbortSignal.timeout(3000) });
}

export async function treeFixture(instanceRoot: string, world: WorldAddress, quotaBytes: number, fallbackBuildRoot?: string) {
  const build = nativeBuild(fallbackBuildRoot);
  await mkdir(instanceRoot, { recursive: true });
  const sockets = socketDirectory({ instanceRoot, instanceId: world.instanceId });
  const configFile = join(instanceRoot, 'execution.json');
  await writeFile(configFile, JSON.stringify({ treeUnconfirmedBytes: quotaBytes }));
  const host = driverProcess();
  const local = { deviceId: world.deviceId, instanceId: world.instanceId };
  const owned = new Map<string, { child: ChildProcess; tree: TreeRef; round: RoundRef; directory: string; identity: TreeIdentityReport | undefined }>();
  const identities: TreeIdentityReport[] = [];
  const header = (): FrameHeader => ({ protocolMajor: 1, sender: local, receiver: local,
    engineLaunchId: 'stage3', connectionGeneration: 1, requestId: randomUUID() });
  const treeRef = (number: number) => ({ launchId: 'f' + number, treeId: 'f' + number, treeGeneration: 1 });

  async function spawnTree(tree: TreeRef, signal: AbortSignal) {
    const { treeId, launchId } = tree;
    const directory = join(sockets, launchId);
    const spool = join(instanceRoot, launchId, 'spool');
    const round = { attemptId: treeId, roundId: treeId, sessionId: treeId, occupancyGeneration: 1, role: { ...world, roleId: treeId } };
    await Promise.all([mkdir(directory, { recursive: true }), mkdir(spool, { recursive: true })]);
    signal.throwIfAborted();
    const ready = new AbortController();
    const wait = whenReady(directory, AbortSignal.any([signal, ready.signal]));
    const linux = process.platform === 'linux';
    const args = linux ? ['--user', '--scope', '--quiet', '--property=Delegate=yes',
      '--unit=rawdesk-tree-' + randomUUID(), '--', build.proxy] : [];
    const child = spawn(linux ? '/usr/bin/systemd-run' : build.proxy, args,
      { windowsHide: true, stdio: ['ignore', linux ? 'pipe' : 'ignore', 'inherit'], env: {
      ...hostSystemEnvironment(),
      ...(process.platform === 'darwin' && process.env.RAWDESK_S3_SAMPLE === 'small' &&
        process.env.RAWDESK_S3_BOOT_FIXTURE && { DYLD_INSERT_LIBRARIES: process.env.RAWDESK_S3_BOOT_FIXTURE }),
      ...(linux && { RAWDESK_REPORT_PROXY_PID: '1' }),
      RAWDESK_TREE_LAUNCH: JSON.stringify({ local, tree, round, header: header(), sockets: directory, spool, configFile,
        supervisorPid: process.pid, enginePid: process.pid, hostPid: host.child.pid, sharedHost: true,
        identityProgram: build.identityProgram, command: process.execPath, args: ['-e', vendor], cwd: instanceRoot,
        env: hostSystemEnvironment() }),
    } });
    const ownedTree = { child, tree, round, directory, identity: undefined as TreeIdentityReport | undefined };
    owned.set(treeId, ownedTree);
    const onError = (error: Error) => ready.abort(error);
    const onExit = (code: number | null) => ready.abort(Error('Tree proxy exited before it was ready, code ' + code));
    child.once('error', onError);
    child.once('exit', onExit);
    const announcement = child.stdout && createInterface({ input: child.stdout });
    const proxyPid = announcement ? announcement[Symbol.asyncIterator]().next().then(line => Number(line.value)) : Promise.resolve(child.pid);
    const challenge = (): TreeChallenge => ({ kind: 'tree.challenge', tree, challenge: randomUUID(), header: header() });
    const controlSocket = localIpcPath(directory, 'control.sock');
    try {
      const [, pid] = await Promise.all([wait, proxyPid]);
      ownedTree.identity = await challengeTree(controlSocket, challenge(), signal);
      if (ownedTree.identity.proxy.pid !== pid || !ownedTree.identity.agent || !equal(ownedTree.identity.activeRound, round))
        throw Error('Native identities differ from the opened tree');
      identities.push(ownedTree.identity);
    } finally { announcement?.close(); child.off('exit', onExit); child.off('error', onError); }

    async function boundary(seal = false): Promise<PressureBoundary> {
      const reply: PressureBoundary = JSON.parse(await request(directory, 'seal.sock', { tree, header: header(), seal }, signal));
      if (!equal(reply.tree, tree) || !reply.pipeWait || reply.quotaBytes !== quotaBytes) throw Error('Unexpected archive boundary');
      return reply;
    }
    function output(length: number, stop: AbortSignal) {
      const request = challenge();
      return host.run<{ through: number; bytes: number; digest: string }>({
        length, tree, header: header(), challenge: request, expectedHeader: replyHeader(request.header),
        input: localIpcPath(directory, 'input-ack.sock'), output: localIpcPath(directory, 'output.sock'),
      }, stop);
    }
    function sendRows(rows: number) {
      return host.run({ rows, tree, header: header(), input: localIpcPath(directory, 'input-ack.sock') }, signal);
    }
    async function interrupt() {
      const wire = { kind: 'tree.interrupt', round, tree, header: header() };
      const result: unknown = JSON.parse(await request(directory, 'control.sock', wire, signal));
      if (!validReceipt(result)) throw Error('Invalid interrupt receipt');
      const reply = result as TreeControlReceipt;
      if (!equal(reply.round, round) || !equal(reply.tree, tree) ||
          !equal(reply.header, replyHeader(wire.header))) throw Error('Interrupt receipt belongs to another operation');
      return reply;
    }
    async function archiveAck(ack: StreamACK) {
      const reply = JSON.parse(await request(directory, ack.position.consumer + '.sock', ack, signal));
      if (!equal(reply, ack)) throw Error('Archive position was not confirmed');
    }
    return { tree, round, identity: ownedTree.identity, header, controlSocket, spool, boundary, output, sendRows, archiveAck, interrupt };
  }

  async function release(id: string) {
    const entry = owned.get(id);
    if (!entry) return;
    const { child, round, tree, directory } = entry;
    try {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const signal = AbortSignal.timeout(3000);
        const receipt = await request(directory, 'release.sock', { tree, role: round.role, occupancyGeneration: round.occupancyGeneration }, signal);
        if (receipt !== 'ok') throw Error('Native release returned no confirmation');
        await exited(child);
      }
    } catch (error) {
      // Terminate the verified child before its owning proxy if startup/control failed.
      const pids = [entry.identity?.agent?.pid, entry.identity?.proxy.pid]
        .filter((pid): pid is number => pid !== undefined && pid !== child.pid);
      for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch (reason) {
        if ((reason as NodeJS.ErrnoException).code !== 'ESRCH') throw reason;
      }
      child.kill('SIGKILL');
      await exited(child);
      throw error;
    } finally { owned.delete(id); }
  }

  return { treeRef, spawnTree, release, async close() {
    const results = await Promise.allSettled([...owned.keys()].map(release));
    try { await host.close(); } finally { await rm(sockets, { recursive: true, force: true }); }
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Native fixture cleanup failed');
    const processes = await readProcessSnapshot(build.root);
    const survivors = identities.flatMap(({ proxy, agent }) => [proxy, agent]).filter(identity =>
      identity && processes.has(identity.pid) && sameProcess(processes.get(identity.pid)!, identity));
    if (!survivors.length) return;
    for (const identity of survivors) if (identity) {
      try { process.kill(identity.pid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    throw Error('A native fixture process required forced cleanup after release');
  } };
}

export async function untilProgress<T>(read: () => Promise<T>, done: (reading: T) => boolean, signal: AbortSignal,
  waitOn?: { dir?: string; after?: Promise<unknown> }) {
  for (;;) {
    signal.throwIfAborted();
    const reading = await read();
    if (done(reading)) return reading;
    await new Promise<void>((resolve, reject) => {
      const doneOnce = (fn: () => void) => {
        watcher?.close();
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => doneOnce(() => reject(signal.reason));
      const watcher = waitOn?.dir ? watch(waitOn.dir, { persistent: false }, () => doneOnce(resolve)) : undefined;
      watcher?.on('error', () => doneOnce(resolve));
      signal.addEventListener('abort', onAbort, { once: true });
      if (waitOn?.after) void waitOn.after.then(() => doneOnce(resolve), () => doneOnce(resolve));
      if (signal.aborted) onAbort();
    });
  }
}
