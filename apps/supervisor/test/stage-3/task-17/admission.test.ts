import { it, expect } from 'vitest';
import { mkdtemp, mkdir, rm, appendFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { peerExecutor } from '../../../src/peer-executor.js';
import { originalRound } from './fixture.js';

it('registers one launch before acknowledgement and keeps the original input across concurrent replay and reconnect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-peer-'));
  const { frame, link, context } = originalRound();
  const cwd = join(root, 'work');
  const admitted = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>();
  const connection = new AbortController();
  let starts = 0, consumption = 0;
  try {
    await mkdir(cwd);
    const executor = peerExecutor(root, link.execution, async (f, _context, signal, report) => {
      starts++;
      await admitted.promise;
      signal.throwIfAborted();
      await report('consume', f.launch.permit);
      await appendFile(join(cwd, 'inputs'), JSON.stringify(f.inputs) + '\n');
      sent.resolve();
    });
    const callback = async () => { consumption++; return 'consumed'; };
    const open = () => executor.open(link, frame, context, connection.signal, callback);
    const [one, duplicate] = await Promise.all([open(), open()]);
    expect([one, duplicate]).toEqual(Array(2).fill({ state: 'accepted', launch: frame.launch }));
    expect(executor.pending()).toEqual([frame.launch.tree.launchId]);
    expect(consumption).toBe(0);
    expect(await executor.lookup(link, frame.launch)).toEqual(one);
    admitted.resolve();
    await sent.promise;
    const next = { ...link, connectionGeneration: link.connectionGeneration + 1 };
    await expect(executor.open(next, frame, context, connection.signal, callback)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await executor.lookup(next, frame.launch)).toEqual(one);
    expect(starts).toBe(1);
    expect(consumption).toBe(1);
    expect((await readFile(join(cwd, 'inputs'), 'utf8')).trim().split('\n')).toHaveLength(1);
    expect(await readdir(root)).toEqual(expect.arrayContaining(['work', 'peer-launches']));
    expect((await readdir(root)).some(name => name.includes('company'))).toBe(false);
    const restarted = peerExecutor(root, link.execution, async () => { throw Error('Unexpected relaunch'); });
    expect(await restarted.lookup(next, frame.launch)).toEqual(one);
  } finally { admitted.resolve(); connection.abort(); await rm(root, { recursive: true, force: true }); }
});

it.each(['release', 'disconnect', 'failure', 'startup deadline'])('releases an unspent queued launch on %s', async cause => {
  const root = await mkdtemp(join(tmpdir(), 'rd-peer-'));
  const { frame, context, link } = originalRound();
  const connection = new AbortController(), failed = Promise.withResolvers<void>(), idle = Promise.withResolvers<void>();
  let occupied = 0;
  try {
    const executor = peerExecutor(root, link.execution, async (_f, _c, signal) => {
      occupied++;
      try {
        if (cause === 'release' || cause === 'disconnect') await once(signal, 'abort');
        if (cause === 'startup deadline') throw new DOMException('Startup deadline', 'TimeoutError');
        throw Error('Interrupted before input');
      } finally { occupied--; idle.resolve(); }
    });
    await executor.open(link, frame, context, connection.signal, async method => {
      if (method === 'failed') failed.resolve();
    });
    const seat = { ...frame.launch.permit.binding.round, execution: link.execution, trees: [frame.launch.tree] };
    if (cause === 'release') await executor.release(link, seat, async () => {});
    else if (cause === 'disconnect') connection.abort();
    await idle.promise;
    if (cause !== 'disconnect') await failed.promise;
    await executor.release(link, seat, async () => {});
    expect(occupied).toBe(0);
    expect(executor.pending()).toEqual([]);
    expect(await executor.lookup(link, frame.launch)).toMatchObject({ state: 'rejected', rejection: { dispatch: 'notSent' } });
  } finally { connection.abort(); await rm(root, { recursive: true, force: true }); }
});
