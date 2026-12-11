import { createRequire } from 'node:module';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { onTestFinished } from 'vitest';
import { getValidator } from '@rawdesk/contracts/accounting/validate';
import type { PublishedPriceTable, ReadAccountingParams } from '@rawdesk/contracts/accounting';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { AuthMode, RoundTerminal } from '@rawdesk/contracts/driver';
import type { BudgetLimit, LedgerScope, RoundRef, TokenUsage, UsageBasis } from '@rawdesk/contracts/round';
import { limitTarget, readBudget, readLedger, rowChange } from '@rawdesk/budget/limits';
import type { PricingHistory } from '@rawdesk/budget/prices';
import type { AccountBudgetState, ReservationInput } from '@rawdesk/budget/reserve';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { createBudgetPort, settleRound } from '../../src/admit-round.js';
import { admitWorkRound } from '../../src/assignment-commands.js';
import { execute } from '../../src/execute.js';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '../../src/owner-authorize.js';
import type { AuthenticatedCaller, TransactionPort, WriteTransaction } from '../../src/ports.js';
import { accountingReadDomains, pricingHandlers } from '../../src/pricing-commands.js';
import { executeAccountingLimit } from '../../src/pricing-ports.js';

const engine = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
const { openWorldDatabase, watermark } = engine('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase(options: { path: string; world: WorldAddress }): DatabaseSync;
  watermark(db: DatabaseSync): number;
};
const { worldTransactions } = engine('@rawdesk/sqlite-store/writer') as {
  worldTransactions(db: DatabaseSync, world: WorldAddress): TransactionPort;
};
export { watermark, worldTransactions };
export const device = { deviceId: 'host', instanceId: 'test' };
export const world = { ...device, worldId: 'studio' };
export const boss: AuthenticatedCaller = { source: device, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
export const editor: AuthenticatedCaller = { ...boss, principal: 'role', subjectId: 'catalog-editor' };
export const ordinary: AuthenticatedCaller = { ...boss };
export const scope = { scope: 'world', worldId: world.worldId } as const;
export const basis: UsageBasis = { kind: 'reported', sourceRef: 'frame-5', observedAtMs: 105 };
export const tokens: TokenUsage = { input: 2, output: 3, cacheRead: 2, cacheCreation: 1 };
export const comparable: PublishedPriceTable = { sourceRef: 'catalog', vendor: 'codex', currency: 'USD', version: 'listed',
  tokensPerUnit: 1_000_000, effectiveFromMs: 100, effectiveUntilMs: 110, models: [
    { model: 'A', rates: { input: 700_000, output: 100_000, cacheRead: 50_000, cacheCreation: 150_000 } },
    { model: 'B', rates: { input: 200_000, output: 1_600_000, cacheRead: 200_000, cacheCreation: 100_000 } },
  ] };
export const exact: PublishedPriceTable = { ...comparable, version: 'public', models: [
  { model: 'new', rates: { input: 500_000, output: 500_000, cacheRead: 0, cacheCreation: 0 } },
] };
export const global: LedgerScope = { kind: 'world', scopeId: world.worldId, currency: 'USD' };
export const business: LedgerScope = { kind: 'node', scopeId: 'books', currency: 'USD' };
const env = { target: world, protocolMajor: 1 };
const validSnapshot = getValidator('#/definitions/AccountingSnapshot');
const fixtureKeyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });

interface MemorySlot {
  db: DatabaseSync;
  rawClose: DatabaseSync['close'];
  rawPrepare: DatabaseSync['prepare'];
  rawExec: DatabaseSync['exec'];
  schemaCount: number;
  resetSql: string;
}

const memoryPool: MemorySlot[] = [];

