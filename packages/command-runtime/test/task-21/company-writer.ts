import { createRequire, findPackageJSON } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { workerData } from 'node:worker_threads';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import { consumeManagedAction, type LiveManagedAction } from '../../src/managed-action.js';
import type { AuthenticatedCaller, TransactionPort } from '../../src/ports.js';

// The engine installs both packages. Keep the test's SQLite dependency on that side
// of the package boundary, the same as the Task-10 owner proof.
const engine = createRequire(resolve(dirname(findPackageJSON('./', import.meta.url)!), '../../apps/engine/package.json'));
type Database = { company: CompanyAddress; path: string };
type Options = Database & { caller: AuthenticatedCaller; live: LiveManagedAction; nowMs: number };
type Command = Parameters<typeof consumeManagedAction>[1];
type Reply = ReturnType<typeof consumeManagedAction>;
export const { openCompanyDatabase, startCompanyThread, serveCompanyThread } = engine('@rawdesk/sqlite-store/company-db') as {
  openCompanyDatabase(options: Database): DatabaseSync;
  startCompanyThread(entry: URL, options: Options): { request(command: Command): Promise<Reply>; close(): Promise<void> };
  serveCompanyThread(handle: (command: Command) => Reply, close: () => void): void;
};
export const { companyTransactions } = engine('@rawdesk/sqlite-store/writer') as {
  companyTransactions(db: DatabaseSync, company: CompanyAddress): TransactionPort;
};

if (workerData?.live) {
  const options: Options = workerData;
  const db = openCompanyDatabase(options);
  const writer = companyTransactions(db, options.company);
  serveCompanyThread(command => consumeManagedAction(writer, command, options.caller,
    (_tx, id) => id === options.live.binding.actionId ? options.live : undefined, () => options.nowMs), () => db.close());
}
