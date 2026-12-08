// One engine collection process on an existing world file. It starts the collection the way the world writer does,
// then either finishes, or is killed before the deletion transaction runs, inside it before COMMIT, or right after COMMIT.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';

// The world file, its address, where to stop, and a fresh instance directory the caller removes.
const [path, worldJson, stop, root] = process.argv.slice(2);
const built = path => import(new URL('../../../../' + path, import.meta.url).href);
const [{ openWorldDatabase }, { worldTransactions }, { startCollection }, consume, { mailEvidence }] = await Promise.all([
  'packages/sqlite-store/target/src/world-db.js', 'packages/sqlite-store/target/src/writer.js',
  'apps/engine/target/src/runtime/final-collection.js', 'apps/engine/target/src/memory/consume-final.js',
  'apps/engine/target/src/memory/mail-evidence.js',
].map(built));

const world = JSON.parse(worldJson);
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const kill = () => process.kill(process.pid, 'SIGKILL');
const db = openWorldDatabase({ path, world, testSkipFullfsync: true });
const writer = worldTransactions(db, world, undefined, { onTransactionTiming(timing) {
  if (stop === 'afterCommit' && timing.op === 'envelope.delete' && timing.committed) kill();
} });
const transactions = { commit(command, caller, run) {
  return writer.commit(command, caller, tx => {
    const receipt = run(tx);
    if (stop === 'beforeCommit' && command.method === 'envelope.delete') kill();
    return receipt;
  });
} };
const unexpected = () => { throw new Error('Unexpected collection source'); };
const evidence = { mail: mailEvidence(db, world.worldId), event: () => [], round: unexpected, owner: unexpected, approval: unexpected };
const readers = { worldReader: unexpected, async closeFinalReaders() { return []; }, finalReader: () => ({ async close() {},
  async request(query) {
    if (query.kind === 'pendingWatermark') return { throughSequence: consume.readPendingWatermark(db) };
    if (query.kind === 'pendingChanges') return consume.readPendingChanges(db);
    if (query.kind === 'resolvePending') return consume.resolvePendingChange(db, query.change, evidence);
    throw new Error('Unexpected collection query ' + query.kind);
  } }) };
mkdirSync(root, { recursive: true });
const collection = startCollection(readers, { launch: randomUUID(), instance: host, endpoint: { instanceId: host.instanceId, instanceRoot: root } },
  world, db, transactions);
collection.start();
if (stop === 'beforeDeletion') kill();
await new Promise(resolve => setImmediate(resolve));
await collection.close();
db.close();
