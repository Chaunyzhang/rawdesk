import { createRequire, findPackageJSON } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { workerData } from 'node:worker_threads';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { consumeManagedAction, type LiveManagedAction } from '../src/managed-action.js';
import type { AuthenticatedCaller, TransactionPort } from '../src/ports.js';

// The engine installs both packages. Keep the test's SQLite dependency on that side
// of the package boundary, the same as the Task-10 owner proof.
const engine = createRequire(resolve(dirname(findPackageJSON('./', import.meta.url)!), '../../apps/engine/package.json'));
type Database = { world: WorldAddress; path: string; testSkipFullfsync?: boolean };
type Options = Database & { caller: AuthenticatedCaller; live: LiveManagedAction; nowMs: number };
type Command = Parameters<typeof consumeManagedAction>[1];
type Reply = ReturnType<typeof consumeManagedAction>;
export const { openWorldDatabase, startWorldThread, serveWorldThread } = engine('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase(options: Database): DatabaseSync;
  startWorldThread(entry: URL, options: Options): { request(command: Command): Promise<Reply>; close(): Promise<void> };
  serveWorldThread(handle: (command: Command) => Reply, close: () => void): void;
};
export const { worldTransactions } = engine('@rawdesk/sqlite-store/writer') as {
  worldTransactions(db: DatabaseSync, world: WorldAddress): TransactionPort;
};

if (workerData?.live) {
  const options: Options = workerData;
  const db = openWorldDatabase(options);
  const writer = worldTransactions(db, options.world);
  serveWorldThread(command => consumeManagedAction(writer, command, options.caller,
    (_tx, id) => id === options.live.binding.actionId ? options.live : undefined, () => options.nowMs), () => db.close());
}
