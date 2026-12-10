import { createRequire } from 'node:module';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { limitTarget, readBudget, readLedger, rowChange } from '@rawdesk/budget/limits';
import type { PricingHistory } from '@rawdesk/budget/prices';
import type { ReservationInput } from '@rawdesk/budget/reserve';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { worldAddressFor } from '@rawdesk/organization/world';
import { getValidator } from '@rawdesk/contracts/accounting/validate';
import type { PublishedPriceTable, ReadAccountingParams } from '@rawdesk/contracts/accounting';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { AuthMode, RoundTerminal } from '@rawdesk/contracts/driver';
import type { BudgetLimit, LedgerScope, RoundRef, TokenUsage, UsageBasis } from '@rawdesk/contracts/round';
import { createBudgetPort, settleRound } from '../../src/admit-round.js';
import { admitWorkRound } from '../../src/assignment-commands.js';
import { execute } from '../../src/execute.js';
import { INITIAL_PRICE_TABLES } from '../../src/initial-prices.js';
import { organizationHandlers } from '../../src/organization-commands.js';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '../../src/owner-authorize.js';
import type { AuthenticatedCaller, TransactionPort, WriteTransaction } from '../../src/ports.js';
import { accountingReadDomains, isValidPriceTableShape, pricingHandlers } from '../../src/pricing-commands.js';
import { executeAccountingLimit } from '../../src/pricing-ports.js';

const engine = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
const { openWorldDatabase, watermark } = engine('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase(options: { path: string; world: WorldAddress }): DatabaseSync;
  watermark(db: DatabaseSync): number;
};
const { worldTransactions } = engine('@rawdesk/sqlite-store/writer') as {
  worldTransactions(db: DatabaseSync, world: WorldAddress): TransactionPort;
};

