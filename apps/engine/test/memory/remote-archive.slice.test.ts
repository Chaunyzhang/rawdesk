import { tmpdir } from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { zstdDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { trustRef, reconnectWorldPeer } from '@rawdesk/privacy/device-trust';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { socketDirectory, localIpcPath } from '@rawdesk/device-transport/local';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import type { RemoteArchiveACK, RemoteStreamSegment } from '@rawdesk/contracts/tree';
import { archiveRemote } from '../../src/execution/peer-archive.js';
import { put } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';

// The driver peer owns output.sock/input-ack.sock. The guardian and driver must
// have different kernel PIDs, just as they do on a deployed executor.
const driverScript = `
const net = require('node:net'), { createInterface } = require('node:readline');
let input, output;
process.on('message', m => {
  if (m.open) {
    const { inputPath, outputPath, header, tree } = m;
    input = net.createConnection(inputPath);
    output = net.createConnection(outputPath);
    output.write(JSON.stringify({ kind:'tree.challenge', tree, header, challenge:'subscribe' }) + '\\n');
    createInterface({ input: output }).on('line', line => {
      const frame = JSON.parse(line);
      input.write(JSON.stringify({ kind:'tree.ack', header, tree,
        position:{ consumer:'driverHost', stream:'rawOutput', contiguousThrough:frame.sequence, gaps:[] } }) + '\\n');
      process.send({ sequence:frame.sequence, body:Buffer.from(frame.bytesBase64,'base64').toString() });
    });
    input.once('connect', () => process.send({ ready:true }));
  } else input.write(JSON.stringify(m) + '\\n');
});
`;

it('retains a disconnected original across a gap, failed commit and held chunk while its control socket responds', async () => {
  const supervisor = (module: string) => import(new URL('../../../supervisor/' + module + '.ts', import.meta.url).href);
  const [{ peerRoundRoute }, { peerStreams }, { inventoryKey, publishRecord }, { originalRound }, { identity, trust }] =
    await Promise.all(['src/peer-round-route', 'src/peer-streams', 'src/inventory', 'test/support/original-round',
      'test/support/lan-fixture'].map(supervisor));
  const root = mkdtempSync(join(tmpdir(), 'rd-s3-20-'));
  const worldRoot = join(root, 'world'), executorRoot = join(root, 'executor');
  mkdirSync(worldRoot); mkdirSync(executorRoot);
  const { frame: { launch }, link } = originalRound();
  const { tree, permit, header } = launch, { world, execution } = link, { round } = permit.binding;
  const worldEndpoint = { instanceRoot: worldRoot, instanceId: world.instanceId };
  const execEndpoint = { instanceRoot: executorRoot, instanceId: execution.instanceId };
  const sockets = socketDirectory(execEndpoint), dir = join(sockets, tree.launchId);
  mkdirSync(dir, { recursive: true });
  const spool = join(executorRoot, 'trees', tree.launchId, 'spool');
  const file = (n: number) => join(spool, n.toString(16).padStart(16, '0') + '.seg');
  const retained = () => readdirSync(spool).filter(name => name.endsWith('.seg')).sort().map(name => parseInt(name, 16));
  const a = identity(), b = identity();
  const owner: PeerIdentity = { address: header.sender, mode: 'world', worldId: world.worldId, fingerprint: a.fingerprint };
  const worker: PeerIdentity = { address: execution, mode: 'executor', allowedWorlds: [world], fingerprint: b.fingerprint };
  const db = openWorldDatabase({ path: join(worldRoot, 'world.sqlite'), world });
  const commit = worldCommit(worldTransactions(db, world), world,
    { principal: 'owner', source: header.sender, subjectId: 'owner', sourceGeneration: 1 });
  const stop = new AbortController(), { signal } = stop;
  let cleaning = false;
  async function ipc(name: string, request: object, cancellation = signal) {
    const socket = createConnection({ path: localIpcPath(dir, name), signal: cancellation });
    try {
      socket.end(JSON.stringify(request) + '\n');
      let reply = '';
      for await (const part of socket) reply += part.toString();
      return reply;
    } finally { socket.destroy(); }
  }
  let left!: ReturnType<typeof createLanNode>, right!: typeof left;
  type Request = Parameters<typeof left.request>;
  function route(node: typeof left) {
    return { live: node.live, request: (p: Request[0], g: number, k: Request[1], w: Request[2], s: AbortSignal) => node.request(p, k, w, undefined, s, g),
      chunk: (p: Request[0], g: number, w: Request[2], bytes: Buffer, s: AbortSignal) => node.request(p, 'chunk', w, bytes, s, g) };
  }
  const hostRoute = peerRoundRoute(worldEndpoint, worldRoot, () => route(left));
  const workerRoute = peerRoundRoute(execEndpoint, executorRoot, () => route(right));
  const guardian = createServer(socket => socket.end());
  let driver: ChildProcess | undefined, proxy: ChildProcess | undefined, agentPid: number | undefined;
  const entered = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
  let hold = false, fail = false;
  hostRoute.worldDispatch(async (_world: unknown, engine: string, value: any, cancelled: AbortSignal) => {
    expect(engine).toBe(link.engineLaunchId);
    const { peer, params } = value;
    if (hold && params.archived) { entered.resolve(); await unblock.promise; }
    cancelled.throwIfAborted();
    return commit('archive', tx => {
      const result = archiveRemote(tx, peer, params.segment, params.archived);
      if (fail && params.archived) throw Error('injected failure before SQLite COMMIT');
      return result;
    });
  }, header.sender, () => ({ engineLaunchId: link.engineLaunchId }));
  try {
    const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
    const { installApprovalPrograms, proxyName } = await supervisor('test/support/approval-programs');
    const bin = join(executorRoot, 'bin');
    mkdirSync(bin);
    installApprovalPrograms(checkout, bin);
    const identityProgram = join(bin, 'process-identity');
    const configFile = join(executorRoot, 'execution.json');
    writeFileSync(configFile, JSON.stringify({ treeUnconfirmedBytes: 1024 }));
    await once(guardian.listen(localIpcPath(sockets, 's.sock')), 'listening', { signal });
    driver = spawn(process.execPath, ['-e', driverScript], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    driver.once('exit', (code, sig) => {
      if (!cleaning) stop.abort(Error(`driver exited unexpectedly (code=${code ?? 'null'}, signal=${sig ?? 'null'})`));
    });
    const readyFile = join(dir, 'ready'), ready = Promise.withResolvers<void>();
    const observe = () => { if (existsSync(readyFile)) ready.resolve(); };
    watchFile(readyFile, { interval: 10 }, observe);
    try {
      proxy = spawn(join(bin, proxyName), [], { stdio: ['ignore', 'ignore', 'inherit'], env: {
        SystemRoot: process.env.SystemRoot,
        ...(process.platform === 'darwin' && { DYLD_INSERT_LIBRARIES: join(bin, 'boot-probe.dylib') }), RAWDESK_TREE_LAUNCH: JSON.stringify({ local: execution, header, tree, round, sockets: dir, spool,
          ownership: { route: 'remote', execution, world, tree }, supervisorPid: process.pid, hostPid: driver.pid, sharedHost: true,
          configFile, identityProgram, command: process.execPath, args: ['-e',
            "require('node:fs').writeFileSync('agent.pid', String(process.pid)); require('node:readline').createInterface({input:process.stdin}).on('line', s => {if (/^[123]$/.test(s)) console.log(s)})"],
          cwd: executorRoot, env: { SystemRoot: process.env.SystemRoot } }) } });
      await Promise.race([ready.promise, once(proxy, 'exit', { signal }).then(() => { throw Error('proxy exited before ready'); })]);
      proxy.once('exit', (code, sig) => {
        if (!cleaning) stop.abort(Error(`proxy exited unexpectedly (code=${code ?? 'null'}, signal=${sig ?? 'null'})`));
      });
    } finally { unwatchFile(readyFile, observe); }
    const connected = once(driver, 'message', { signal });
    driver.send({ open: true, inputPath: localIpcPath(dir, 'input-ack.sock'), outputPath: localIpcPath(dir, 'output.sock'), tree, header });
    await connected;
    const hostOps = hostRoute.options({ address: header.sender, mode: 'world', kind: 'test' }).remote!;
    const workerOps = workerRoute.options({ address: execution, mode: 'executor', kind: 'test' }).remote!;
    right = createLanNode(worker, b, trust(owner, workerOps));
    left = createLanNode(owner, a, trust(worker, hostOps), () => {
      const [client, server] = duplexPair(); right.acceptStream(server); return client;
    });
    let generation = header.connectionGeneration;
    await left.connect('wss://127.0.0.1', worker, generation);
    commit('fixture.consumed', tx => {
      put(tx, trustRef(execution), { peer: worker, connectionGeneration: generation, paired: true, decisionId: 'paired' });
      put(tx, { domain: 'execution.remoteLaunch', id: round.attemptId }, launch);
      put(tx, { domain: 'occupancy.attempt', id: round.attemptId }, { binding: permit.binding, tree, state: 'inRound', inputState: 'consumed' });
      put(tx, { domain: 'budget.reservation', id: permit.intentId }, { permit, state: 'reserved' });
      put(tx, { domain: 'budget.permitUse', id: permit.permitId }, { permitId: permit.permitId, intentId: permit.intentId, attemptId: round.attemptId, consumptionId: permit.consumptionId });
    });
    await publishRecord(join(executorRoot, 'peer-launches', inventoryKey([tree.launchId]) + '.json'), { launch, phase: 'opened' });
    const h = () => ({ ...header, connectionGeneration: generation, requestId: randomUUID() });
    async function produce(n: number) {
      const output = once(driver!, 'message', { signal });
      driver!.send({ kind: 'tree.stdin', tree, header, continued: false, bytesBase64: Buffer.from(n + '\n').toString('base64') });
      expect((await output)[0]).toEqual({ sequence: n, body: n + '\n' });
      const boundary = JSON.parse(await ipc('seal.sock', { tree, header: h(), seal: true }));
      expect(boundary.segments.at(-1)).toEqual({ first: n, last: n });
      for (const consumer of ['engine', 'archive']) {
        const position = { consumer, stream: 'rawOutput', contiguousThrough: n, gaps: [] };
        expect(JSON.parse(await ipc(consumer + '.sock', { kind: 'tree.ack', header: h(), tree, position })).position).toEqual(position);
      }
    }
    function chunk(segment: RemoteStreamSegment, data: Buffer, cancel: AbortSignal) {
      return right.request(owner, 'chunk', { protocolMajor: 1, commandId: segment.header.requestId, method: segment.kind,
        target: world, params: { segment } }, data, cancel, generation) as Promise<RemoteArchiveACK>;
    }
    async function deliver(n: number) {
      const data = readFileSync(file(n));
      const segment: RemoteStreamSegment = { kind: 'execution.segment', header: { ...h(), sender: execution, receiver: header.sender },
        origin: { round, tree, execution }, stream: 'rawOutput', first: n, last: n, byteLength: data.length,
        digest: createHash('sha256').update(data).digest('hex') };
      const ack = await chunk(segment, data, signal);
      expect(ack.header).toEqual({ ...segment.header, sender: header.sender, receiver: execution });
      expect(JSON.parse(await ipc('seal.sock', { tree, header: ack.header, hostAck: ack, seal: false })).tree).toEqual(tree);
      return ack;
    }
    await produce(1);
    agentPid = Number(readFileSync(join(executorRoot, 'agent.pid'), 'utf8'));
    const ackHeader = h();
    expect(await ipc('seal.sock', { tree, header: ackHeader, seal: false, hostAck: { kind: 'execution.archiveAck',
      header: ackHeader, origin: { round, tree, execution }, stream: 'mcpRequest', contiguousThrough: 1, gaps: [], commitSequence: 1 } })).toBe('');
    expect((await deliver(1)).contiguousThrough).toBe(1);
    expect(retained()).toEqual([]);
    await produce(2);
    left.disconnect(worker);
    await produce(3);
    expect(retained()).toEqual([2, 3]);
    const checkpoint = JSON.parse(readFileSync(join(spool, 'position.json'), 'utf8'));
    expect(checkpoint.positions.find((p: { consumer: string }) => p.consumer === 'archive').contiguousThrough).toBe(1);
    expect(checkpoint.local_archive_through).toBe(3);
    await left.connect('wss://127.0.0.1', worker, ++generation);
    commit('reconnect', tx => tx.apply(reconnectWorldPeer(tx, { peer: worker, connectionGeneration: generation }, world)));
    expect(Number(await ipc('register.sock', { tree, header: h() }))).toBe(driver.pid);
    expect(await deliver(3)).toMatchObject({ contiguousThrough: 1, gaps: [{ first: 2, last: 2 }] });
    fail = true;
    await expect(deliver(2)).rejects.toBeDefined();
    expect(retained()).toEqual([2, 3]);
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='artifacts.remoteSegment'").get()?.n).toBe(2);
    fail = false; hold = true;
    const streams = peerStreams(executorRoot, dir, launch, { ...link, connectionGeneration: generation,
      commandVersions: { 'execution.segment': 1, 'execution.archiveAck': 1 } }, signal, chunk);
    const completing = streams.flush();
    await entered.promise;
    const control = await left.request(worker, 'command', { protocolMajor: 1, commandId: randomUUID(), method: 'execution.control',
      target: execution, params: { engineLaunchId: link.engineLaunchId, action: 'interrupt', tree, round, requestId: 'while-uploading' } }, undefined, signal, generation);
    expect(control).toMatchObject({ receipt: { outcome: 'osAcknowledged', round, tree, header: { requestId: 'while-uploading' } } });
    expect(retained()).toEqual([2, 3]);
    unblock.resolve();
    await completing;
    expect(retained()).toEqual([]);
    expect(JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='artifacts.remoteArchive'").get()?.value_json)))
      .toMatchObject({ contiguousThrough: 3, gaps: [] });
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='artifacts.remoteSegment'").get()?.n).toBe(3);
    const files = db.prepare("SELECT value_json->>'$.file' AS file FROM current_rows WHERE domain='artifacts.remoteSegment' ORDER BY value_json->>'$.first'").all();
    expect(files.map(row => zstdDecompressSync(readFileSync(join(worldRoot, 'archive', String(row.file)))).subarray(17).toString()))
      .toEqual(['1\n', '2\n', '3\n']);
    expect(Number(readFileSync(join(executorRoot, 'agent.pid'), 'utf8'))).toBe(agentPid);
    const endpoint = createConnection({ path: localIpcPath(dir, 'm-url.sock'), signal });
    let address = '';
    try { for await (const part of endpoint) address += part.toString(); }
    finally { endpoint.destroy(); }
    const url = new URL(address.trim());
    const mcp = createConnection({ path: localIpcPath(dir, 'm-remote.sock'), signal });
    const lines = createInterface({ input: mcp });
    try {
      const replies = lines[Symbol.asyncIterator]();
      const greeting = JSON.parse(String((await replies.next()).value));
      expect(greeting).toMatchObject({ engineLaunchId: link.engineLaunchId, drain: true });
      const response = fetch(url, { method: 'POST', body: 'original-call', signal });
      const req = JSON.parse(String((await replies.next()).value));
      expect(Buffer.from(req.bytesBase64, 'base64').toString()).toContain('original-call');
      const header = { ...req.header, sender: req.header.receiver, receiver: req.header.sender };
      expect(header.connectionGeneration).toBe(greeting.generation);
      mcp.write(JSON.stringify({ kind: 'tree.mcpReply', tree, header, sequence: req.sequence, commandId: req.commandId,
        bytesBase64: Buffer.from('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok').toString('base64') }) + '\n');
      expect(await (await response).text()).toBe('ok');
      await streams.finish();
      expect(existsSync(join(spool, 'mcp'))).toBe(false);
      expect(db.prepare("SELECT id FROM current_rows WHERE domain='artifacts.remoteArchive' AND value_json->>'$.stream'='mcpRequest'").get()).toBeUndefined();
    } finally { lines.close(); mcp.destroy(); }
  } finally {
    cleaning = true;
    unblock.resolve();
    if (proxy?.pid && proxy.exitCode === null && !proxy.signalCode) {
      const exit = once(proxy, 'exit');
      const releaseCancel = new AbortController();
      const releaseFallback = setTimeout(() => releaseCancel.abort(), 2000).unref(); // test-rules: allow 收尾兜底：释放树代理超时后转强杀
      const released = await ipc('release.sock', { tree, role: round.role, occupancyGeneration: round.occupancyGeneration },
        releaseCancel.signal).catch(() => '').finally(() => clearTimeout(releaseFallback));
      if (released !== 'ok') {
        const pidFile = join(executorRoot, 'agent.pid');
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, 'utf8'));
          try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        }
        proxy.kill('SIGKILL');
      }
      await exit;
    }
    stop.abort();
    if (driver?.pid && driver.exitCode === null && !driver.signalCode) {
      const exit = once(driver, 'exit'); driver.kill(); await exit;
    }
    await left?.close(); await right?.close(); await workerRoute.close(); await hostRoute.close();
    await new Promise<void>(resolve => guardian.close(() => resolve()));
    db.close(); rmSync(sockets, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 25_000);
