import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { startCollection } from '../../src/runtime/final-collection.js';
import { mailEvidence } from '../../src/memory/mail-evidence.js';
import { readPendingChanges, readPendingWatermark, resolvePendingChange } from '../../src/memory/consume-final.js';
import type { FinalReaders } from '../../src/runtime/final-reader.js';
import { worldFile, type Start } from '../../src/runtime/writer-config.js';

export const A = { deviceId: 'device-a', instanceId: 'test-a', worldId: 'world-a' };
export const B = { deviceId: 'device-b', instanceId: 'test-b', worldId: 'world-b' };
export const editor = (world: WorldAddress) => ({ ...world, roleId: 'editor' });

const proofWorldSeeds = new Map<string, Buffer>();
function proofWorldSeedBytes(world: WorldAddress) {
  const key = JSON.stringify(world);
  const cached = proofWorldSeeds.get(key);
  if (cached) return cached;
  const seedDir = mkdtempSync(join(tmpdir(), 'rd-proof-world-seed-'));
  try {
    const seedPath = join(seedDir, 'seed.sqlite');
    const flatPath = join(seedDir, 'flat.sqlite');
    const workspace = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
    const source = { deviceId: world.deviceId, instanceId: world.instanceId };
    const owner = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const db = openWorldDatabase({ world, path: seedPath, testSkipFullfsync: true, testSkipSync: true });
    try {
      const seed = worldCommit(worldTransactions(db, world), world, owner);
      seed('fixture.organization', tx => tx.apply({ rows: [
        { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0, next: { version: 1,
          value: { office: workspace, roleIds: ['editor'], organization: { archived: false, values: { executionScope: { scope: 'world', worldId: world.worldId }, office: workspace } } } } },
        { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 0, next: { version: 1,
          value: { displayName: 'Editor', scope: 'world', organization: { archived: false, values: { displayName: 'Editor', executionScope: { scope: 'world', worldId: world.worldId } } } } } },
        { ref: { domain: 'occupancy.current', id: 'editor' }, expectedVersion: 0, next: { version: 1,
          value: { occupancyGeneration: 1 } } },
      ] }));
      db.prepare('VACUUM INTO ?').run(flatPath);
    } finally { db.close(); }
    const bytes = readFileSync(flatPath);
    proofWorldSeeds.set(key, bytes);
    return bytes;
  } finally { rmSync(seedDir, { recursive: true, force: true }); }
}

export function proofWorld(root: string, world: WorldAddress) {
  const instanceRoot = join(root, world.instanceId);
  mkdirSync(instanceRoot, { recursive: true });
  const { deviceId, instanceId } = world;
  const source = { deviceId, instanceId };
  const options = { launch: randomUUID(), instance: source, endpoint: { instanceId, instanceRoot } } as Start;
  const path = worldFile(options, world.worldId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, proofWorldSeedBytes(world));
  const db = openWorldDatabase({ world, path, testSkipFullfsync: true, testSkipSync: true });
  const transactions = worldTransactions(db, world);
  const owner = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
  const unexpected = () => { throw new Error('Unexpected collection source'); };
  const evidence: Parameters<typeof resolvePendingChange>[2] = { mail: mailEvidence(db, world.worldId), event: () => [],
    round: unexpected, owner: unexpected, approval: unexpected };
  const readers: FinalReaders = { worldReader: unexpected, finalReader: () => ({ async close() {}, async request(query: Parameters<ReturnType<FinalReaders['finalReader']>['request']>[0]) {
    if (query.kind === 'pendingWatermark') return { throughSequence: readPendingWatermark(db) };
    if (query.kind === 'pendingChanges') return readPendingChanges(db);
    if (query.kind === 'resolvePending') return resolvePendingChange(db, query.change, evidence);
    throw new Error('Unexpected collection query');
  } }), async closeFinalReaders() { return []; } };
  const collection = startCollection(readers, options, world, db, transactions);
  const commit = worldCommit(collection.writer, world, owner);
  return { world, db, owner, workspace, options, writer: collection.writer, collection, commit,
    async close() { try { await collection.close(); } finally { db.close(); } } };
}
