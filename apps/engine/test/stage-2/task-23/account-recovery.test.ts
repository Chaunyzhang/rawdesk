import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ledgerId, readLedger } from '@rawdesk/budget/limits';
import { execute } from '@rawdesk/command-runtime/execute';
import type { ExecutionScope, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { AccountReport, RoundTerminal } from '@rawdesk/contracts/driver';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { readAccountStatus } from '@rawdesk/occupancy/account-status';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import { readAccountRecovery, recheckAccountWake, recordDriverAccountState, recordTerminalAccountState } from '../../../src/execution/account-recovery.js';
import { consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport, recordRoundFailure } from '../../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { recoverWakeWork, scanSchedules, triggerHandlers } from '../../../src/execution/triggers.js';
import { deliveryRef, prepareMailWake, put, type WakeRequest } from '../../../src/execution/wake.js';
import { header, link, scope } from '../task-11/fixture.js';
import { account, ceo, company, editor, fixture, global, host, office, owner, repo, studio } from '../task-4/fixture.js';

type Fixture = ReturnType<typeof fixture>;

function seat(f: Fixture, role: RoleAddress, scope: ExecutionScope, workspace: WorkspaceRef) {
  const registration = { execution: host, driverId: 'codex', authMode: 'subscription' as const, configRef: role.roleId };
  const identity = { registration, subjectId: 'subject/' + role.roleId, sourceRef: 'verified/' + role.roleId };
  const registered = f.write(tx => {
    const result = registerAccount(tx, { ...registration, identityEvidenceRef: identity.sourceRef }, identity);
    tx.apply(result.changes);
    tx.apply(accountBindingChange({ role, scope, occupancyGeneration: 0, version: 1,
      selection: { accountRef: result.result.accountRef, driverId: registration.driverId } }));
    return result.result;
  });
  const { accountRef } = registered;
  const roleInput = f.write(tx => settingsFor(tx, role, { scope, workspace }));
  const occupant = f.write(tx => prepareRoleSession(f.db, tx, role, roleInput, { ...account, accountRef }, { hotReload: true }))!;
  const tree = { launchId: occupant.sessionId, treeId: occupant.sessionId, treeGeneration: 1 };
  function request(): WakeRequest {
    const attemptId = randomUUID();
    return { round: { role, sessionId: occupant.sessionId, occupancyGeneration: occupant.occupancyGeneration,
      attemptId, roundId: randomUUID() }, tree, workspace, credentialRefs: [], roleInput,
    estimate: { intentId: attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
      basis: { kind: 'estimated', observedAtMs: 100, confidence: 'low', reason: 'Test estimate', sourceRef: 'config' } } };
  }
  const original = request();
  const { round } = original;
  f.post(scope, 'start/' + role.roleId, workspace, role);
  const frame = f.write(tx => {
    expect(prepareMailWake(f.db, tx, f.budget, original)).toBeDefined();
    const frame = takeOpen(tx, round.attemptId, link, { kind: 'tree.challenge', challenge: 'nonce',
      tree, header: header(round.attemptId) }, 'mock-build')!;
    consumeOpenPermit(tx, f.budget, frame.permit);
    return frame;
  });
  f.accept(frame);
  const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
  const session = { tree, driverLaunchId: 'host/' + role.roleId, vendorInstanceId: 'endpoint/' + role.roleId };
  const report = (data: Parameters<typeof ingestInterventionReport>[5], at = 1000) =>
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, tree, data, at));
  report({ kind: 'driver.roundOpenedV2', header: header('opened/' + role.roleId), openRequestId: frame.header.requestId,
    session, target, sourceRef: 'open/' + role.roleId, workspaceIdentity: { workspace, volumeId: 'volume', fileId: workspace.relativePath },
    runtime: { driverId: registration.driverId, platform: process.platform, authMode: registration.authMode, execution: host,
      configurationDigest: 'config', accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion } });
  const state = () => f.write(tx => readAccountStatus(tx, accountRef));
  const recovery = (now = 1000) => f.write(tx => readAccountRecovery(f.db, tx, role, scope, accountRef, now));
  function terminal(code: 'ACCOUNT_QUOTA_EXHAUSTED' | 'ACCOUNT_LOGIN_REQUIRED', receivedAt = 1000, requestId = 'failed') {
    const data: RoundTerminal = { kind: 'driver.terminal', header: header(requestId), target, state: 'failed', sourceRef: 'failure/' + role.roleId,
      error: { code, evidenceLevel: 'direct', vendorReason: 'mock official response' } };
    f.write(tx => {
      ingestInterventionReport(f.db, tx, f.budget, link, tree, data, receivedAt);
      recordTerminalAccountState(tx, data);
    });
  }
  function official(observedAtMs: number) {
    return { identity, state: { state: 'available' as const, accountRef, observedAtMs, sourceRef: 'reset/' + observedAtMs },
      session: { ...registration, accountRef, accountVersion: registered.version, tree, vendorSessionId: target.vendorSessionId } };
  }
  function recheck(next: WakeRequest, readOfficialStatus: Parameters<typeof recheckAccountWake>[2]['readOfficialStatus']) {
    return recheckAccountWake(f.db, next, { write: f.write, budget: f.budget, readOfficialStatus });
  }
  function mail(id: string) {
    expect(f.post(scope, id, workspace, role).status).toBe('received');
    expect(f.write(tx => tx.readRow(deliveryRef(id, role.roleId)))?.value.status).toBe('pending');
    expect(f.write(tx => tx.readRow(mailWakeupRef(role)))?.value).toMatchObject({ status: 'pending', messageId: id });
  }
  return { target, session, frame, accountRef, terminal, state, recovery, request, recheck, official, mail };
}

