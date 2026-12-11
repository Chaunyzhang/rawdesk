import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { CodexResumeRefused } from '@rawdesk/driver-codex/app-server';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import { CheckpointFile, reconcileResultUsage } from '../../src/checkpoint.js';
import type { EngineConnection } from '../../src/engine-link.js';
import { openAttachedPipe } from '../../src/reattach.js';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import { resultUsageSnapshot } from '@rawdesk/driver-claude/events';
import { HostedSessions } from '../../src/sessions.js';
import { device, header, setup } from '../sessions/fixtures.js';

async function openWithError(error: Error) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-res1-sessions-'));
  const { seat, tree, open, permit } = setup('codex-mismatch', claudeDriverVersion);
  try {
    const store = await CheckpointFile.load(join(dir, 'checkpoint.json'), tree, 1, 'orig-thread', { testSkipSync: true });
    let connection: EngineConnection = {
      local: device, peer: device, generation: 1, engineLaunchId: 'engine',
      async deliver() { return undefined; },
    };
    const hosts = new HostedSessions('driver', claudeDriverVersion, 'host-1');
    const endpoint = await hosts.bind(store, seat, 1, {
      engine: {
        driverLaunchId: 'host-1',
        owns: () => true,
        async handshake() { return {}; },
        disconnect() {},
        require() {},
        async replayRejected() {},
        async replayOpened() {},
      } as unknown as Parameters<HostedSessions['bind']>[3]['engine'],
      encoders: {},
      io: work => work(),
      async releaseAtSafePoint() {},
      async prepareOpen() { throw error; },
    }, {
      issuedOpen: async id => id === open.header.requestId ? { ...open, kind: 'driver.openRoundV2', originalRequestId: id } : undefined,
      consumePermit: vi.fn(async () => 'consumed' as const),
      execution: () => undefined,
    });
    const handoff = endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: header('connect'), challenge: 'c' });
    await handoff;
    void permit;
    return await endpoint.open(connection, open);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('maps CodexResumeRefused by reason even when error text is altered', async () => {
  await expect(openWithError(new CodexResumeRefused('sessionMismatch', 'raw:1', 'completely different wording')))
    .rejects.toThrow('Resume refused: sessionMismatch');
});

it('drains spooled output frames even if input-ack.sock closes early on stdin write failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-res1-pipe-'));
  let sockets: string | undefined;
  const servers: Server[] = [];
  const activeSockets = new Set<Socket>();
  const inputClosed = Promise.withResolvers<void>();
  const { tree } = setup('early-exit', '1');
  try {
    sockets = socketDirectory({ instanceRoot: dir, instanceId: 'res1-pipe' });
    const refusalFrame = {
      kind: 'tree.output',
      tree,
      header: header('out'),
      sequence: 1,
      stream: 'stderr',
      continued: false,
      bytesBase64: Buffer.from('No conversation found with session ID: orig\n').toString('base64'),
    };
    const outputServer = createServer(socket => {
      activeSockets.add(socket);
      socket.on('error', () => {});
      const reader = createInterface({ input: socket, crlfDelay: Infinity });
      socket.once('close', () => { activeSockets.delete(socket); reader.close(); });
      reader.once('line', () => {
        void inputClosed.promise.then(() => {
          if (!socket.destroyed && socket.writable) socket.end(JSON.stringify(refusalFrame) + '\n');
        });
      });
    });
    const inputServer = createServer(socket => {
      activeSockets.add(socket);
      socket.on('error', () => {});
      const reader = createInterface({ input: socket, crlfDelay: Infinity });
      socket.once('close', () => {
        activeSockets.delete(socket);
        reader.close();
        inputClosed.resolve();
      });
      reader.once('line', () => {
        // Simulate peer shutting down input-ack.sock while output.sock is still streaming spool.
        socket.end();
      });
    });
    servers.push(outputServer, inputServer);
    await once(outputServer.listen(localIpcPath(sockets, 'output.sock')), 'listening');
    await once(inputServer.listen(localIpcPath(sockets, 'input-ack.sock')), 'listening');

    const pipe = await openAttachedPipe(sockets, tree, id => header(id));
    await pipe.write({ kind: 'tree.stdin', tree, header: header('stdin'), continued: false, bytesBase64: Buffer.from('init\n').toString('base64') });
    const received: string[] = [];
    for await (const frame of pipe.output) {
      received.push(Buffer.from(frame.bytesBase64, 'base64').toString('utf8'));
    }
    expect(received).toEqual(['No conversation found with session ID: orig\n']);
    await pipe.detach();
  } finally {
    inputClosed.resolve();
    for (const socket of activeSockets) socket.destroy();
    await Promise.all(servers.filter(s => s.listening).map(s => new Promise<void>(ok => s.close(() => ok()))));
    if (sockets) await rm(sockets, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

it('does not reset previousResultUsage on resumed Claude queries so cumulative history is never double-billed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-res-usage-'));
  const { tree, round } = setup('claude-resume-usage', claudeDriverVersion);
  try {
    const resumed = await CheckpointFile.load(join(dir, 'resumed.json'), tree, 2, 'orig-vs', { testSkipSync: true });
    expect(resumed.snapshot().previousResultUsage).toBeUndefined();
    const target = { round, vendorSessionId: 'orig-vs', vendorConnectionGeneration: 2 };
    const snap1 = resultUsageSnapshot({
      type: 'result', subtype: 'success', uuid: 'r-1', session_id: 'orig-vs', is_error: false,
      result: 'done-1', duration_ms: 1, duration_api_ms: 1, num_turns: 2, total_cost_usd: 0.02,
      usage: {}, modelUsage: { 'claude-sonnet': { inputTokens: 170, outputTokens: 45, cacheReadInputTokens: 12, cacheCreationInputTokens: 6, webSearchRequests: 0, costUSD: 0.02 } },
      permission_denials: [], result_index: 1,
    } as never, target, { kind: 'reported', observedAtMs: 1, sourceRef: 'src/1' }, 1)!;
    let firstReadings: ReturnType<typeof reconcileResultUsage> = [];
    await resumed.update(state => {
      firstReadings = reconcileResultUsage(state, 'round/' + round.attemptId, snap1, modelUsageDifferences);
    });
    expect(firstReadings).toEqual([]);

    const snap2 = resultUsageSnapshot({
      type: 'result', subtype: 'success', uuid: 'r-2', session_id: 'orig-vs', is_error: false,
      result: 'done-2', duration_ms: 1, duration_api_ms: 1, num_turns: 3, total_cost_usd: 0.03,
      usage: {}, modelUsage: { 'claude-sonnet': { inputTokens: 210, outputTokens: 60, cacheReadInputTokens: 15, cacheCreationInputTokens: 8, webSearchRequests: 0, costUSD: 0.03 } },
      permission_denials: [], result_index: 2,
    } as never, target, { kind: 'reported', observedAtMs: 2, sourceRef: 'src/2' }, 2)!;
    let secondReadings: ReturnType<typeof reconcileResultUsage> = [];
    await resumed.update(state => {
      secondReadings = reconcileResultUsage(state, 'round/' + round.attemptId, snap2, modelUsageDifferences);
    });
    expect(secondReadings).toHaveLength(1);
    expect(secondReadings[0]!.tokens).toEqual({ input: 40, output: 15, cacheRead: 3, cacheCreation: 2 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
