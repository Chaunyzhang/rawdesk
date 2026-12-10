import { expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { setImmediate as nextEvent } from 'node:timers/promises';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { load, local, prepareLocal, rows, type Transaction } from '../delivery/world-round-fixture.js';

const { fixture, basis, business, global, exact } = await load('packages/command-runtime/test/stage-2/task-32/fixture.ts');
const { consumeOpenPermit, injectForOpen, markUnconfirmed } = await load('apps/engine/src/execution/dispatch.ts');
const { seat } = await load('apps/engine/test/stage-2/task-23/fixture.ts');
const { grantRef, grantTargetId } = await load('packages/domains/privacy/src/grant.ts');
const { issueOwnerChallenge, executeSetGrant, challengeRequest, canonicalOwnerJSON } = await load('packages/command-runtime/src/owner-authorize.ts');
const { prepareMailWake, put } = await load('apps/engine/src/execution/wake.ts');
const { ingestInterventionReport } = await load('apps/engine/src/execution/intervene.ts');
const { link, header } = await load('apps/engine/test/stage-2/task-11/fixture.ts');

it.each(['node', 'world', 'accountMoney'])('two requests for 60 compete for 100 in the %s bucket', async limiting => {
  const f = fixture();
  try {
    const account = f.register('key', 'apiKey');
    const buckets: LedgerScope[] = [business, global, { kind: 'accountMoney', scopeId: account, currency: 'USD' }];
    const limit = buckets.find(scope => scope.kind === limiting)!;
    expect(f.setLimit({ scope: limit, limit: 100 }).status).toBe('applied');
    const roles = ['left', 'right'].map(id => f.seat(id, account)(id));
    const both = await Promise.all(roles.map(async round => { await nextEvent(); return f.admit(round, { estimatedMicros: 60 }); }));
    expect(both.filter(d => d.admitted)).toHaveLength(1);
    expect(both.find(d => !d.admitted).exhausted).toEqual([limit]);
    const winner = both.find(d => d.admitted).permit;
    expect(f.admit(winner.binding.round, { estimatedMicros: 60 }).permit).toEqual(winner);
    for (const b of buckets) expect(f.balance(b)).toMatchObject({ used: 0, reserved: 60 });
    const admit = (id: string, amount: number) => f.admit(f.seat(id, account)(id), { estimatedMicros: amount });
    expect(admit('to-80', 20).admitted).toBe(true);
    expect(admit('to-100', 20).admitted).toBe(true);
    expect(admit('new-mail', 1).admitted).toBe(false);
    expect(admit('zero-estimate', 0).admitted).toBe(false);
    const alerts = f.db.prepare("SELECT event_json->>'$.data.threshold' AS threshold FROM events WHERE event_json->>'$.kind'='budget.threshold' ORDER BY commit_sequence").all();
    expect(alerts).toEqual([{ threshold: 80 }, { threshold: 100 }]);
    for (const b of buckets) expect(f.balance(b)).toMatchObject({ used: 0, reserved: 100 });
    expect(rows(f.db, 'budget.reservation')).toHaveLength(3);
    expect(rows(f.db, 'budget.permitUse')).toHaveLength(0);
  } finally { f.db.close(); }
});

it('at 100 percent the original round finishes and incoming mail and a due timer keep their places', async () => {
  const [{ execute }, { scanSchedules, recoverWakeWork, triggerHandlers }, { ledgerId }] = await Promise.all([
    'packages/command-runtime/src/execute.ts', 'apps/engine/src/execution/triggers.ts', 'packages/domains/budget/src/limits.ts'].map(load));
  const f = local.fixture(), scope = local.business('a'), now = Date.parse('2026-11-01T02:30:00Z');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const active = seat(f, local.editor, scope, local.studio);
    const bucket = { kind: 'world', scopeId: local.world.worldId, currency: 'USD' };
    const limit = (amount: number) => f.write((tx: Transaction) => put(tx, { domain: 'budget.limit', id: ledgerId(bucket) },
      { scope: bucket, limit: amount }));
    limit(20);
    const rule = { ruleId: 'due', scope, localTime: '2026-11-01T02:30:00', timeZone: 'UTC', overlap: 'earlier', gap: 'skip',
      missed: 'catchUp', prompt: '核对这份稿件' };
    expect(execute(f.writer, { target: local.editor, method: 'wakeups.schedule', params: rule, protocolMajor: 1, commandId: 'register' },
      local.owner, triggerHandlers(() => now)['wakeups.schedule']).status).toBe('applied');
    f.write((tx: Transaction) => scanSchedules(f.db, tx, now, now, 'due'));
    const [occurrence] = recoverWakeWork(f.db, now).occurrences;
    active.mail('during-cap');
    expect(rows(f.db, 'occupancy.attempt')[0].state).toBe('inRound');
    f.write((tx: Transaction) => ingestInterventionReport(f.db, tx, f.budget, link, active.session.tree,
      { kind: 'driver.terminal', header: header('at-cap'), target: active.target, state: 'completed', sourceRef: 'at-cap' }, now));
    const request = { ...active.request(), occurrence: { id: occurrence.occurrenceId, nowMs: now, boundary: () => true } };
    const wake = () => f.write((tx: Transaction) => prepareMailWake(f.db, tx, f.budget, request));
    expect(wake()).toBeUndefined();
    expect(rows(f.db, 'budget.ledger').find(b => b.scope.kind === 'world')).toMatchObject({ reserved: 0, used: 20 });
    expect(recoverWakeWork(f.db, now).occurrences.map((o: { occurrenceId: string }) => o.occurrenceId)).toEqual([occurrence.occurrenceId]);
    expect(rows(f.db, 'budget.reservation')).toHaveLength(1);
    limit(40);
    const resumed = wake();
    expect(resumed).toMatchObject({ messageIds: ['during-cap'], occurrence: { occurrenceId: occurrence.occurrenceId } });
    expect(rows(f.db, 'budget.reservation')).toHaveLength(2);
    expect(rows(f.db, 'budget.permitUse')).toHaveLength(1);
  } finally { clock.mockRestore(); f.db.close(); }
});