const device = { deviceId: 'host', instanceId: 'initial-pricing-test' };
const owner: AuthenticatedCaller = { source: device, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const workspace = { ownerDeviceId: device.deviceId, rootId: 'work', relativePath: '.' };
const validAccounting = getValidator();
const validSnapshot = getValidator('#/definitions/AccountingSnapshot');
const cutoff2027 = Date.UTC(2027, 0, 1);

function createSeededWorldFixture(seedName = 'world-init') {
  const createCmd = {
    protocolMajor: 1 as const,
    method: 'organization.create' as const,
    target: device,
    commandId: 'create-' + seedName,
    params: { workspace },
  };
  const world = worldAddressFor(createCmd, owner);
  const scope = { scope: 'world' as const, worldId: world.worldId };
  const worldScope: LedgerScope = { kind: 'world', scopeId: world.worldId, currency: 'USD' };
  const unitId = 'unit-main';
  const unitScope: LedgerScope = { kind: 'node', scopeId: unitId, currency: 'USD' };
  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world);
  const created = execute(writer, createCmd, owner, organizationHandlers()['organization.create']);
  expect(created.status).toBe('applied');

  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: device, controlId: 'ctrl-init', publicKey };
  let seq = 0;

  function write<T>(run: (tx: WriteTransaction) => T) {
    let value!: T;
    const commandId = 'tx/' + ++seq;
    writer.commit({ protocolMajor: 1, target: world, method: 'fixture', params: {}, commandId }, owner, tx => {
      value = run(tx);
      return { commandId, status: 'applied', result: {}, commitSequence: tx.commitSequence };
    });
    return value;
  }

  // Add one budget-carrying unit node alongside world so node + world ledger postings are both verified.
  write(tx => tx.apply({
    rows: [
      rowChange('organization.node', unitId, 0, {
        organization: {
          archived: false,
          kind: 'node',
          carriesBudget: true,
          carriesCredentials: true,
          values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: unitId } },
        },
      }),
    ],
  }));

  const history: PricingHistory = (_tx, domain, id) => {
    const path = domain === 'budget.usage' ? '$.reading.consumptionId' : '$.consumptionId';
    const rows = id === undefined
      ? db.prepare('SELECT value_json FROM current_rows WHERE domain=?').all(domain)
      : db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND json_extract(value_json,?)=?').all(domain, path, id);
    return rows.map(r => JSON.parse(String(r.value_json)));
  };

  const budget = createBudgetPort();
  const publishHandler = pricingHandlers(history, actor => actor === owner ? control : undefined)['pricing.publish'];

  const publish = (table: PublishedPriceTable) =>
    execute(writer, { protocolMajor: 1, target: world, commandId: 'pub/' + ++seq, method: 'pricing.publish', params: { table } }, owner, publishHandler);

  function register(driverId: string, authMode: AuthMode, configRef = driverId + '-' + authMode) {
    return write(tx => {
      const decision = registerAccount(tx, { configRef, authMode, driverId, execution: device });
      tx.apply(decision.changes);
      return decision.result.accountRef;
    });
  }

  function seat(roleId: string, accountRef: string, model: string, generation = 0) {
    const role = { ...world, roleId };
    const sessionId = 'session/' + roleId + '/' + generation;
    write(tx => tx.apply(assignOccupant(tx, role, {
      scope: 'node',
      worldId: world.worldId,
      scopeId: unitId,
      execution: device,
      driverVersion: '1',
      accountConfigVersion: '1',
      accountRef,
      model,
      relationVersion: 1,
      ruleVersion: 0,
      grantVersion: 0,
      settingsVersion: '1',
      accountWindowIds: [],
      sessionId,
    }, generation)));
    return (id: string): RoundRef => ({ role, occupancyGeneration: generation + 1, roundId: id, attemptId: id, sessionId });
  }

  function admit(round: RoundRef, estimate: Partial<Omit<ReservationInput, 'binding'>> = {}) {
    return write(tx => {
      const basis: UsageBasis = {
        kind: 'estimated',
        observedAtMs: 1_796_900_000_000,
        confidence: 'low',
        reason: '本机 Agent 的轮前用量预估',
        sourceRef: 'local-profile-default',
      };
      const result = admitWorkRound(tx, budget, round, {
        intentId: 'wake/' + round.attemptId,
        basis,
        estimatedMicros: 10_000,
        windows: [],
        currency: 'USD',
        ...estimate,
      });
      if ('paused' in result) return result;
      tx.apply(result.changes);
      return result;
    });
  }

  function finish(round: RoundRef, model: string, tokens: TokenUsage, observedAtMs = 1_796_900_000_500) {
    const terminal: RoundTerminal = {
      header: {
        sender: device,
        receiver: device,
        connectionGeneration: 1,
        engineLaunchId: 'engine',
        protocolMajor: 1,
        requestId: 'close/' + round.attemptId,
      },
      kind: 'driver.terminal',
      sourceRef: 'close/' + round.attemptId,
      state: 'completed',
      activityVersion: 1,
      target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
      reading: {
        consumptionId: 'round/' + round.attemptId,
        sourceId: 'usage/' + round.attemptId,
        model,
        tokens,
        basis: { kind: 'reported', sourceRef: 'vendor-usage/' + round.attemptId, observedAtMs },
      },
    };
    write(tx => tx.apply(settleRound(tx, budget, 'round/' + round.attemptId, terminal)));
  }

  const balance = (s: LedgerScope) => write(tx => readLedger(tx, s).value);

  function setLimit(limit: BudgetLimit) {
    const commandId = 'limit/' + ++seq;
    const unsigned = {
      protocolMajor: 1 as const,
      target: world,
      commandId,
      method: 'budget.setLimit' as const,
      expectedVersion: balance(limit.scope).limitVersion,
      params: { limit },
    };
    const params = challengeRequest(unsigned, limitTarget(limit.scope).targetId);
    const issued = issueOwnerChallenge(
      writer,
      { protocolMajor: 1, target: world, commandId: 'chal/' + commandId, method: 'owner.challenge', params },
      owner,
      control,
    );
    if ('error' in issued) throw Error(issued.error.location);
    const challenge = issued.result;
    const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64') };
    return executeAccountingLimit(
      writer,
      { ...unsigned, params: { limit, proof } },
      owner,
      control,
      budget,
      () => ({ worldCurrency: 'USD', creditsCurrency: 'CREDIT' }),
    );
  }

  function read(params: ReadAccountingParams) {
    const domains = accountingReadDomains(params);
    const rows = db
      .prepare('SELECT domain,id,version,value_json FROM current_rows WHERE domain IN (SELECT value FROM json_each(?)) ORDER BY commit_sequence,id')
      .all(JSON.stringify(domains))
      .map(r => ({
        ref: { domain: String(r.domain), id: String(r.id) },
        row: { version: Number(r.version), value: JSON.parse(String(r.value_json)) },
      }));
    const snapshot = readBudget(world, 'USD', params, { rows, watermark: watermark(db) });
    if (!validSnapshot(snapshot)) throw Error('Invalid accounting snapshot: ' + JSON.stringify(snapshot));
    return snapshot;
  }

  return { db, world, scope, worldScope, unitScope, publish, register, seat, admit, finish, balance, setLimit, read, close: () => db.close() };
}

