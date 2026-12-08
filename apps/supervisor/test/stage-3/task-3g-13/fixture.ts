import type { DatabaseSync } from 'node:sqlite';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { worldTransactions } from '@rawdesk/sqlite-store/writer';

export type Writer = ReturnType<typeof worldTransactions>;
export type Transaction = Parameters<Parameters<Writer['commit']>[2]>[0];
export const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
export const local = await load('apps/engine/test/stage-2/task-4/fixture.ts');
const [{ prepareRoleSession, settingsFor }, { prepareMailWake }, { prepareDispatch }] = await Promise.all([
  'apps/engine/src/execution/role-input.ts', 'apps/engine/src/execution/wake.ts', 'apps/engine/src/execution/dispatch.ts',
].map(load));

export function rows(db: DatabaseSync, domain: string) {
  return db.prepare('SELECT value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence,id').all(domain)
    .map(row => JSON.parse(String(row.value_json)));
}

export function prepareLocal(f: { db: DatabaseSync; budget: unknown; write<T>(fn: (tx: Transaction) => T): T },
  role: RoundRef['role'], id: string, credentials: string[] = []) {
  const { account, business, host, repo } = local;
  return f.write(tx => {
    const input = settingsFor(tx, role, { scope: business('a'), workspace: repo });
    const seat = prepareRoleSession(f.db, tx, role, input, account, { hotReload: true });
    const round = { role, sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration, attemptId: id, roundId: id };
    const tree = { launchId: seat.sessionId, treeId: seat.sessionId, treeGeneration: 1 };
    const intent = prepareMailWake(f.db, tx, f.budget, { round, tree, roleInput: input, workspace: repo, credentialRefs: credentials,
      estimate: { intentId: 'open/' + id, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', sourceRef: 'quoted', observedAtMs: 100 } } });
    const dispatch = prepareDispatch(tx, intent, { local: host, peer: host, engineLaunchId: 'prior-engine', connectionGeneration: 1 }, 'fixture');
    return { ...dispatch, intent };
  });
}