it('changing a limit and moving the seat keeps the original account postings and rule version', () => {
  const f = fixture();
  try {
    const first = f.register('first', 'apiKey'), next = f.register('next', 'apiKey');
    const scope = (id: string) => ({ kind: 'accountMoney', scopeId: id, currency: 'USD' });
    expect(f.setLimit({ scope: global, limit: 100 }).status).toBe('applied');
    const round = f.seat('owner', first)('old');
    const old = f.admit(round, { estimatedMicros: 60 }).permit;
    expect(f.setLimit({ scope: global, limit: 50 }).status).toBe('applied');
    expect(f.admit(f.seat('neighbor', first)('held'), { estimatedMicros: 1 }).admitted).toBe(false);
    f.finish(round);
    expect(f.setLimit({ scope: global, limit: 120 }).status).toBe('applied');
    const moved = f.seat('owner', next, false, [], 1)('new');
    const admitted = f.admit(moved, { estimatedMicros: 40 }).permit;
    expect(admitted.binding.ruleVersion).toBeGreaterThan(old.binding.ruleVersion);
    expect([old.binding.accountRef, admitted.binding.accountRef]).toEqual([first, next]);
    expect(f.balance(scope(first))).toMatchObject({ used: 60, reserved: 0 });
    expect(f.balance(scope(next))).toMatchObject({ used: 0, reserved: 40 });
    expect(rows(f.db, 'budget.reservation').map(r => r.permit.intentId)).toEqual(['wake/old', 'wake/new']);
  } finally { f.db.close(); }
});

it('revocation between environment injection and permit use prevents the first write', () => {
  const f = local.fixture(), scope = local.business('a');
  try {
    expect(f.post(scope, 'secret-mail', local.repo, local.editor).status).toBe('received');
    const { frame, intent } = prepareLocal(f, local.editor, 'grant-race', ['ref']);
    const grant = { ...scope, execution: local.host, credentialRef: 'ref', granted: false };
    const handedOff: string[] = [];
    const inject = () => f.write((tx: Transaction) => injectForOpen(tx, { peer: local.host, scope, round: intent.round,
      inject(ref: string) { handedOff.push(ref); } }, () => 'synthetic'));
    expect(inject()[0].result).toBe('injected');
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const control = { address: local.world, controlId: 'test-owner', publicKey };
    const version = f.write((tx: Transaction) => tx.readRow(grantRef(grant))!.version);
    const command = { protocolMajor: 1, commandId: 'revoke', target: local.world, method: 'privacy.setGrant',
      expectedVersion: version, params: { grant } };
    const challenge = issueOwnerChallenge(f.writer, { protocolMajor: 1, target: local.world, commandId: 'grant-challenge',
      method: 'owner.challenge', params: challengeRequest(command, grantTargetId(grant)) }, local.owner, control);
    const proof = { challenge: challenge.result, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge.result)), privateKey).toString('base64') };
    expect(executeSetGrant(f.writer, { ...command, params: { grant, proof } }, local.owner, control))
      .toMatchObject({ status: 'applied', result: { version: version + 1 } });
    expect(inject()[0].result).toBe('notGranted');
    expect(f.write((tx: Transaction) => consumeOpenPermit(tx, f.budget, frame.permit))).toBe('notSent');
    f.write((tx: Transaction) => markUnconfirmed(tx, { attemptId: intent.round.attemptId, reason: 'revoked before permit consumption' }));
    expect(handedOff).toEqual(['ref']);
    expect(rows(f.db, 'budget.permitUse')).toEqual([]);
    expect(rows(f.db, 'budget.posting')).toEqual([]);
    expect(rows(f.db, 'budget.ledger').every(b => b.used === 0 && b.reserved === 0)).toBe(true);
    expect(rows(f.db, 'execution.mailInput')).toContainEqual({ attemptId: null });
  } finally { f.db.close(); }
});

