import { connectWithSignal, localIpcPath, localSocket } from '@rawdesk/device-transport/local';
import { randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import type { ProcessMemory } from '@rawdesk/contracts/intervention';
import type { FrameHeader, TreeChallenge, TreeControlReceipt, TreeIdentityReport, TreeInterrupt, TreeStop } from '@rawdesk/contracts/tree';
import { getValidator } from '@rawdesk/contracts/tree/validate';
import { readProcessSamples } from '@rawdesk/process-platform/process-identity';
import type { InventoryEntry } from './inventory.js';

const identityValid = getValidator('#/definitions/TreeIdentityReport');
const receiptValid = getValidator('#/definitions/TreeControlReceipt');

export function replyHeader(request: FrameHeader): FrameHeader {
  return { ...request, sender: request.receiver, receiver: request.sender };
}

type Exchange = (request: TreeChallenge | TreeInterrupt | TreeStop) => Promise<unknown>;

async function withControlConnection<T>(controlSocket: string, run: (exchange: Exchange) => Promise<T>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const socket = connectWithSignal({ path: localSocket(controlSocket) }, signal);
  const lines = createInterface({ input: socket });
  const replies = lines[Symbol.asyncIterator]();
  try {
    return await run(async request => {
      socket.write(JSON.stringify(request) + '\n');
      const line = await replies.next();
      if (line.done) throw new Error('Proxy closed before control response');
      return JSON.parse(line.value);
    });
  } finally {
    lines.close();
    socket.destroy();
  }
}

async function readIdentity(exchange: Exchange, request: TreeChallenge) {
  const reply = await exchange(request);
  if (!identityValid(reply)) throw new Error('Invalid proxy identity response');
  const identity = reply as TreeIdentityReport;
  if (identity.challenge !== request.challenge || !isDeepStrictEqual(identity.header, replyHeader(request.header)) ||
      !isDeepStrictEqual(identity.tree, request.tree)) {
    throw new Error('Identity response does not match the challenge');
  }
  return identity;
}

export function challengeTree(controlSocket: string, request: TreeChallenge, signal?: AbortSignal): Promise<TreeIdentityReport> {
  return withControlConnection(controlSocket, exchange => readIdentity(exchange, request), signal);
}

export function stopTree(controlSocket: string, request: TreeStop) {
  return controlRound(controlSocket, request);
}

type ControlMark = (requestId: string, attemptId: string, stage: 'osReceiptMs' | 'commitQueuedMs' | 'committedMs', atMs: number) => void;

export function interruptTree(controlSocket: string, request: TreeInterrupt, mark?: ControlMark) {
  return controlRound(controlSocket, request, mark);
}

function controlRound(controlSocket: string, request: TreeInterrupt | TreeStop, mark?: ControlMark) {
  const started = performance.now();
  return withControlConnection(controlSocket, async exchange => {
    const reply = await exchange(request);
    if (!receiptValid(reply)) throw new Error('Invalid proxy control receipt');
    const receipt = reply as TreeControlReceipt;
    if (!isDeepStrictEqual(receipt.header, replyHeader(request.header)) ||
        !isDeepStrictEqual(receipt.tree, request.tree) || !isDeepStrictEqual(receipt.round, request.round)) {
      throw new Error('Control receipt does not match the original request');
    }
    const controlMs = performance.now() - started;
    const round = receipt.round;
    mark?.(receipt.header.requestId, round.attemptId, 'osReceiptMs', controlClockMs());
    try {
      const identity = await readIdentity(exchange, {
        kind: 'tree.challenge', tree: receipt.tree, challenge: randomUUID(),
        header: { ...request.header, requestId: randomUUID() },
      });
      if (!isDeepStrictEqual(identity.activeRound, round)) throw new Error('Original round no longer active');
      const positions = identity.positions.filter(position => position.stream === 'rawOutput');
      return { receipt, controlMs, awaitingVendor: { round, positions } };
    } catch (error) {
      // The OS receipt still stands if the subsequent sample is unavailable.
      return { receipt, controlMs, awaitingVendor: { round, positions: null, reason: String(error) } };
    }
  });
}

// The world writer resolves after its transaction commits. Measure this separately from the OS response.
export async function commitControlReceipt(receipt: TreeControlReceipt, commit: (receipt: TreeControlReceipt) => Promise<void>, mark?: ControlMark) {
  const started = performance.now();
  mark?.(receipt.header.requestId, receipt.round.attemptId, 'commitQueuedMs', controlClockMs());
  await commit(receipt);
  mark?.(receipt.header.requestId, receipt.round.attemptId, 'committedMs', controlClockMs());
  return { requestId: receipt.header.requestId, commitMs: performance.now() - started };
}

export async function sampleProcessMemory(versionRoot: string, pids: Record<ProcessMemory['process'], number | undefined>): Promise<ProcessMemory[]> {
  const samples = await readProcessSamples(versionRoot);
  const processes: ProcessMemory[] = [];
  for (const name of Object.keys(pids) as (keyof typeof pids)[]) {
    const pid = pids[name];
    if (pid !== undefined) processes.push({ process: name, pid, rssBytes: samples.get(pid)?.rssBytes ?? null });
  }
  return processes;
}

// Only published segments are counted. Collection can unlink a segment between
// listing and stat. Quota reservations for unfinished uploads are not segments.
async function retainedBytes(directory: string) {
  const names = await readdir(directory);
  let bytes = 0;
  for (const name of names) {
    if (!/^[0-9a-f]{16}\.seg$/.test(name)) continue;
    try {
      bytes += (await stat(join(directory, name))).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return bytes;
}

// Space planning samples the device once and shares that snapshot across its trees.
export async function controlReadings(spoolDirectory: string, entry: Pick<InventoryEntry, 'proxy' | 'agent'>,
  snapshot = readProcessSamples(process.cwd())) {
  const [raw, mcp, processes] = await Promise.all([
    retainedBytes(spoolDirectory),
    retainedBytes(join(spoolDirectory, 'mcp')).catch(error => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }),
    snapshot.catch(() => undefined),
  ]);
  const memory = (identity?: InventoryEntry['proxy']) => {
    if (!identity) return null;
    const sample = processes?.get(identity.pid);
    return { pid: identity.pid, rssBytes: sample?.startedAtUnixMicros === identity.startedAtUnixMicros ? sample.rssBytes : null };
  };
  return { proxy: memory(entry.proxy), cli: memory(entry.agent), supervisorPid: process.pid,
    supervisorRssBytes: processes?.get(process.pid)?.rssBytes ?? null, unconfirmedSegmentBytes: raw + mcp };
}

// The guardian samples its two authenticated endpoints. seal=false observes the
// production archive boundary without forcing a sync or advancing any consumer.
export interface PressureBoundary {
  tree: TreeChallenge['tree'];
  positions: TreeIdentityReport['positions'];
  gaps: { first: number; last: number }[];
  segments: { first: number; last: number; validBytes?: number }[];
  quotaBytes: number;
  pipeWait: { waits: number; resumes: number; stoppedUs: number | null; resumedUs: number | null; stoppedBytes: number | null };
}

export async function readPressureSample(directory: string, request: TreeChallenge) {
  const socket = createConnection(localIpcPath(directory, 'seal.sock'));
  try {
    socket.end(JSON.stringify({ tree: request.tree, header: request.header, seal: false }) + '\n');
    let data = '';
    for await (const chunk of socket) data += chunk.toString();
    const boundary: PressureBoundary = JSON.parse(data);
    if (!isDeepStrictEqual(boundary.tree, request.tree) || !boundary.pipeWait || !Number.isSafeInteger(boundary.quotaBytes))
      throw new Error('Pressure snapshot unavailable for this tree generation');
    const identity = await challengeTree(localIpcPath(directory, 'control.sock'), request);
    return { identity, boundary };
  } finally {
    socket.destroy();
  }
}