function count(f: Fixture, domain: string) {
  return Number(f.db.prepare('SELECT COUNT(*) AS n FROM current_rows WHERE domain=?').get(domain)?.n);
}

it('keeps every letter and redeems one wake per original account across repeated reports and concurrent recovery requests', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    const b = seat(f, ceo, global, office);
    a.terminal('ACCOUNT_QUOTA_EXHAUSTED');
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: b.target.round.attemptId }))?.value.state).toBe('inRound');
    b.terminal('ACCOUNT_LOGIN_REQUIRED');
    b.terminal('ACCOUNT_LOGIN_REQUIRED', 9000);
    const activeLoginItems = () => f.db.prepare(`SELECT value_json FROM current_rows WHERE domain='owner-inbox.item'
      AND value_json->>'$.kind'='execution.ACCOUNT_LOGIN_REQUIRED' AND value_json->>'$.status'='open'`).all();
    expect(activeLoginItems()).toHaveLength(1);
    for (const current of [a, b]) {
      const prefix = current.accountRef;
      current.mail(prefix + '/one');
      current.mail(prefix + '/two');
      expect(f.write(tx => prepareMailWake(f.db, tx, f.budget, current.request()))).toBeUndefined();
    }
    expect(a.recovery()).toMatchObject({ state: 'waiting', account: { state: 'exhausted' } });
    const bBefore = b.recovery();
    expect(getValidator('#/definitions/RecoveryStatus')(bBefore)).toBe(true);
    expect(bBefore).toMatchObject({ state: 'needsOfficialLogin', account: { state: 'loginRequired', observedAtMs: 1000 },
      session: b.target, pendingWakeId: b.accountRef + '/two' });
    const bWindow = { kind: 'accountWindow', scopeId: b.accountRef, windowId: 'w' } as const;
    const balance = () => f.write(tx => readLedger(tx, bWindow).value);
    const bBalance = balance();
    expect(count(f, 'budget.reservation')).toBe(2);

    const multiple = (current: typeof a) => Promise.all(
      [1, 2, 3].map(i => current.recheck(current.request(), async () => current.official(1000 + i))));
    const aResults = (await multiple(a)).filter(Boolean);
    expect(aResults).toHaveLength(1);
    expect(aResults[0]?.messageIds).toEqual([a.accountRef + '/one', a.accountRef + '/two']);
    expect(f.write(tx => tx.readRow({ domain: 'execution.accountRecovery', id: aResults[0]!.round.attemptId }))?.value)
      .toMatchObject({ accountRef: a.accountRef, session: a.target, tree: a.session.tree, identitySourceRef: 'verified/editor' });
    expect(b.recovery()).toMatchObject({ state: bBefore.state, account: bBefore.account, session: bBefore.session });
    expect(balance()).toEqual(bBalance);
    expect(b.session.vendorInstanceId).toBe('endpoint/ceo');
    expect(activeLoginItems()).toHaveLength(1);
    a.terminal('ACCOUNT_QUOTA_EXHAUSTED', 20_000, 'new-transport-request');
    expect(a.state().state).toBe('available');

    const bResults = (await multiple(b)).filter(Boolean);
    expect(bResults).toHaveLength(1);
    expect(bResults[0]?.messageIds).toEqual([b.accountRef + '/one', b.accountRef + '/two']);
    expect(activeLoginItems()).toEqual([]);
    expect(count(f, 'budget.reservation')).toBe(4);
  } finally { f.db.close(); }
});

