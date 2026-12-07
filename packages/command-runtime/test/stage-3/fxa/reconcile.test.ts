import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcilePeerMail } from '../../../src/peer-inbox.js';
import { execute } from '../../../src/execute.js';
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

it('reserves the receive command key and sequence for a previous-version reader', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fxa-receipt-'));
  const open = () => openWorldDatabase({ world: B, path: join(root, 'world.sqlite'), testSkipFullfsync: true });
  let db = open();
  const writer = worldTransactions(db, B);
  const link = { source: A, target: B, sourceGeneration: 4, connectionGeneration: 2 };
  const mail = { source: A, target: B, sourceGeneration: 4, sourceSequence: 1, commandId: 'original', sourceCommitSequence: 3, paramsDigest: 'c'.repeat(64) };
  try {
    const unused = () => { throw Error('Unexpected outbox or receipt projection'); };
    const index: PeerMailIndex = { lastSent: unused, intent: unused, receivedPosition: unused,
      receivedCommand: () => undefined };
    expect(reconcilePeerMail(writer, B, index, link, mail)).toEqual({ cancelled: mail, connectionGeneration: 2 });
    expect(() => reconcilePeerMail(writer, B, index, link, { ...mail, commandId: 'other' })).toThrow('peer.sourceSequence');
    expect(() => reconcilePeerMail(writer, B, index, link, { ...mail, paramsDigest: 'd'.repeat(64) })).toThrow('peer.occurrence');
    // The old reader only knows the original receipt key. No cancellation-domain lookup.
    const caller = { source: { deviceId: A.deviceId, instanceId: A.instanceId }, principal: 'role' as const,
      subjectId: JSON.stringify(['devices.peerInbox', A.deviceId, A.instanceId, A.worldId]), sourceGeneration: 4 };
    db.close();
    db = open();
    const old = execute(worldTransactions(db, B), { protocolMajor: 1, method: 'devices.receiveMail', target: B, commandId: mail.commandId, params: { mail } }, caller,
      { decide() { throw Error('unexpected second delivery'); } });
    expect(old).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'commandId' } });
    expect(db.prepare("SELECT count(*) AS n FROM command_receipts WHERE command_id='original'").get()?.n).toBe(1);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
