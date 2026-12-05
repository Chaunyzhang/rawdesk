import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { ledgerId, limitTarget, readBudget, readLedger, rowChange, saveLedger, type BudgetChanges } from '@rawdesk/budget/limits';
import { consumePermit, reserve } from '@rawdesk/budget/reserve';
import { correct, priceUsage, reconcileReservation, type PriceTable } from '@rawdesk/budget/settle';
import type { PublishedPriceTable, UsageEvidence } from '@rawdesk/contracts/accounting';
import { getValidator } from '@rawdesk/contracts/accounting/validate';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { BudgetLimit, LedgerScope, UsageBasis } from '@rawdesk/contracts/round';
import { createBudgetPort } from '../../../src/admit-round.js';
import { canonicalOwnerJSON, challengeRequest, executeOwnerChange, issueOwnerChallenge } from '../../../src/owner-authorize.js';
import type { AuthenticatedCaller, TransactionPort, WriteTransaction } from '../../../src/ports.js';
import { accountingVariants, checkPricePublication, executeAccountingLimit, prepareRepricing, priceTableRef,
  type AccountingRequest, type AccountUnits } from '../../../src/pricing-ports.js';

// Use the engine's installed company writer, as in the owner authorization tests.
const engine = createRequire(new URL('../../../../../apps/engine/package.json', import.meta.url));
const { openCompanyDatabase } = engine('@rawdesk/sqlite-store/company-db') as {
  openCompanyDatabase(options: { path: string; company: CompanyAddress }): DatabaseSync;
};
const { companyTransactions } = engine('@rawdesk/sqlite-store/writer') as {
  companyTransactions(db: DatabaseSync, company: CompanyAddress): TransactionPort;
};
const company = { deviceId: 'mac', instanceId: 'proof', companyId: 'studio' };
const owner: AuthenticatedCaller = { source: company, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const publisher: AuthenticatedCaller = { ...owner, principal: 'role', subjectId: 'catalog-editor' };
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: company, controlId: 'desktop', publicKey };
const budget = createBudgetPort(() => undefined);
const units: AccountUnits = () => ({ companyCurrency: 'USD', creditsCurrency: 'CREDIT' });
const money: LedgerScope = { kind: 'accountMoney', scopeId: 'account', currency: 'USD' };
const credits: LedgerScope = { kind: 'accountCredits', scopeId: 'account', currency: 'CREDIT' };
const business: LedgerScope = { kind: 'business', scopeId: 'books', currency: 'USD' };
const global: LedgerScope = { kind: 'company', scopeId: company.companyId, currency: 'USD' };
const envelope = { protocolMajor: 1, target: company };

function signedLimit(writer: TransactionPort, limit: BudgetLimit, expectedVersion: number, commandId: string) {
  const unsigned = { ...envelope, method: 'budget.setLimit' as const, params: { limit }, expectedVersion, commandId };
  const request = challengeRequest(unsigned, limitTarget(limit.scope).targetId);
  const issued = issueOwnerChallenge(writer, { ...envelope, method: 'owner.challenge', commandId: 'sign/' + commandId, params: request }, owner, control);
  if ('error' in issued) throw Error(issued.error.location);
  const challenge = issued.result;
  const signature = sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64');
  return { ...unsigned, params: { limit, proof: { challenge, signature } } } satisfies AccountingRequest<'budget.setLimit'>;
}

