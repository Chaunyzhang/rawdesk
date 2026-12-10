import { expect, it } from 'vitest';
import { inspectPeerMail, reconcilePeerMail } from '../../../src/peer-inbox.js';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { TransactionPort } from '../../../src/ports.js';
import type { PeerMailIndex } from '../../../src/peer-outbox.js';

const engine = createRequire(new URL('../../../../../apps/engine/package.json', import.meta.url));
const { openWorldDatabase } = engine('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase(options: { world: WorldAddress; path: string; testSkipFullfsync: boolean }): DatabaseSync };
const { worldTransactions } = engine('@rawdesk/sqlite-store/writer') as {
  worldTransactions(db: DatabaseSync, world: WorldAddress): TransactionPort };
const A = { deviceId: 'sender', instanceId: 'one', worldId: 'A' }, B = { deviceId: 'receiver', instanceId: 'two', worldId: 'B' };

it('records peer mail cancellation and rejects conflicting occurrences or sequence reuse', () => {
  const db = openWorldDatabase({ world: B, path: ':memory:', testSkipFullfsync: true });
  const writer = worldTransactions(db, B);
  const link = { source: A, target: B, sourceGeneration: 4, connectionGeneration: 2 };
  const mail = { source: A, target: B, sourceGeneration: 4, sourceSequence: 1, commandId: 'original', sourceCommitSequence: 3, paramsDigest: 'c'.repeat(64) };
  try {
    const unused = () => { throw Error('Unexpected outbox or receipt projection'); };
    const index: PeerMailIndex = { lastSent: unused, intent: unused, receivedPosition: unused,
      receivedCommand: () => undefined };
    expect(reconcilePeerMail(writer, B, index, link, mail)).toEqual({ cancelled: mail, connectionGeneration: 2 });
    expect(reconcilePeerMail(writer, B, index, link, mail)).toEqual({ cancelled: mail, connectionGeneration: 2 });
    expect(() => reconcilePeerMail(writer, B, index, link, { ...mail, commandId: 'other' })).toThrow('peer.sourceSequence');
    expect(() => reconcilePeerMail(writer, B, index, link, { ...mail, paramsDigest: 'd'.repeat(64) })).toThrow('peer.occurrence');
    writer.commit({ protocolMajor: 1, method: 'test.inspect', commandId: 'inspect', target: B, params: {} },
      { source: { deviceId: A.deviceId, instanceId: A.instanceId }, principal: 'role', subjectId: 'peer', sourceGeneration: 4 },
      tx => {
        expect(() => inspectPeerMail(tx, index, link, mail)).toThrow('peer.occurrence');
        expect(() => inspectPeerMail(tx, index, link, { ...mail, commandId: 'later' })).toThrow('peer.occurrence');
        return { commandId: 'inspect', status: 'applied', result: {}, commitSequence: tx.commitSequence };
      });
  } finally { db.close(); }
});