describe('Initial vendor price tables and token-based billing', () => {
  it('validates every builtin price table against accounting schema and verified catalog metadata', () => {
    expect(INITIAL_PRICE_TABLES).toHaveLength(4);
    const dummyWorld = { ...device, worldId: 'schema-check' };
    for (const table of INITIAL_PRICE_TABLES) {
      const wire = { protocolMajor: 1, commandId: 'val/' + table.version, method: 'pricing.publish', target: dummyWorld, params: { table } };
      expect(validAccounting(wire), `${table.version}: ${JSON.stringify(validAccounting.errors)}`).toBe(true);
      expect(isValidPriceTableShape(table)).toBe(true);
    }

    const claude = INITIAL_PRICE_TABLES.find(t => t.vendor === 'claude')!;
    expect(claude.sourceRef).toBe('https://platform.claude.com/docs/en/about-claude/pricing (核实日期 2026-12-10)');
    expect(claude.models.map(m => m.model)).toEqual([
      'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5',
      'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
      'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
      'claude-haiku-5-5', 'claude-haiku-4-5-20251001',
    ]);
    for (const shortAlias of ['opus', 'sonnet', 'haiku']) {
      expect(claude.models.some(m => m.model === shortAlias)).toBe(false);
    }
    expect(claude.models.find(m => m.model === 'claude-opus-4-6')?.rates).toEqual({
      input: 5_000_000, cacheCreation: 6_250_000, cacheRead: 500_000, output: 25_000_000,
    });
    expect(claude.models.find(m => m.model === 'claude-haiku-5-5')?.rates).toEqual({
      input: 100_000, cacheCreation: 125_000, cacheRead: 10_000, output: 500_000,
    });

    const codex = INITIAL_PRICE_TABLES.find(t => t.vendor === 'codex')!;
    expect(codex.sourceRef).toBe('https://developers.openai.com/api/docs/pricing (核实日期 2026-12-10)');
    expect(codex.models).toHaveLength(11);
    expect(codex.models.find(m => m.model === 'gpt-5.3-codex')?.rates).toEqual({
      input: 1_750_000, cacheRead: 175_000, cacheCreation: 0, output: 14_000_000,
    });

    const agyTables = INITIAL_PRICE_TABLES.filter(t => t.vendor === 'agy');
    expect(agyTables).toHaveLength(2);
    const agy2026 = agyTables.find(t => t.version === 'builtin-agy-2026-12-10')!;
    const agy2027 = agyTables.find(t => t.version === 'builtin-agy-2027-01-01')!;
    expect(agy2026.effectiveFromMs).toBe(0);
    expect(agy2026.effectiveUntilMs).toBe(cutoff2027);
    expect(agy2027.effectiveFromMs).toBe(cutoff2027);
    expect(agy2027.effectiveUntilMs).toBeUndefined();
    expect(agy2026.models).toHaveLength(16);
    expect(agy2027.models).toHaveLength(16);
    for (const suffix of ['low', 'medium', 'high', 'xhigh']) {
      expect(agy2026.models.find(m => m.model === `gemini-3.8-flash-${suffix}`)?.rates).toEqual({
        input: 750_000, cacheRead: 75_000, cacheCreation: 0, output: 3_750_000,
      });
      expect(agy2027.models.find(m => m.model === `gemini-3.8-flash-${suffix}`)?.rates).toEqual({
        input: 1_500_000, cacheRead: 150_000, cacheCreation: 0, output: 7_500_000,
      });
      expect(agy2027.models.find(m => m.model === `gemini-4-carbon-${suffix}`)?.rates).toEqual({
        input: 4_000_000, cacheRead: 200_000, cacheCreation: 0, output: 20_000_000,
      });
    }

    expect(isValidPriceTableShape({ ...claude, tokensPerUnit: 1_000 })).toBe(false);
    expect(isValidPriceTableShape({ ...claude, models: [] })).toBe(false);
    expect(isValidPriceTableShape({ ...agy2026, effectiveUntilMs: 0 })).toBe(false);
    expect(isValidPriceTableShape({
      ...claude,
      models: [{ model: 'dup', rates: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } },
        { model: 'dup', rates: { input: 2, output: 1, cacheRead: 0, cacheCreation: 0 } }],
    })).toBe(false);
    expect(isValidPriceTableShape({
      ...claude,
      models: [{ model: 'bad', rates: { input: -1, output: 1, cacheRead: 0, cacheCreation: 0 } }],
    })).toBe(false);
  });

  it('seeds initial price catalogs upon organization.create and bills exact token sums for subscription & apiKey rounds', () => {
    const f = createSeededWorldFixture('exact-billing');
    try {
      const catalogs = f.db
        .prepare("SELECT id, value_json FROM current_rows WHERE domain='budget.priceCatalog' ORDER BY id")
        .all()
        .map(row => ({ id: String(row.id), value: JSON.parse(String(row.value_json)) as { tableIds: string[] } }));
      expect(catalogs.map(c => c.id)).toEqual(['["agy","USD"]', '["claude","USD"]', '["codex","USD"]']);
      expect(catalogs.find(c => c.id === '["claude","USD"]')?.value.tableIds).toHaveLength(1);
      expect(catalogs.find(c => c.id === '["codex","USD"]')?.value.tableIds).toHaveLength(1);
      expect(catalogs.find(c => c.id === '["agy","USD"]')?.value.tableIds).toHaveLength(2);

      // Subscription claude-opus-4-6: 1200*5 + 300*25 + 4000*0.5 + 500*6.25 = 6000 + 7500 + 2000 + 3125 = 18_625
      const subAcct = f.register('claude', 'subscription');
      const subRole = f.seat('opus-sub', subAcct, 'claude-opus-4-6');
      const subRound = subRole('r-sub');
      expect(f.admit(subRound)).toMatchObject({ admitted: true });
      f.finish(subRound, 'claude-opus-4-6', { input: 1_200, output: 300, cacheRead: 4_000, cacheCreation: 500 });

      const subSnap = f.read({ ...f.scope, accountRef: subAcct, includeAccountLimits: true, consumptionId: 'round/r-sub' });
      expect(subSnap.world.used).toBe(18_625);
      expect(f.balance(f.unitScope).used).toBe(18_625);
      expect(subSnap.accountMoney?.used ?? 0).toBe(0);
      expect(subSnap.consumption?.usage[0]).toMatchObject({
        amount: 18_625,
        pricedModel: 'claude-opus-4-6',
        pricingVersion: 'builtin-claude-2026-12-10',
      });
      expect(subSnap.consumption?.postings.filter(p => p.kind === 'used').map(p => [p.scope.kind, p.amount]).sort()).toEqual([
        ['node', 18_625],
        ['world', 18_625],
      ]);

      // apiKey claude-opus-5-5: 1000*4 + 300*20 + 500*0.2 + 400*5 = 4000 + 6000 + 100 + 2000 = 12_100
      const keyAcct = f.register('claude', 'apiKey');
      const keyRole = f.seat('opus-key', keyAcct, 'claude-opus-5-5');
      const keyRound = keyRole('r-key');
      expect(f.admit(keyRound)).toMatchObject({ admitted: true });
      f.finish(keyRound, 'claude-opus-5-5', { input: 1_000, output: 300, cacheRead: 500, cacheCreation: 400 });

      const keySnap = f.read({ ...f.scope, accountRef: keyAcct, includeAccountLimits: true, consumptionId: 'round/r-key' });
      expect(keySnap.accountMoney?.used).toBe(12_100);
      expect(keySnap.world.used).toBe(30_725);
      expect(f.balance(f.unitScope).used).toBe(30_725);
      expect(keySnap.consumption?.postings.filter(p => p.kind === 'used').map(p => [p.scope.kind, p.amount]).sort()).toEqual([
        ['accountMoney', 12_100],
        ['node', 12_100],
        ['world', 12_100],
      ]);

      // codex gpt-5.3-codex with cacheCreation: 0 -> 1000*1.75 + 100*14 + 200*0.175 + 999*0 = 3_185
      const codexAcct = f.register('codex', 'apiKey');
      const codexRound = f.seat('codex-53', codexAcct, 'gpt-5.3-codex')('r-53');
      expect(f.admit(codexRound)).toMatchObject({ admitted: true });
      f.finish(codexRound, 'gpt-5.3-codex', { input: 1_000, output: 100, cacheRead: 200, cacheCreation: 999 });
      expect(f.read({ ...f.scope, accountRef: codexAcct, includeAccountLimits: true, consumptionId: 'round/r-53' }).accountMoney?.used)
        .toBe(3_185);

      // agy gemini-3.8-flash-high across 2027-01-01 price boundary + gemini-4-carbon-xhigh retained in period 2
      const agyAcct = f.register('agy', 'apiKey');
      const agyRole = f.seat('agy-flash', agyAcct, 'gemini-3.8-flash-high');
      const beforeCut = agyRole('r-agy-2026');
      expect(f.admit(beforeCut)).toMatchObject({ admitted: true });
      // 1000*0.75 + 100*3.75 + 200*0.075 = 750 + 375 + 15 = 1_140
      f.finish(beforeCut, 'gemini-3.8-flash-high', { input: 1_000, output: 100, cacheRead: 200, cacheCreation: 0 }, cutoff2027 - 1);
      expect(f.read({ ...f.scope, consumptionId: 'round/r-agy-2026' }).consumption?.usage[0]).toMatchObject({
        amount: 1_140,
        pricingVersion: 'builtin-agy-2026-12-10',
      });

      const atCut = agyRole('r-agy-2027');
      expect(f.admit(atCut)).toMatchObject({ admitted: true });
      // 1000*1.5 + 100*7.5 + 200*0.15 = 1500 + 750 + 30 = 2_280
      f.finish(atCut, 'gemini-3.8-flash-high', { input: 1_000, output: 100, cacheRead: 200, cacheCreation: 0 }, cutoff2027);
      expect(f.read({ ...f.scope, consumptionId: 'round/r-agy-2027' }).consumption?.usage[0]).toMatchObject({
        amount: 2_280,
        pricingVersion: 'builtin-agy-2027-01-01',
      });

      const carbonRole = f.seat('agy-carbon', agyAcct, 'gemini-4-carbon-xhigh')('r-agy-carbon');
      expect(f.admit(carbonRole)).toMatchObject({ admitted: true });
      // 1000*4 + 100*20 + 200*0.2 = 4000 + 2000 + 40 = 6_040
      f.finish(carbonRole, 'gemini-4-carbon-xhigh', { input: 1_000, output: 100, cacheRead: 200, cacheCreation: 0 }, cutoff2027);
      expect(f.read({ ...f.scope, consumptionId: 'round/r-agy-carbon' }).consumption?.usage[0]).toMatchObject({
        amount: 6_040,
        pricingVersion: 'builtin-agy-2027-01-01',
      });
    } finally {
      f.close();
    }
  });

  it('uses highest same-vendor comparable price with「估算 · 无公开价」and reprices accurately upon later publish', () => {
    const f = createSeededWorldFixture('comparable-reprice');
    try {
      const claudeAcct = f.register('claude', 'apiKey');
      const unlistedRound = f.seat('unlisted', claudeAcct, 'claude-future-9')('r-unlisted');
      expect(f.admit(unlistedRound)).toMatchObject({ admitted: true });
      // claude-fable-5 comparable highest: 100*10 + 100*50 + 100*1 + 100*12.5 = 7_350
      f.finish(unlistedRound, 'claude-future-9', { input: 100, output: 100, cacheRead: 100, cacheCreation: 100 });

      const beforePublish = f.read({ ...f.scope, accountRef: claudeAcct, includeAccountLimits: true, consumptionId: 'round/r-unlisted' });
      expect(beforePublish.world.used).toBe(7_350);
      expect(beforePublish.accountMoney?.used).toBe(7_350);
      expect(beforePublish.consumption?.usage[0]).toMatchObject({
        amount: 7_350,
        pricedModel: 'claude-fable-5',
        pricingVersion: 'builtin-claude-2026-12-10',
        basis: {
          kind: 'estimated',
          reason: expect.stringContaining('「估算 · 无公开价」'),
        },
      });
      const firstUsage = beforePublish.consumption?.usage.at(0);
      expect(firstUsage?.basis?.reason).toContain('claude-fable-5');
      expect(firstUsage?.basis?.reason).toContain('https://platform.claude.com/docs/en/about-claude/pricing (核实日期 2026-12-10)');

      const exactTable: PublishedPriceTable = {
        version: 'claude-future-9-official',
        vendor: 'claude',
        currency: 'USD',
        sourceRef: 'https://platform.claude.com/docs/en/about-claude/pricing#future-9',
        tokensPerUnit: 1_000_000,
        effectiveFromMs: 0,
        models: [{ model: 'claude-future-9', rates: { input: 1_000_000, output: 5_000_000, cacheRead: 100_000, cacheCreation: 1_000_000 } }],
      };
      expect(f.publish(exactTable).status).toBe('applied');
      expect(f.publish(exactTable).status).toBe('applied');

      // Exact: 100*1 + 100*5 + 100*0.1 + 100*1 = 710; delta = 710 - 7350 = -6_640
      const afterPublish = f.read({ ...f.scope, accountRef: claudeAcct, includeAccountLimits: true, consumptionId: 'round/r-unlisted' });
      expect(afterPublish.world.used).toBe(710);
      expect(afterPublish.accountMoney?.used).toBe(710);
      expect(afterPublish.consumption?.postings.filter(p => p.repricing).map(p => [p.scope.kind, p.amount]).sort()).toEqual([
        ['accountMoney', -6_640],
        ['node', -6_640],
        ['world', -6_640],
      ]);
      expect(afterPublish.consumption?.priceTables.map(p => p.version).sort()).toEqual([
        'builtin-claude-2026-12-10',
        'claude-future-9-official',
      ]);

      // Unlisted short alias (e.g. 'opus') is NOT in canonical initial catalog and must hit comparable max +「估算 · 无公开价」
      const aliasRound = f.seat('alias-opus', claudeAcct, 'opus')('r-alias-opus');
      expect(f.admit(aliasRound)).toMatchObject({ admitted: true });
      f.finish(aliasRound, 'opus', { input: 100, output: 100, cacheRead: 100, cacheCreation: 100 });
      const aliasSnap = f.read({ ...f.scope, consumptionId: 'round/r-alias-opus' });
      expect(aliasSnap.consumption?.usage[0]).toMatchObject({
        amount: 7_350,
        pricedModel: 'claude-fable-5',
        basis: { kind: 'estimated', reason: expect.stringContaining('「估算 · 无公开价」') },
      });
    } finally {
      f.close();
    }
  });

  it('falls back to local pre-round estimate with honest sourceRef when no vendor price table exists', () => {
    const f = createSeededWorldFixture('no-price-table');
    try {
      const unknownAcct = f.register('custom-vendor', 'apiKey');
      const round = f.seat('unknown', unknownAcct, 'custom-1')('r-unknown');
      const localBasis: UsageBasis = {
        kind: 'estimated',
        observedAtMs: 1_796_900_000_000,
        confidence: 'low',
        reason: '本机 Agent 的轮前用量预估',
        sourceRef: 'local-profile-custom',
      };
      expect(f.admit(round, { estimatedMicros: 37_500, basis: localBasis })).toMatchObject({ admitted: true });
      f.finish(round, 'custom-1', { input: 500, output: 200, cacheRead: 0, cacheCreation: 0 });

      const snap = f.read({ ...f.scope, accountRef: unknownAcct, includeAccountLimits: true, consumptionId: 'round/r-unknown' });
      expect(snap.world.used).toBe(37_500);
      expect(snap.accountMoney?.used).toBe(37_500);
      expect(snap.consumption?.originalEstimate).toMatchObject({
        amount: 37_500,
        basis: { kind: 'estimated', sourceRef: 'local-profile-custom' },
      });
      expect(snap.consumption?.priceTables).toEqual([]);
      expect(snap.consumption?.usage[0]?.pricedModel).toBeUndefined();
      expect(snap.world.basis).toMatchObject({
        kind: 'estimated',
        sourceRef: 'local-profile-custom',
        reason: '无可比价格，保留本地估算及原用量（本机 Agent 的轮前用量预估）',
      });
      expect(snap.consumption?.usage[0]?.basis).toMatchObject({
        kind: 'estimated',
        sourceRef: 'local-profile-custom',
        reason: '无可比价格，保留本地估算及原用量（本机 Agent 的轮前用量预估）',
      });
    } finally {
      f.close();
    }
  });

  it('triggers 80% budget threshold alert and blocks 100% dispatch after token-based spend', () => {
    const f = createSeededWorldFixture('threshold-brake');
    try {
      expect(f.setLimit({ scope: f.worldScope, limit: 25_000 }).status).toBe('applied');
      const acct = f.register('claude', 'subscription');
      const role = f.seat('opus-budget', acct, 'claude-opus-4-6');

      // 1100*5 + 500*25 + 0 + 400*6.25 = 5500 + 12500 + 2500 = 20_500 (82% of 25_000)
      const first = role('r-82pct');
      expect(f.admit(first, { estimatedMicros: 5_000 })).toMatchObject({ admitted: true });
      f.finish(first, 'claude-opus-4-6', { input: 1_100, output: 500, cacheRead: 0, cacheCreation: 400 });
      expect(f.balance(f.worldScope).used).toBe(20_500);

      const alertsAfter82 = f.db
        .prepare("SELECT value_json ->> '$.body' AS body FROM current_rows WHERE domain='owner-inbox.item' ORDER BY id")
        .all()
        .map(r => String(r.body));
      expect(alertsAfter82).toContain('这个世界的预算已用到 80%。');

      // Direct over-limit reservation (20_500 + 5_000 > 25_000) is blocked cleanly before dispatch
      expect(f.admit(role('r-over-before-full'), { estimatedMicros: 5_000 })).toMatchObject({
        admitted: false,
        exhausted: [f.worldScope],
      });

      // Exact remaining 4_500 spend (400*5 + 100*25 = 4_500 -> total 25_000 = 100%) emits 100% alert and blocks further dispatch
      const second = role('r-100pct');
      expect(f.admit(second, { estimatedMicros: 4_500 })).toMatchObject({ admitted: true });
      f.finish(second, 'claude-opus-4-6', { input: 400, output: 100, cacheRead: 0, cacheCreation: 0 });
      expect(f.balance(f.worldScope).used).toBe(25_000);

      const alertsAfter100 = f.db
        .prepare("SELECT value_json ->> '$.body' AS body FROM current_rows WHERE domain='owner-inbox.item' ORDER BY id")
        .all()
        .map(r => String(r.body));
      expect(alertsAfter100).toContain('这个世界的预算已用满，新的活已暂停。调高上限或等额度恢复后自动继续。');
      expect(f.admit(role('r-after-full'), { estimatedMicros: 1 })).toMatchObject({
        admitted: false,
        exhausted: [f.worldScope],
      });
    } finally {
      f.close();
    }
  });
});
