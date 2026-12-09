import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { CodexResumeRefused } from '@rawdesk/driver-codex/app-server';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import { CheckpointFile } from '../../../src/checkpoint.js';
import type { EngineConnection } from '../../../src/engine-link.js';
import { openAttachedPipe } from '../../../src/reattach.js';
import { HostedSessions } from '../../../src/sessions.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

async function openWithError(error: Error) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-res1-sessions-'));
  const { seat, tree, open, permit } = setup('codex-mismatch', claudeDriverVersion);
  try {
    const store = await CheckpointFile.load(join(dir, 'checkpoint.json'), tree, 1, 'orig-thread');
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

it('maps CodexResumeRefused by reason even when error text is altered, and drops message-text fallback', async () => {
  await expect(openWithError(new CodexResumeRefused('sessionMismatch', 'raw:1', 'completely different wording')))
    .rejects.toThrow('Resume refused: sessionMismatch');

  await expect(openWithError(new Error('Codex resumed a different thread')))
    .rejects.toThrow('Codex resumed a different thread');
});

it('drains spooled output frames even if input-ack.sock closes early on stdin write failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-res1-pipe-'));
  const servers: Server[] = [];
  const { tree } = setup('early-exit', '1');
  try {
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
      createInterface({ input: socket }).once('line', () => {
        setTimeout(() => {
          socket.end(JSON.stringify(refusalFrame) + '\n');
        }, 25);
      });
    });
    const inputServer = createServer(socket => {
      createInterface({ input: socket }).once('line', () => {
        // Simulate peer shutting down input-ack.sock while output.sock is still streaming spool.
        socket.end();
      });
    });
    servers.push(outputServer, inputServer);
    await once(outputServer.listen(join(dir, 'output.sock')), 'listening');
    await once(inputServer.listen(join(dir, 'input-ack.sock')), 'listening');

    const pipe = await openAttachedPipe(dir, tree, id => header(id));
    await pipe.write({ kind: 'tree.stdin', tree, header: header('stdin'), continued: false, bytesBase64: Buffer.from('init\n').toString('base64') });
    const received: string[] = [];
    for await (const frame of pipe.output) {
      received.push(Buffer.from(frame.bytesBase64, 'base64').toString('utf8'));
    }
    expect(received).toEqual(['No conversation found with session ID: orig\n']);
    await pipe.detach();
  } finally {
    await Promise.all(servers.filter(s => s.listening).map(s => new Promise<void>(ok => s.close(() => ok()))));
    await rm(dir, { recursive: true, force: true });
  }
});