it('keeps a scheduled occurrence pending during a cooldown and uses a sourced estimate when the window is missing', async () => {
  const f = fixture();
  const now = Date.parse('2026-11-01T02:30:00Z');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 1);
  try {
    const a = seat(f, editor, scope, studio);
    const rule = { ruleId: 'scheduled', scope, localTime: '2026-11-01T02:30:00', timeZone: 'UTC',
      overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Read incoming work' };
    expect(execute(f.writer, { target: editor, method: 'wakeups.schedule', params: rule,
      protocolMajor: 1, commandId: 'schedule' }, owner, triggerHandlers(() => now)['wakeups.schedule']).status).toBe('applied');
    f.write(tx => scanSchedules(f.db, tx, now, now, 'scan'));
    const [occurrence] = recoverWakeWork(f.db, now).occurrences;
    const request = { ...a.request(), occurrence: { id: occurrence!.occurrenceId, nowMs: now,
      boundary: () => true, commandVersions: { 'driver.openRoundV2': 1 } } };
    const sendStatus = (account: AccountReport['account']) => f.write(tx => recordDriverAccountState(tx, link, {
      kind: 'driver.accountState', header: header(account.sourceRef!), account, session: a.session, target: a.target,
    }));
    sendStatus({ accountRef: a.accountRef, state: 'cooldown', retryAtMs: now,
      observedAtMs: now - 1, sourceRef: '429' });
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, a.session.tree,
      { kind: 'driver.terminal', header: header('complete'), target: a.target, state: 'completed', sourceRef: 'completed' }, now - 1));
    expect(f.write(tx => prepareMailWake(f.db, tx, f.budget, request))).toBeUndefined();
    const readOccurrence = () => f.write(tx => tx.readRow(occurrenceRef(occurrence!.occurrenceId)))?.value;
    expect(readOccurrence()).toMatchObject({ status: 'pending' });
    clock.mockReturnValue(now);
    const sample = a.official(now);
    expect((await a.recheck(request, async () => ({ ...sample, state: { ...sample.state, state: 'unknown' } })))?.occurrence)
      .toMatchObject({ occurrenceId: occurrence!.occurrenceId, prompt: rule.prompt });
    expect(readOccurrence()).toMatchObject({ round: request.round });
    expect(f.write(tx => tx.readRow({ domain: 'budget.reservation', id: request.estimate.intentId }))?.value.basis)
      .toEqual(request.estimate.basis);
    expect(await a.recheck(request, async () => sample)).toBeUndefined();
    expect(count(f, 'budget.reservation')).toBe(2);
  } finally {
    clock.mockRestore();
    f.db.close();
  }
});

it('requires the original login and resumed session, and Continue still checks all three ledgers', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    a.terminal('ACCOUNT_LOGIN_REQUIRED');
    a.mail('queued');
    const probe = a.official(2000);
    const resume = () => a.recheck(a.request(), async () => probe);
    expect(await a.recheck(a.request(), async () => ({ ...probe, identity: { ...probe.identity, subjectId: 'other-user' } }))).toBeUndefined();
    expect(await a.recheck(a.request(), async () => ({ ...probe, session: { ...probe.session, vendorSessionId: 'other-thread' } }))).toBeUndefined();
    expect(a.state().state).toBe('loginRequired');
    for (const scope of [
      { kind: 'business', scopeId: 'a', currency: 'USD' },
      { kind: 'company', scopeId: company.companyId, currency: 'USD' },
      { kind: 'accountWindow', scopeId: a.accountRef, windowId: 'w' },
    ] satisfies LedgerScope[]) {
      const ref = { domain: 'budget.limit', id: ledgerId(scope) };
      f.write(tx => put(tx, ref, { scope, limit: 0 }));
      expect(await resume()).toBeUndefined();
      expect(count(f, 'budget.reservation')).toBe(1);
      f.write(tx => put(tx, ref, { scope, limit: 100 }));
    }
    expect((await resume())?.messageIds).toEqual(['queued']);
    expect(count(f, 'budget.reservation')).toBe(2);
  } finally { f.db.close(); }
});

it('keeps timed cooldown evidence, reports missing windows, and leaves an unconfirmed attempt pending', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    const retryAtMs = Date.now() + 60_000;
    const data: AccountReport = { kind: 'driver.accountState', header: header('rate-limit'), target: a.target, session: a.session,
      account: { accountRef: a.accountRef, state: 'cooldown', sourceRef: '429', observedAtMs: 1000, retryAtMs } };
    const report = (value: AccountReport['account']) =>
      f.write(tx => recordDriverAccountState(tx, link, { ...data, account: value }));
    report(data.account);
    report({ accountRef: a.accountRef, state: 'unknown', observedAtMs: 2000, sourceRef: 'missing-window' });
    expect(a.recovery(retryAtMs - 1)).toMatchObject({ state: 'waiting', account: data.account });
    expect(a.recovery(retryAtMs).state).toBe('rechecking');
    expect(a.state()).not.toHaveProperty('windows');
    a.mail('new');
    f.write(tx => recordRoundFailure(f.db, tx, { attemptId: a.target.round.attemptId, reason: 'lost connection' }));
    expect(await a.recheck(a.request(), async () => a.official(3000))).toBeUndefined();
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: a.target.round.attemptId }))?.value.state).toBe('needsReconciliation');
    expect(count(f, 'budget.reservation')).toBe(1);
    expect(a.state()).toEqual(data.account);
    const window = { accountRef: a.accountRef, windowId: 'w', usedBps: 8000,
      basis: { kind: 'reported' as const, observedAtMs: 900, sourceRef: 'window/900' } };
    report({ accountRef: a.accountRef, state: 'unknown', windows: [window], observedAtMs: 4000, sourceRef: 'window-read' });
    report({ accountRef: a.accountRef, state: 'unknown', windows: [{ ...window, usedBps: 0,
      basis: { ...window.basis, observedAtMs: 800, sourceRef: 'window/800' } }],
      observedAtMs: 5000, sourceRef: 'stale-window-read' });
    expect(a.state()).toEqual({ ...data.account, windows: [window] });
  } finally { f.db.close(); }
});
