import { expect, it, vi } from 'vitest';
import { InboxPages } from '../../src/ui/features/desk/inbox-pages.js';

const target = { worldId: 'world', instanceId: 'test', deviceId: 'dev' };
const page = (id: string, watermark = 4, nextCursor?: string) => ({
  rows: [id], position: { target, watermark, complete: !nextCursor, connectionGeneration: 1,
    snapshotId: id, filter: {}, ...(nextCursor && { nextCursor }) },
});

it('authorizes the first page before reusing a complete inbox and invalidates on changes and revoked access', async () => {
  const pages = new InboxPages<string>();
  let n = 4;
  const read = vi.fn(async (cursor?: string) => cursor ? page('tail', n) : page('head', n, 'next'));
  expect(await pages.read(target, read)).toEqual(['head', 'tail']);
  expect(await pages.read(target, read)).toEqual(['head', 'tail']);
  expect(read).toHaveBeenCalledTimes(3);
  n++;
  await pages.read(target, read);
  expect(read).toHaveBeenCalledTimes(5);
  expect(await pages.read(target, async () => 'denied')).toEqual([]);
  await pages.read(target, read);
  expect(read).toHaveBeenCalledTimes(7);
});

it('never caches a partial, mismatched or looping page sequence', async () => {
  const pages = new InboxPages<string>();
  for (const tail of [undefined, page('old', 3), page('again', 4, 'cursor')]) {
    expect(await pages.read(target, async cursor => cursor ? tail : page('head', 4, 'cursor'))).toBeUndefined();
  }
  expect(await pages.read(target, async cursor => cursor ? page('tail') : page('head', 4, 'cursor'))).toEqual(['head', 'tail']);
});