export function borrowMemoryDb(targetWorld: WorldAddress): DatabaseSync {
  let slot = memoryPool.pop();
  while (slot) {
    const { db, rawPrepare, rawExec, schemaCount } = slot;
    let valid = db.isOpen && db.prepare === rawPrepare && db.exec === rawExec;
    if (valid) {
      try {
        if (db.isTransaction) rawExec.call(db, 'ROLLBACK');
        const perm = rawPrepare.call(db, 'SELECT count(*) AS c FROM sqlite_master').get() as { c: number } | undefined;
        valid = perm?.c === schemaCount;
        if (valid) {
          rawExec.call(db, slot.resetSql);
          rawPrepare.call(db, 'UPDATE world_state SET device_id=?, instance_id=?, world_id=?, commit_sequence=0 WHERE singleton=1')
            .run(targetWorld.deviceId, targetWorld.instanceId, targetWorld.worldId);
          break;
        }
      } catch {
        valid = false;
      }
    }
    try { if (slot.db.isOpen) slot.rawClose.call(slot.db); } catch {}
    slot = memoryPool.pop();
  }
  if (!slot) {
    const db = openWorldDatabase({ path: ':memory:', world: targetWorld });
    const rawPrepare = db.prepare;
    const rawExec = db.exec;
    const tables = (rawPrepare.call(db,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(row => row.name);
    const schemaCount = Number((rawPrepare.call(db, 'SELECT count(*) AS c FROM sqlite_master').get() as { c: number }).c);
    slot = {
      db,
      rawClose: db.close,
      rawPrepare,
      rawExec,
      schemaCount,
      resetSql: 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') + '\nCOMMIT;',
    };
  }
  const current = slot;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const { db, rawPrepare, rawExec, rawClose, schemaCount } = current;
    if (!db.isOpen || db.prepare !== rawPrepare || db.exec !== rawExec) {
      try { if (db.isOpen) rawClose.call(db); } catch {}
      return;
    }
    try {
      if (db.isTransaction) rawExec.call(db, 'ROLLBACK');
      const perm = rawPrepare.call(db, 'SELECT count(*) AS c FROM sqlite_master').get() as { c: number } | undefined;
      if (perm?.c !== schemaCount) {
        rawClose.call(db);
        return;
      }
      memoryPool.push(current);
    } catch {
      try { if (db.isOpen) rawClose.call(db); } catch {}
    }
  };
  Object.defineProperty(current.db, 'close', { configurable: true, writable: true, value: release });
  try { onTestFinished(release); } catch {}
  return current.db;
}

export function fixture() {
  const db = borrowMemoryDb(world);
  const writer = worldTransactions(db, world);
  const { privateKey, publicKey } = fixtureKeyPair;
  const control = { address: device, controlId: 'proof', publicKey };
  let n = 0;
  function write<T>(run: (tx: WriteTransaction) => T) {
    let value!: T;
    const commandId = 'tx/' + ++n;
    writer.commit({ ...env, method: 'fixture', params: {}, commandId }, boss, tx => {
      value = run(tx);
      return { commandId, status: 'applied', result: {}, commitSequence: tx.commitSequence };
    });
    return value;
  }
  write(tx => tx.apply({ rows: [
    rowChange('organization.world', world.worldId, 0, {
      world,
      organization: { archived: false, values: { executionScope: scope, relations: [] } },
    }),
    rowChange('organization.node', business.scopeId, 0, {
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: business.scopeId } } },
    }),
  ] }));
  const history: PricingHistory = (_tx, domain, id) => {
    const path = domain === 'budget.usage' ? '$.reading.consumptionId' : '$.consumptionId';
    const rows = id === undefined ? db.prepare('SELECT value_json FROM current_rows WHERE domain=?').all(domain) :
      db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND json_extract(value_json,?)=?').all(domain, path, id);
    return rows.map(r => JSON.parse(String(r.value_json)));
  };
  const budget = createBudgetPort();
  const handler = pricingHandlers(history, actor => actor === boss ? control : undefined)['pricing.publish'];
  const publish = (table: PublishedPriceTable, actor = boss, commandId = 'publish/' + ++n) =>
    execute(writer, { ...env, commandId, method: 'pricing.publish', params: { table } }, actor, handler);
  function register(configRef: string, authMode: AuthMode, driverId = 'codex') {
    return write(tx => {
      const decision = registerAccount(tx, { configRef, authMode, driverId, execution: device });
      tx.apply(decision.changes);
      return decision.result.accountRef;
    });
  }
  function seat(roleId: string, accountRef: string, office = false, windows: string[] = [], generation = 0, model = 'new') {
    const role = { ...world, roleId };
    const sessionId = 'session/' + roleId + '/' + generation;
    write(tx => tx.apply(assignOccupant(tx, role, {
      ...(office ? scope : { scope: 'node' as const, worldId: world.worldId, scopeId: 'books' }), execution: device, driverVersion: '1', accountConfigVersion: '1',
      accountRef, model, relationVersion: 1, ruleVersion: 0, grantVersion: 0, settingsVersion: '1', accountWindowIds: windows, sessionId,
    }, generation)));
    return (id: string): RoundRef => ({ role, occupancyGeneration: generation + 1, roundId: id, attemptId: id, sessionId });
  }
  function admit(round: RoundRef, estimate: Partial<Omit<ReservationInput, 'binding'>> = {}) {
    return write(tx => {
      const result = admitWorkRound(tx, budget, round, { intentId: 'wake/' + round.attemptId, basis, estimatedMicros: 11,
        windows: [], currency: 'USD', ...estimate });
      if ('paused' in result) throw Error('unexpected role pause');
      tx.apply(result.changes);
      return result;
    });
  }
  function finish(round: RoundRef, reading?: RoundTerminal['reading']) {
    const terminal: RoundTerminal = { header: { sender: device, receiver: device, connectionGeneration: 1, engineLaunchId: 'engine',
      protocolMajor: 1, requestId: 'close/' + round.attemptId }, kind: 'driver.terminal', sourceRef: 'close/' + round.attemptId,
      state: 'completed', activityVersion: 1, target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
      ...(reading && { reading }) };
    write(tx => tx.apply(settleRound(tx, budget, 'round/' + round.attemptId, terminal)));
  }
  function accountState(status: AccountBudgetState) {
    write(tx => {
      const domain = 'occupancy.accountStatus', id = status.accountRef;
      tx.apply({ rows: [rowChange(domain, id, tx.readRow({ domain, id })?.version ?? 0, status)] });
    });
  }
  const balance = (s: LedgerScope) => write(tx => readLedger(tx, s).value);
  function setLimit(limit: BudgetLimit, actor = boss, creditsCurrency = 'CREDIT') {
    const commandId = 'limit/' + ++n;
    const unsigned = { ...env, commandId, method: 'budget.setLimit' as const, expectedVersion: balance(limit.scope).limitVersion, params: { limit } };
    const params = challengeRequest(unsigned, limitTarget(limit.scope).targetId);
    const issued = issueOwnerChallenge(writer, { ...env, commandId: 'challenge/' + commandId, method: 'owner.challenge', params }, boss, control);
    if ('error' in issued) throw Error(issued.error.location);
    const challenge = issued.result;
    const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64') };
    return executeAccountingLimit(writer, { ...unsigned, params: { limit, proof } }, actor, actor === boss ? control : undefined, budget,
      () => ({ worldCurrency: 'USD', creditsCurrency }));
  }
  function read(params: ReadAccountingParams, unit?: string) {
    const domains = accountingReadDomains(params);
    const rows = db.prepare('SELECT domain,id,version,value_json FROM current_rows WHERE domain IN (SELECT value FROM json_each(?)) ORDER BY commit_sequence,id')
      .all(JSON.stringify(domains)).map(r => ({ ref: { domain: String(r.domain), id: String(r.id) },
        row: { version: Number(r.version), value: JSON.parse(String(r.value_json)) } }));
    const snapshot = readBudget(world, 'USD', params, { rows, watermark: watermark(db) }, unit);
    if (!validSnapshot(snapshot)) throw Error('Invalid accounting snapshot: ' + JSON.stringify(snapshot));
    return snapshot;
  }
  return { db, writer, control, budget, write, handler, publish, register, seat, admit, finish, accountState, balance, setLimit, read };
}
