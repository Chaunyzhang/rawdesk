import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { onWorldCommit, worldTransactions } from '@rawdesk/sqlite-store/writer';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { changeChannel, committedAreas, inventoryChanged, worldChanges } from '../../src/runtime/world-changes.js';

const world = { deviceId: 'mac', instanceId: 'test', worldId: 'one' };
const owner = { source: { deviceId: 'mac', instanceId: 'test' }, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };

it('publishes only durable mutations and never includes the stored content', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const read = snapshotReader(db);
    const writer = worldTransactions(db, world);
    const changes: unknown[] = [];
    onWorldCommit(db, () => { throw Error('subscriber disconnected'); });
    onWorldCommit(db, change => changes.push({ active: db.isTransaction, ...committedAreas(change) }));
    const commit = (id: string, domain: string, fail = false) =>
      writer.commit({ commandId: id, protocolMajor: 1, target: world, method: 'notifications.configure', params: {} }, owner, tx => {
        tx.apply({ rows: [{ ref: { domain, id: world.worldId }, expectedVersion: 0, next: { version: 1, value: { text: 'private' } } }] });
        if (fail) throw Error('rollback');
        return { status: 'applied', result: {}, commandId: id, commitSequence: tx.commitSequence };
      });
    expect(read({ head: true }).installed).toBe(false);
    expect(() => commit('rollback', 'notifications.settings', true)).toThrow('rollback');
    expect(changes).toEqual([]);
    expect(commit('a', 'notifications.settings').status).toBe('applied');
    writer.commit({ commandId: 'noop', protocolMajor: 1, target: world, method: 'noop', params: {} }, owner,
      tx => ({ status: 'applied', result: {}, commandId: 'noop', commitSequence: tx.commitSequence }));
    commit('b', 'organization.world');
    expect(changes).toEqual([
      { sequence: 1, active: false, areas: ['notifications'] },
      { sequence: 2, active: false, areas: ['all'] },
    ]);
    expect(read({ head: true })).toEqual({ installed: true, watermark: 2, rows: [], events: [] });
  } finally { db.close(); }
});

it('establishes an initial cursor, recovers from gaps and releases the idle listener on abort', async () => {
  const stop = new AbortController();
  const launch = randomUUID();
  const channel = changeChannel(launch, world.worldId);
  const source = { changed: stop.signal, read: async () => ({ installed: true, watermark: 5, rows: [], events: [] }) };
  const stream = worldChanges(source, launch, world.worldId, process.cwd(), stop.signal);
  try {
    expect((await stream.next()).value).toMatchObject({ commitSequence: 5, areas: ['snapshot'] });
    inventoryChanged({ kind: 'inventoryChanged', area: 'accounts' });
    expect((await stream.next()).value).toMatchObject({ afterSequence: 5, commitSequence: 5, areas: ['accounts'] });
    channel.postMessage({ sequence: 6, areas: ['notifications'] });
    expect((await stream.next()).value).toMatchObject({ afterSequence: 5, commitSequence: 6, areas: ['notifications'] });
    channel.postMessage({ sequence: 6, areas: ['status'] });
    channel.postMessage({ sequence: 8, areas: ['notifications'] });
    expect((await stream.next()).value).toMatchObject({ afterSequence: 6, commitSequence: 8, areas: ['all'] });
    const pending = stream.next();
    stop.abort();
    expect((await pending).done).toBe(true);
  } finally {
    stop.abort();
    channel.close();
    await stream.return(undefined);
  }
});