function transaction<T>(writer: TransactionPort, run: (tx: WriteTransaction) => T): T {
  let result!: T;
  writer.commit({ ...envelope, method: 'fixture', commandId: 'fixture', params: {} }, owner, tx => {
    result = run(tx);
    return { commandId: 'fixture', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });
  return result;
}

it('upgrades a 010 company and keeps its business and two window ledgers writable alongside both account limits', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rawdesk-accounting-'));
  const path = join(directory, 'company.sqlite');
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    const migrations = new URL('../../../../sqlite-store/migrations/', import.meta.url);
    db.exec('BEGIN IMMEDIATE');
    for (const file of readdirSync(migrations).filter(file => Number(file.split('-')[0]) <= 10).sort()) {
      db.exec(readFileSync(new URL(file, migrations), 'utf8'));
    }
    expect(db.prepare('PRAGMA user_version').get()!.user_version).toBe(10);
    db.prepare('INSERT INTO company_state(singleton,device_id,instance_id,company_id) VALUES(1,?,?,?)')
      .run(company.deviceId, company.instanceId, company.companyId);
    db.exec('COMMIT');
    const minimum = () => db!.prepare('SELECT minimum_engine_version FROM company_state').get()!.minimum_engine_version;
    const previousMinimum = minimum();
    const windows: LedgerScope[] = ['short', 'weekly'].map(windowId => ({ kind: 'accountWindow', scopeId: 'account', windowId }));
    const oldScopes = [business, global, ...windows];
    const oldLimit = (writer: TransactionPort, scope: LedgerScope, version: number, limit: number) => {
      const command = signedLimit(writer, { scope, limit }, version, ledgerId(scope) + '/' + version);
      return executeOwnerChange(writer, command, owner, control, limitTarget(scope),
        (tx, decision) => budget.setLimit(tx, command.params.limit, decision));
    };
    const oldWriter = companyTransactions(db, company);
    for (const [i, scope] of oldScopes.entries()) expect(oldLimit(oldWriter, scope, 0, 100 + i)).toMatchObject({ status: 'applied' });
    db.close();
    db = undefined;
    db = openCompanyDatabase({ path, company });
    // This fixture checks migration and ledger semantics across reopening the
    // file. Per-command macOS hardware-cache flushes are outside that proof.
    db.exec('PRAGMA fullfsync=OFF');
    expect(Number(db.prepare('PRAGMA user_version').get()!.user_version)).toBeGreaterThanOrEqual(11);
    expect(minimum()).toBe(previousMinimum);
    const writer = companyTransactions(db, company);
    for (const scope of [money, credits]) {
      const command = signedLimit(writer, { scope, limit: 2_000_000 }, 0, scope.kind);
      expect(executeAccountingLimit(writer, command, owner, control, budget, units)).toMatchObject({ status: 'applied' });
    }
    for (const [i, scope] of oldScopes.entries()) {
      expect(transaction(writer, tx => readLedger(tx, scope).value)).toMatchObject({ scope, limit: 100 + i, limitVersion: 1 });
      expect(oldLimit(writer, scope, 1, 200 + i)).toMatchObject({ status: 'applied', result: { version: 2 } });
    }
    const rows = db.prepare("SELECT domain,id,version,value_json FROM current_rows WHERE domain IN ('budget.limit','budget.ledger')").all()
      .map(r => ({ ref: { domain: String(r.domain), id: String(r.id) }, row: { version: Number(r.version), value: JSON.parse(String(r.value_json)) } }));
    const watermark = Number(db.prepare('SELECT commit_sequence FROM company_state').get()!.commit_sequence);
    const snapshot = readBudget(company, 'USD', { businessId: 'books', accountRef: 'account' }, { rows, watermark });
    expect(snapshot.business.limit).toBe(200);
    expect(snapshot.accountWindows.map(w => w.limit).sort()).toEqual([202, 203]);
    expect(snapshot).not.toHaveProperty('accountCredits');
    expect(rows.filter(r => r.ref.domain === 'budget.ledger')).toHaveLength(6);
    for (const scope of [money, credits]) {
      expect(transaction(writer, tx => readLedger(tx, scope).value)).toMatchObject({ scope, limit: 2_000_000, limitVersion: 1 });
    }
  } finally {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('binds the credits flag, amount, unit, account and rule version to a single audited owner decision', () => {
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const writer = companyTransactions(db, company);
    const rule = (creditsEnabled?: boolean): BudgetLimit => ({ scope: credits, limit: 500, ...(creditsEnabled !== undefined && { creditsEnabled }) });
    const submit = (cmd: AccountingRequest<'budget.setLimit'>, readUnits = units) => executeAccountingLimit(writer, cmd, owner, control, budget, readUnits);
    const first = signedLimit(writer, rule(), 0, 'default');
    const other = { ...rule(), scope: { ...credits, scopeId: 'other' } };
    expect(submit({ ...first, commandId: 'changed-target', params: { ...first.params, limit: other } }))
      .toMatchObject({ error: { code: 'ACCESS_DENIED', location: 'owner.challenge.operation' } });
    expect(submit(first)).toMatchObject({ status: 'applied', result: { version: 1 } });
    const target = limitTarget(credits);
    expect(target.targetId).toBe('budget.limit:accountCredits:account');
    expect(limitTarget(money).targetId).toBe('budget.limit:accountMoney:account');
    const stored = () => transaction(writer, tx => tx.readRow(target.row))!;
    expect(stored().value.creditsEnabled).toBe(false);

    const enable = signedLimit(writer, rule(true), 1, 'enable');
    const stale = signedLimit(writer, rule(false), 1, 'stale');
    for (const [i, changed] of [rule(false), { ...rule(true), limit: 501 }, { ...rule(true), scope: { ...credits, currency: 'USD' } }].entries()) {
      expect(submit({ ...enable, commandId: 'tampered/' + i, params: { ...enable.params, limit: changed } }))
        .toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    }
    expect(executeAccountingLimit(writer, enable, publisher, undefined, budget, units)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const enabled = submit(enable);
    expect(enabled).toMatchObject({ status: 'applied', result: { version: 2 } });
    expect(submit(enable)).toEqual(enabled);
    expect(submit(stale)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    const unitConflict = signedLimit(writer, { ...rule(true), scope: { ...credits, currency: 'EUR' } }, 2, 'unit');
    expect(submit(unitConflict)).toMatchObject({ error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst' } });
    expect(submit(unitConflict, () => ({ companyCurrency: 'USD', creditsCurrency: 'EUR' })))
      .toMatchObject({ error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst' } });
    const wrongCompanyCurrency = signedLimit(writer, { scope: { ...money, currency: 'EUR' }, limit: 10 }, 0, 'wrong-money');
    expect(submit(wrongCompanyCurrency)).toMatchObject({ error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst' } });
    const unknownUnit = signedLimit(writer, { ...rule(true), scope: { ...credits, scopeId: 'unobserved' } }, 0, 'unknown-unit');
    expect(submit(unknownUnit, () => ({ companyCurrency: 'USD' }))).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

    transaction(writer, tx => {
      const ledger = readLedger(tx, credits);
      ledger.value.used = 120;
      ledger.value.reserved = 30;
      const changes: BudgetChanges = { rows: [], events: [] };
      saveLedger(changes, ledger);
      tx.apply(changes);
    });
    expect(submit(signedLimit(writer, rule(false), 2, 'disable'), () => ({ companyCurrency: 'USD' }))).toMatchObject({ status: 'applied' });
    expect(stored()).toMatchObject({ version: 3, value: rule(false) });
    const on = submit(signedLimit(writer, rule(true), 3, 'again'));
    expect(on).toMatchObject({ status: 'applied', result: { version: 4 } });
    expect(stored()).toMatchObject({ version: 4, value: rule(true) });
    expect(transaction(writer, tx => readLedger(tx, credits).value)).toMatchObject({ used: 120, reserved: 30, limitVersion: 4 });
    if ('error' in on) throw Error(on.error.location);
    const committed = db.prepare(`SELECT domain FROM current_rows WHERE commit_sequence=? ORDER BY domain`).all(on.commitSequence);
    expect(committed.map(row => row.domain)).toEqual(['budget.ledger', 'budget.limit', 'owner.audit', 'owner.decision']);
    expect(db.prepare("SELECT commit_sequence FROM command_receipts WHERE command_id='again'").get()!.commit_sequence).toBe(on.commitSequence);
    expect(db.prepare("SELECT COUNT(*) AS n FROM current_rows WHERE domain='owner.decision'").get()!.n).toBe(4);
    const euro = { ...credits, scopeId: 'euro-account', currency: 'EUR' };
    expect(submit(signedLimit(writer, { ...rule(true), scope: euro }, 0, 'official-eur'),
      () => ({ companyCurrency: 'USD', creditsCurrency: 'EUR' }))).toMatchObject({ status: 'applied' });
    expect(transaction(writer, tx => readLedger(tx, euro).value).scope.currency).toBe('EUR');
  } finally { db.close(); }
});

function charge(writer: TransactionPort, basis: UsageBasis, attemptId: string, estimatedMicros: number) {
  const role = { ...company, roleId: 'writer' };
  const binding = { accountConfigVersion: '1', accountRef: 'account', accountWindowIds: [], businessId: 'books',
    driverVersion: '1', execution: { deviceId: company.deviceId, instanceId: company.instanceId },
    grantVersion: 0, model: 'new', relationVersion: 1, ruleVersion: 0, settingsVersion: '1',
    round: { role, occupancyGeneration: 1, sessionId: 'session', roundId: attemptId, attemptId } };
  transaction(writer, tx => {
    const decision = reserve(tx, { intentId: 'intent/' + attemptId, binding, currency: 'USD', basis, estimatedMicros, windows: [] });
    if (!decision.admitted) throw Error('expected admission');
    tx.apply(decision.changes);
    tx.apply(consumePermit(tx, decision.permit));
    tx.apply(reconcileReservation(tx, decision.permit.consumptionId, 'close/' + attemptId).changes);
  });
}

const basis: UsageBasis = { kind: 'reported', sourceRef: 'frame-5', observedAtMs: 105 };
const rates = { input: 500_000, output: 500_000, cacheRead: 0, cacheCreation: 0 };
const table: PublishedPriceTable = { vendor: 'vendor', currency: 'USD', sourceRef: 'catalog', version: 'updated',
  effectiveFromMs: 100, effectiveUntilMs: 110, tokensPerUnit: 1_000_000, models: [{ model: 'new', rates }] };
const tokens = { input: 2, output: 3, cacheRead: 2, cacheCreation: 1 };
const comparable: PriceTable = { ...table, version: 'initial', models: [
  { model: 'A', rates: { input: 700_000, output: 100_000, cacheRead: 50_000, cacheCreation: 150_000 } },
  { model: 'B', rates: { input: 200_000, output: 1_600_000, cacheRead: 200_000, cacheCreation: 100_000 } }] };
const consumptionId = 'round/one', sourceId = 'meter/5';
const reading = { consumptionId, model: 'new', sourceId, sourceSequence: 5, basis, tokens };

it('records each normalized source and price adjustment once per scope, retaining the original quote and old meter corrections', () => {
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const writer = companyTransactions(db, company);
    const publish = (table: PublishedPriceTable): AccountingRequest<'pricing.publish'> =>
      ({ ...envelope, commandId: 'publish', method: 'pricing.publish', params: { table } });
    const check = (value: PublishedPriceTable) => transaction(writer, tx => checkPricePublication(tx, publish(value), publisher,
      (view, actor, sourceRef) => view.company.companyId === company.companyId && actor.subjectId === 'catalog-editor' && sourceRef === 'catalog'));
    expect(check(table)).toBeUndefined();
    expect(check({ ...table, sourceRef: 'somebody-else' })).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(check({ ...table, effectiveUntilMs: 100 })).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(check({ ...table, models: [...table.models, ...table.models] })).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

    const original = priceUsage('new', tokens, 'USD', basis, 11, comparable);
    const recalculated = priceUsage('new', tokens, 'USD', basis, 11, table);
    expect(original).toMatchObject({ amount: 6, pricingVersion: 'initial', pricedModel: 'B', basis: { kind: 'estimated' } });
    expect(recalculated.amount).toBe(3); // 2.5 millionths, rounded once.
    const evidence: UsageEvidence = { ...original, reading, rawSourceId: 'frame-5', meterSequence: 5, parentInclusion: 'independent' };
    const price = priceTableRef(table);
    const evidenceId = JSON.stringify([consumptionId, sourceId]);
    transaction(writer, tx => tx.apply({ rows: [
      rowChange(price.domain, price.id, 0, table), rowChange('budget.usage', evidenceId, 0, evidence),
    ] }));
    expect(() => transaction(writer, tx => tx.apply({ rows: [rowChange('budget.usage', 'different-row', 0, { ...evidence, meterSequence: 6 })] })))
      .toThrow(/accounting_meter_source/);
    expect(() => transaction(writer, tx => tx.apply({ rows: [rowChange(price.domain, price.id, 1, { ...table, models: [] })] })))
      .toThrow(/original pricing evidence/);
    const scopes = [business, global];
    charge(writer, basis, 'one', 11);
    charge(writer, basis, 'two', 40);
    transaction(writer, tx => tx.apply(correct(tx, reading, () => comparable)));

    const sum = db.prepare(`SELECT sum(value_json ->> '$.amount') AS net FROM current_rows
      WHERE domain='budget.posting' AND value_json ->> '$.consumptionId' = ?
      AND value_json ->> '$.scope.kind' = ? AND value_json ->> '$.scope.scopeId' = ?`);
    const postedNet = (id: string, scope: LedgerScope) => Number(sum.get(id, scope.kind, scope.scopeId)!.net);
    for (const scope of scopes) {
      expect(postedNet(consumptionId, scope)).toBe(6); // Initial 11, then a signed meter correction of -5.
      expect(transaction(writer, tx => readLedger(tx, scope).value.used)).toBe(46);
      const posting = transaction(writer, tx => tx.readRow({ domain: 'budget.posting',
        id: JSON.stringify([consumptionId, ledgerId(scope), 'close/one']) }))!;
      expect(() => transaction(writer, tx => tx.apply({ rows: [rowChange('budget.posting', 'duplicate', 0, posting.value)] })))
        .toThrow(/round_posting_source/);
    }
    for (let delivery = 0; delivery < 2; delivery++) transaction(writer, tx => {
      const changes: BudgetChanges = { rows: [], events: [] };
      for (const scope of scopes) {
        const repricing = { previousNetMicros: postedNet(consumptionId, scope), recalculatedMicros: recalculated.amount };
        const correction = prepareRepricing(tx, table, basis.observedAtMs, { consumptionId, basis, scope, repricing });
        if (delivery === 1) {
          expect(correction).toBeUndefined();
          continue;
        }
        if (!correction) throw Error('missing first repricing');
        expect(correction.next.value.amount).toBe(-3);
        changes.rows.push(correction);
        const ledger = readLedger(tx, scope);
        ledger.value.used += correction.next.value.amount;
        ledger.value.correction += correction.next.value.amount;
        saveLedger(changes, ledger);
      }
      if (changes.rows.length) tx.apply(changes);
    });
    for (const scope of scopes) {
      expect(postedNet(consumptionId, scope)).toBe(3);
      expect(postedNet('round/two', scope)).toBe(40);
      expect(transaction(writer, tx => readLedger(tx, scope).value)).toMatchObject({ used: 43, correction: -8 });
      const alternate = { consumptionId, scope, basis, kind: 'correction', sourceId: 'another-publication', pricingVersion: 'updated',
        amount: -3, repricing: { previousNetMicros: 6, recalculatedMicros: 3 } };
      expect(() => transaction(writer, tx => tx.apply({ rows: [rowChange('budget.posting', 'alternate', 0, alternate)] })))
        .toThrow(/accounting_repricing_version/);
    }
    expect(transaction(writer, tx => tx.readRow({ domain: 'budget.usage', id: evidenceId })?.value)).toEqual(evidence);
    expect(transaction(writer, tx => tx.readRow(price)?.value)).toEqual(table);
    for (const descriptor of Object.values(accountingVariants)) {
      for (const ref of [descriptor.target, descriptor.params, descriptor.result, descriptor.error]) expect(getValidator(ref)).toBeTypeOf('function');
    }
  } finally { db.close(); }
});

it.each([
  { sourceId, output: 6, lateDelta: 1, net: 4 },
  { sourceId: 'meter/7', output: 2, lateDelta: 2, net: 5 },
])('settles a late reading from $sourceId against repriced usage (net $net)', scenario => {
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const writer = companyTransactions(db, company);
    charge(writer, basis, 'one', 11);
    const used = () => transaction(writer, tx => [business, global].map(scope => readLedger(tx, scope).value.used));
    transaction(writer, tx => tx.apply(correct(tx, reading, () => comparable)));
    expect(used()).toEqual([6, 6]);

    // Revalue the original reading through the existing settlement entry point.
    transaction(writer, tx => tx.apply(correct(tx, reading, () => table)));
    expect(used()).toEqual([3, 3]);

    const late = { ...reading, sourceId: scenario.sourceId, sourceSequence: 7, tokens: { ...tokens, output: scenario.output } };
    transaction(writer, tx => {
      const changes = correct(tx, late, () => table);
      const postings = changes.rows.filter(row => row.ref.domain === 'budget.posting');
      expect(postings.map(row => row.next.value.amount)).toEqual([scenario.lateDelta, scenario.lateDelta]);
      tx.apply(changes);
    });
    expect(used()).toEqual([scenario.net, scenario.net]);
  } finally { db.close(); }
});

it('binds price rows to their vendor, currency and version', () => {
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const writer = companyTransactions(db, company);
    const table = { vendor: 'vendor', currency: 'USD', version: 'v1', sourceRef: 'catalog', tokensPerUnit: 1_000_000,
      effectiveFromMs: 2, effectiveUntilMs: 3, models: [{ model: 'M', rates: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } }] };
    const ref = priceTableRef(table);
    const insert = (id: string, value: Record<string, unknown>) => transaction(writer, tx => tx.apply({ rows: [rowChange(ref.domain, id, 0, value)] }));
    expect(() => insert('wrong-id', table)).toThrow(/price table ID/);
    insert(ref.id, table);
  } finally { db.close(); }
});

it('checks the currency and effective period when preparing a price correction', () => {
  const table: PublishedPriceTable = { vendor: 'v', currency: 'USD', version: 'v1', sourceRef: 'catalog',
    models: [{ model: 'M', rates: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } }],
    tokensPerUnit: 1_000_000, effectiveFromMs: 20, effectiveUntilMs: 30 };
  const basis: UsageBasis = { kind: 'reported', sourceRef: 'source', observedAtMs: 22 };
  const quote = { consumptionId: 'c', scope: money, basis, repricing: { previousNetMicros: 8, recalculatedMicros: 5 } };
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    transaction(companyTransactions(db, company), tx => {
      const first = prepareRepricing(tx, table, 20, quote)!;
      expect(first.next.value.amount).toBe(-3);
      expect(() => prepareRepricing(tx, table, 19, quote)).toThrow('budget.pricing.period');
      expect(() => prepareRepricing(tx, table, 30, quote)).toThrow('budget.pricing.period');
      expect(() => prepareRepricing(tx, { ...table, currency: 'EUR' }, 21, quote)).toThrow('budget.pricing.currency');
    });
  } finally { db.close(); }
});

it('carries each account ledger identity through an 80 percent budget alert', () => {
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const writer = companyTransactions(db, company);
    for (const scope of [money, credits]) {
      const rule = signedLimit(writer, { scope, limit: 100 }, 0, 'limit/' + scope.kind);
      expect(executeAccountingLimit(writer, rule, owner, control, budget, units)).toMatchObject({ status: 'applied' });
      transaction(writer, tx => {
        const ledger = readLedger(tx, scope);
        ledger.value.used = 90;
        const changes: BudgetChanges = { rows: [], events: [] };
        saveLedger(changes, ledger, { role: { ...company, roleId: 'writer' }, businessId: 'books',
          consumptionId: 'round/one', intentId: 'intent', sourceId: 'report' });
        expect(changes.events).toHaveLength(1);
        expect(changes.events[0]).toMatchObject({ kind: 'budget.threshold', data: { scope, threshold: 80, limit: 100, used: 90 } });
        tx.apply(changes);
      });
    }
  } finally { db.close(); }
});
