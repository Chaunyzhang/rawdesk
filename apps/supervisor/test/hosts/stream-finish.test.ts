import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { originalRound } from '../stage-3/task-17/fixture.js';
import { peerStreams } from '../../src/peer-streams.js';

it('performs the final drain after an in-flight background seal loses its reply', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-finish20-'));
  const stop = new AbortController();
  const { frame: { launch }, link } = originalRound(), { tree } = launch;
  const sockets = socketDirectory({ instanceRoot: root, instanceId: link.execution.instanceId });
  const treeSockets = join(sockets, tree.launchId);
  const first = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let calls = 0, final = 0;
  const seal = createServer(socket => {
    createInterface({ input: socket }).once('line', async line => {
      const { finish } = JSON.parse(line);
      if (!calls++) { first.resolve(); await release.promise; socket.end(); return; }
      if (finish) final++;
      socket.end(JSON.stringify({ tree, positions: [], segments: [], gaps: [] }));
    });
  });
  const mcp = createServer(socket => { socket.write(String(link.connectionGeneration + 1) + '\n'); socket.resume(); });
  try {
    await mkdir(treeSockets, { recursive: true });
    await Promise.all([once(seal.listen(localIpcPath(treeSockets, 'seal.sock')), 'listening'), once(mcp.listen(localIpcPath(treeSockets, 'm-archive.sock')), 'listening')]);
    const folder = join(root, 'trees', tree.launchId, 'spool');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'position.json'), JSON.stringify({ tree, next: 1 }));
    const streams = peerStreams(root, treeSockets, launch, link, stop.signal, vi.fn());
    await first.promise;
    const completed = streams.finish();
    release.resolve();
    await completed;
    expect(final).toBe(1);
  } finally {
    release.resolve(); stop.abort();
    await Promise.all([mcp, seal].map(s => new Promise<void>(done => s.close(() => done()))));
    await rm(sockets, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
