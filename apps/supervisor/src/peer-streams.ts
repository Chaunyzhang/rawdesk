import { createHash, randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { watchFile, unwatchFile } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { segmentArchiver, type ArchiveBinding, type ArchivedSegment } from '@rawdesk/artifact-store/raw-segments';
import { checkRemoteSegment, remoteReclaimThrough, type AuthenticatedExecutionLink } from '@rawdesk/contracts/devices/execution';
import type { RemoteArchiveACK, RemoteStreamSegment, StreamPosition } from '@rawdesk/contracts/tree';
import { localFailure, localIpcPath } from '@rawdesk/device-transport/local';
import type { PeerLaunch, PeerReport } from './peer-executor.js';
import type { PressureBoundary } from './control.js';
import { readRecord } from './inventory.js';
import { transient } from './runtime/engine-control.js';

export async function receiveSegment(root: string, link: AuthenticatedExecutionLink, segment: RemoteStreamSegment, bytes: Buffer,
  writer: (archived?: ArchivedSegment) => Promise<unknown>, signal: AbortSignal, archiver?: ReturnType<typeof segmentArchiver>) {
  const error = checkRemoteSegment(link, segment, segment, bytes);
  if (error) throw localFailure(error);
  const { stream, first, last } = segment;
  if (stream !== 'rawOutput' && stream !== 'mcpRequest') throw localFailure('PROTOCOL_UNSUPPORTED');
  signal.throwIfAborted();
  const binding = await writer() as ArchiveBinding;
  const archive = join(root, 'archive');
  await mkdir(archive, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(archive, '.receive-'));
  const compressor = archiver ?? segmentArchiver(archive);
  try {
    const sourceFile = join(temp, 'segment');
    await writeFile(sourceFile, bytes, { mode: 0o600, signal });
    const archived = await compressor.store({ ...binding, stream, first, last, sourceFile });
    signal.throwIfAborted();
    return await writer(archived) as RemoteArchiveACK;
  } finally {
    if (!archiver) await compressor.close();
    await rm(temp, { recursive: true, force: true });
  }
}

async function proxy(dir: string, name: string, request: object, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = createConnection({ path: localIpcPath(dir, name), signal });
  try {
    socket.end(JSON.stringify(request) + '\n');
    let result = '';
    for await (const chunk of socket) result += chunk.toString();
    return result;
  } finally { socket.destroy(); }
}

export function peerStreams(root: string, dir: string, launch: PeerLaunch, link: AuthenticatedExecutionLink, signal: AbortSignal,
  chunk: (segment: RemoteStreamSegment, bytes: Buffer, signal: AbortSignal) => Promise<unknown>, offline = false) {
  const { tree, permit } = launch;
  const origin = { execution: link.execution, tree, round: permit.binding.round };
  const header = () => ({ ...launch.header, requestId: randomUUID(), engineLaunchId: link.engineLaunchId,
    connectionGeneration: link.connectionGeneration });
  const spool = join(root, 'trees', tree.launchId, 'spool');
  const file = join(spool, 'position.json');
  type Cursor = { tree: PeerLaunch['tree']; remote_origin?: typeof origin; next: number; host_confirmed_through?: number };
  function matchesLive(cursor?: Cursor) {
    return cursor && equal(cursor.tree, tree) && (equal(cursor.remote_origin, origin) ||
      (cursor.remote_origin === undefined && cursor.host_confirmed_through === undefined));
  }
  async function send(stream: 'rawOutput' | 'mcpRequest', first: number, last: number, produced: number, previous: number, validBytes?: number) {
    const source = join(spool, stream === 'rawOutput' ? '' : 'mcp', first.toString(16).padStart(16, '0') + '.seg');
    const data = (await readFile(source, { signal })).subarray(0, validBytes);
    const h = header();
    const segment: RemoteStreamSegment = { kind: 'execution.segment', origin, stream, first, last, byteLength: data.length,
      digest: createHash('sha256').update(data).digest('hex'), header: { ...h, sender: h.receiver, receiver: h.sender } };
    const reply = await chunk(segment, data, signal) as RemoteArchiveACK;
    const result = remoteReclaimThrough(link, { origin, stream, producedThrough: produced, localThrough: produced, previousHostThrough: previous }, reply);
    if ('error' in result || !equal(reply.header, h)) throw localFailure('WRITE_CONFLICT');
    if (offline) return reply.contiguousThrough; // No process can durably accept a reclamation receipt.
    const accepted = await proxy(dir, 'seal.sock', { tree, header: h, hostAck: reply, seal: false }, signal);
    if (!accepted || !equal(JSON.parse(accepted).tree, tree)) throw localFailure('WRITE_CONFLICT');
    return reply.contiguousThrough;
  }

  async function drain(finish = false) {
    const boundary: PressureBoundary = JSON.parse(await proxy(dir, 'seal.sock', { tree, header: header(), seal: true, finish }, signal));
    const cursor = await readRecord<Cursor>(file);
    if (!equal(boundary.tree, tree) || !matchesLive(cursor)) throw localFailure('WRITE_CONFLICT');
    let through = cursor!.host_confirmed_through ?? 0;
    for (const range of boundary.segments) {
      if (range.last <= through) continue;
      through = await send('rawOutput', range.first, range.last, cursor!.next - 1, through, range.validBytes);
    }
    for (const consumer of ['archive', 'engine'] as const) {
      if (!boundary.positions.some(p => p.consumer === consumer && p.contiguousThrough < through)) continue;
      const position = { consumer, stream: 'rawOutput', contiguousThrough: through, gaps: [] };
      const result = await proxy(dir, consumer + '.sock', { kind: 'tree.ack', tree, header: header(), position }, signal);
      if (!result) throw localFailure('EFFECT_UNKNOWN');
    }
    return through >= cursor!.next - 1;
  }
  async function mcp() {
    // Spooling proxies create this cursor before serving the archive socket.
    const position = join(spool, 'mcp', 'position.json');
    const initial = await readRecord<Cursor>(position);
    if (!initial) return;
    if (!matchesLive(initial)) throw localFailure('ACCESS_DENIED');
    signal.throwIfAborted();
    const socket = createConnection({ path: localIpcPath(dir, 'm-archive.sock'), signal });
    const lines = createInterface({ input: socket });
    try {
      const iter = lines[Symbol.asyncIterator]();
      const generation = Number((await iter.next()).value);
      if (!Number.isSafeInteger(generation) || generation <= link.connectionGeneration) throw localFailure('ACCESS_DENIED');
      for await (const line of iter) {
        const sequence = Number(line);
        const cursor = await readRecord<Cursor>(position);
        if (!Number.isSafeInteger(sequence) || sequence < 1 || !cursor || !matchesLive(cursor)) throw localFailure('WRITE_CONFLICT');
        const through = await send('mcpRequest', sequence, sequence, Math.max(sequence, cursor.next - 1), cursor.host_confirmed_through ?? 0);
        if (through < sequence) throw localFailure('WRITE_CONFLICT');
        socket.write(JSON.stringify({ kind: 'tree.ack', tree, header: { ...header(), connectionGeneration: generation },
          position: { consumer: 'archive', stream: 'mcpRequest', contiguousThrough: sequence, gaps: [] } }) + '\n');
      }
      if (!signal.aborted) throw localFailure('HOST_OFFLINE');
    } finally { lines.close(); socket.destroy(); }
  }
  async function fromDisk() {
    for (const stream of ['rawOutput', 'mcpRequest'] as const) {
      const folder = stream === 'rawOutput' ? spool : join(spool, 'mcp');
      const cursor = await readRecord<Cursor>(join(folder, 'position.json'));
      if (!cursor) continue;
      if (!equal(cursor.tree, tree) || !equal(cursor.remote_origin, origin)) throw localFailure('ACCESS_DENIED');
      const files = (await readdir(folder)).filter(name => /^[a-f0-9]{16}\.seg$/.test(name)).sort();
      let through = cursor.host_confirmed_through ?? 0;
      const ranges: { first: number; last: number; validBytes: number }[] = [];
      let produced = cursor.next - 1;
      for (const name of files) {
        const first = parseInt(name, 16);
        const bytes = await readFile(join(folder, name), { signal });
        let offset = 0, last = first - 1, validBytes = 0;
        while (offset + 17 <= bytes.length) {
          const size = bytes.readUInt32LE(offset + 8), end = offset + 17 + size;
          const flags = bytes[offset + 12]!;
          const continuation = stream === 'mcpRequest' && (flags & 2) !== 0;
          const sequence = bytes.readBigInt64LE(offset);
          if (size > 65536 || flags > 3 || end > bytes.length ||
              (sequence !== BigInt(last + 1) && !(continuation && sequence === 0n)) ||
              bytes.readUInt32LE(offset + 13) !== crc32(bytes.subarray(offset + 17, end), crc32(bytes.subarray(offset, offset + 13)))) break;
          offset = end;
          if (!continuation) {
            last++;
            validBytes = end;
            if (stream === 'mcpRequest') break; // Each published file owns one request.
          }
        }
        if (validBytes) {
          produced = Math.max(produced, last);
          ranges.push({ first, last, validBytes });
        }
      }
      for (const { first, last, validBytes } of ranges) {
        if (last > through) through = await send(stream, first, last, produced, through, validBytes);
      }
    }
    return true;
  }
  if (offline) {
    let pending: Promise<boolean> | undefined;
    let retry: NodeJS.Timeout | undefined;
    const flush = () => pending ??= fromDisk().finally(() => { pending = undefined; });
    const retryTransfer = () => {
      void flush().catch(error => {
        if (!signal.aborted && transient(error)) retry = setTimeout(retryTransfer, 1000).unref();
      });
    };
    signal.throwIfAborted();
    signal.addEventListener('abort', () => clearTimeout(retry), { once: true });
    retryTransfer();
    return { flush, async finish() { throw localFailure('HOST_OFFLINE'); } };
  }
  let pending: Promise<boolean> | undefined;
  let changed = false;
  function flush() {
    changed = true;
    return pending ??= (async () => {
      let complete = false;
      while (changed && !signal.aborted) { changed = false; complete = await drain(); }
      return complete;
    })().finally(() => { pending = undefined; });
  }
  // Resume the same retained range after a transient writer failure, even if
  // quota pressure prevents another append from changing position.json.
  let retryRaw: NodeJS.Timeout | undefined, retryMcp: NodeJS.Timeout | undefined;
  const changedFile = () => {
    clearTimeout(retryRaw);
    void flush().catch(error => {
      clearTimeout(retryRaw);
      if (!signal.aborted && transient(error)) retryRaw = setTimeout(changedFile, 1000).unref();
    });
  };
  const attachMcp = () => {
    void mcp().catch(error => {
      if (!signal.aborted && transient(error)) retryMcp = setTimeout(attachMcp, 1000).unref();
    });
  };
  watchFile(file, { persistent: false, interval: 250 }, changedFile);
  signal.addEventListener('abort', () => {
    clearTimeout(retryRaw); clearTimeout(retryMcp); unwatchFile(file, changedFile);
  }, { once: true });
  changedFile();
  attachMcp();
  return { flush, async finish() {
    await pending?.catch(() => {});
    signal.throwIfAborted();
    if (!await drain(true)) throw localFailure('EFFECT_UNKNOWN');
    // Capture is now closed, but the driver or MCP reader can still be
    // acknowledging its final records. A lost reader leaves the spool intact.
    const stop = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    for (;;) {
      const boundary = JSON.parse(await proxy(dir, 'seal.sock', { tree, header: header(), seal: false }, stop)) as PressureBoundary;
      if (boundary.gaps.length || !equal(boundary.tree, tree)) throw localFailure('EFFECT_UNKNOWN');
      const folder = join(spool, 'mcp');
      const cursor = await readRecord<Cursor & { positions: StreamPosition[] }>(join(folder, 'position.json'));
      if (cursor && !equal(cursor.tree, tree)) throw localFailure('WRITE_CONFLICT');
      const complete = !cursor || (cursor.host_confirmed_through ?? 0) >= cursor.next - 1 &&
        cursor.positions.every(p => p.consumer === 'driverHost' || p.contiguousThrough >= cursor.next - 1) &&
        !(await readdir(folder)).some(name => name.endsWith('.seg'));
      if (!boundary.segments.length && complete) return;
      await delay(25, undefined, { signal: stop });
    }
  } };
}

// A native host without an SDK listener can leave committed outbox entries on
// disk. Replay stable report IDs in producer order; the driver owns its file.
export function replayCheckpoint(root: string, launch: PeerLaunch, request: import('@rawdesk/contracts/tree').TreeChallenge,
  report: PeerReport, signal: AbortSignal) {
  const path = join(root, 'trees', launch.tree.launchId, 'driver.json');
  type Entry = { id: string; order?: number; report: { kind: string; openRequestId?: string } };
  type Checkpoint = { tree: PeerLaunch['tree']; host?: { driverLaunchId: string };
    admission?: { requestId: string; digest: string; permit: PeerLaunch['permit'] }; reports: Entry[]; extraReports?: Entry[] };
  const seen = new Map<string, string>();
  let pending: Promise<void> | undefined;
  let changed = false;
  async function drain() {
    changed = true;
    return pending ??= (async () => {
      while (changed && !signal.aborted) {
        changed = false;
        const saved = await readRecord<Checkpoint>(path);
        if (!saved?.host || !equal(saved.tree, launch.tree) || !equal(saved.admission?.permit, launch.permit) ||
            saved.admission?.digest !== launch.parameterDigest || saved.admission.requestId !== launch.header.requestId)
          throw localFailure('WRITE_CONFLICT');
        const entries = [...saved.reports, ...saved.extraReports ?? []].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        for (const entry of entries) {
          signal.throwIfAborted();
          const id = entry.report.kind === 'driver.roundOpenedV2' && entry.report.openRequestId === entry.id
            ? JSON.stringify([entry.report.kind, entry.id]) : entry.id;
          const digest = JSON.stringify(entry.report);
          if (seen.get(id) === digest) continue;
          const header = { ...request.header, requestId: id, sender: request.header.receiver, receiver: request.header.sender };
          await report('retainedReport', { challenge: request.challenge, driverLaunchId: saved.host.driverLaunchId,
            report: { ...entry.report, header } });
          seen.set(id, digest);
        }
      }
    })().finally(() => { pending = undefined; });
  }
  let retry: NodeJS.Timeout | undefined;
  function retryAfter(error: unknown) {
    clearTimeout(retry);
    if (!signal.aborted && transient(error)) retry = setTimeout(update, 1000).unref();
  }
  function update() {
    clearTimeout(retry);
    void drain().catch(retryAfter);
  }
  signal.throwIfAborted();
  watchFile(path, { persistent: false, interval: 250 }, update);
  signal.addEventListener('abort', () => { clearTimeout(retry); unwatchFile(path, update); }, { once: true });
  return drain().catch(error => { retryAfter(error); throw error; });
}