it('window restoration and a due cooldown probe can redeem the pending input only once', async () => {
  const f = local.fixture(), clock = vi.spyOn(Date, 'now').mockReturnValue(3000);
  try {
    const current = seat(f, local.editor, local.business('a'), local.repo);
    current.driverState({ state: 'cooldown', retryAtMs: 4000, observedAtMs: 3000, sourceRef: 'vendor-limit' });
    f.write((tx: Transaction) => ingestInterventionReport(f.db, tx, f.budget, link, current.session.tree,
      { kind: 'driver.terminal', header: header('finished'), target: current.target, state: 'completed', sourceRef: 'finished' }, 3000));
    current.mail('pending-letter');
    expect(current.recovery(3999).state).toBe('waiting');
    clock.mockReturnValue(4000);
    expect(current.recovery(4000).state).toBe('rechecking');
    const source = current.official(4000);
    source.state.windows = [{ accountRef: current.accountRef, windowId: 'w', usedBps: 100,
      basis: { kind: 'reported', sourceRef: 'official/reset', observedAtMs: 4000 } }];
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const first = current.recheck(current.request(), async () => { entered.resolve(); await release.promise; return source; });
    await entered.promise;
    let second;
    try { second = await current.recheck(current.request(), async () => source); } finally { release.resolve(); }
    const redeemed = [await first, second].filter(Boolean);
    expect(redeemed).toHaveLength(1);
    expect(redeemed[0].messageIds).toEqual(['pending-letter']);
    expect(rows(f.db, 'budget.reservation')).toHaveLength(2);
    expect(rows(f.db, 'budget.permitUse')).toHaveLength(1);
  } finally { clock.mockRestore(); f.db.close(); }
});

it.each([40, 70])('two terminal callbacks and reordered prices settle actual %i against 60 once per bucket', async actual => {
  const f = fixture();
  try {
    const account = f.register('meter', 'apiKey'), round = f.seat('metered', account)('metered');
    const table = (version: string, rate: number) => ({ ...exact, version, models: [{ model: 'new',
      rates: { input: rate, output: 0, cacheRead: 0, cacheCreation: 0 } }] });
    expect(f.publish(table('original', actual * 100_000)).status).toBe('applied');
    const { permit } = f.admit(round, { estimatedMicros: 60 });
    f.write((tx: Transaction) => tx.apply(f.budget.consumePermit(tx, permit)));
    const reading = { consumptionId: permit.consumptionId, model: 'new', sourceId: 'provider-total', sourceSequence: 3, basis, tokens: { input: 10 } };
    await Promise.all([1, 2].map(async () => { await nextEvent(); f.finish(round, reading); }));
    f.write((tx: Transaction) => tx.apply(f.budget.correct(tx, { ...reading, sourceSequence: 1, tokens: { input: 5 } })));
    const revise = (version: string, rate: number) => expect(f.publish(table(version, rate)).status).toBe('applied');
    revise('higher', (actual + 10) * 100_000);
    revise('lower', (actual - 5) * 100_000);
    revise('lower', (actual - 5) * 100_000);
    f.finish(round, reading);
    for (const scope of [business, global, { kind: 'accountMoney', scopeId: account, currency: 'USD' }]) {
      const postings = rows(f.db, 'budget.posting').filter(p => p.scope.kind === scope.kind);
      expect(postings.map(p => p.amount)).toEqual([actual, 10, -15]);
      expect(new Set(postings.map(p => p.sourceId)).size).toBe(3);
      expect(f.balance(scope)).toMatchObject({ used: actual - 5, reserved: 0 });
    }
    expect(rows(f.db, 'budget.permitUse')).toHaveLength(1);
    expect(rows(f.db, 'budget.reservation')[0]).toMatchObject({ state: 'settled', netMicros: actual - 5 });
  } finally { f.db.close(); }
});
