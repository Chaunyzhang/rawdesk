import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ledgerId, readLedger } from '@rawdesk/budget/limits';
import { execute } from '@rawdesk/command-runtime/execute';
import type { ExecutionScope, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { AccountReport, AccountState, RoundTerminal } from '@rawdesk/contracts/driver';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { accountBindingChange, accountBindingRef, registerAccount } from '@rawdesk/occupancy/accounts';
import { readAccountStatus } from '@rawdesk/occupancy/account-status';
import { beginHandoff } from '@rawdesk/occupancy/handoff';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import { readAccountRecovery, recheckAccountWake, recordDriverAccountState, recordTerminalAccountState } from '../../../src/execution/account-recovery.js';
import { beginRoundReconnect, confirmRoundReconnect, consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport, recordRoundFailure } from '../../../src/execution/intervene.js';
import { reconcileAction } from '../../../src/execution/provider-requests.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { observeBackgroundTool } from '../../../src/execution/subagent-reports.js';
import { recoverWakeWork, scanSchedules, triggerHandlers } from '../../../src/execution/triggers.js';
import { deliveryRef, prepareMailWake, put, type WakeRequest } from '../../../src/execution/wake.js';
import { header, link, scope } from '../task-11/fixture.js';
import { account, ceo, company, editor, fixture, global, host, office, owner, repo, studio } from '../task-4/fixture.js';

type Fixture = ReturnType<typeof fixture>;

function seat(f: Fixture, role: RoleAddress, scope: ExecutionScope, workspace: WorkspaceRef,
  { configRef = role.roleId, verifyIdentity = true } = {}) {
  const registration = { execution: host, driverId: 'codex', authMode: 'subscription' as const, configRef };
  const identity = { registration, subjectId: 'subject/' + configRef, sourceRef: 'verified/' + configRef };
  const registered = f.write(tx => {
    const result = registerAccount(tx, { ...registration, ...(verifyIdentity && { identityEvidenceRef: identity.sourceRef }) },
      verifyIdentity ? identity : undefined);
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
  function driverState(observation: Omit<AccountState, 'accountRef'>) {
    return f.write(tx => recordDriverAccountState(tx, link, tree, { kind: 'driver.accountState',
      header: header(observation.sourceRef!), account: { ...observation, accountRef }, session, target }));
  }
  function mail(id: string) {
    expect(f.post(scope, id, workspace, role).status).toBe('received');
    expect(f.write(tx => tx.readRow(deliveryRef(id, role.roleId)))?.value.status).toBe('pending');
    expect(f.write(tx => tx.readRow(mailWakeupRef(role)))?.value).toMatchObject({ status: 'pending', messageId: id });
  }
  return { target, session, frame, accountRef, terminal, state, recovery, request, recheck, official, mail, driverState };
}

function count(f: Fixture, domain: string) {
  return Number(f.db.prepare('SELECT COUNT(*) AS n FROM current_rows WHERE domain=?').get(domain)?.n);
}

function openLoginItems(f: Fixture) {
  return f.db.prepare(`SELECT value_json FROM current_rows WHERE domain='owner-inbox.item'
    AND value_json->>'$.kind'='execution.ACCOUNT_LOGIN_REQUIRED' AND value_json->>'$.status'='open'`).all()
    .map(row => JSON.parse(String(row.value_json)));
}

function schedule(f: Fixture, now: number) {
  const rule = { ruleId: 'scheduled', scope, localTime: new Date(now).toISOString().slice(0, 19), timeZone: 'UTC',
    overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Read incoming work' };
  expect(execute(f.writer, { target: editor, method: 'wakeups.schedule', params: rule,
    protocolMajor: 1, commandId: 'schedule' }, owner, triggerHandlers(() => now)['wakeups.schedule']).status).toBe('applied');
  f.write(tx => scanSchedules(f.db, tx, now, now, 'scan'));
  const [occurrence] = recoverWakeWork(f.db, now).occurrences;
  return { id: occurrence!.occurrenceId, nowMs: now, boundary: () => true, commandVersions: { 'driver.openRoundV2': 1 } };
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
    expect(openLoginItems(f)).toHaveLength(1);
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
    const persistedSeat = () => f.write(tx => [
      tx.readRow({ domain: 'execution.hostSession', id: b.target.round.attemptId }),
      tx.readRow({ domain: 'occupancy.account', id: b.accountRef }),
      tx.readRow(accountBindingRef(ceo, global)),
    ]);
    const bSeat = persistedSeat();
    expect(bSeat).toMatchObject([
      { value: { vendorInstanceId: 'endpoint/ceo' } },
      { value: { accountRef: b.accountRef, registration: { identityEvidenceRef: 'verified/ceo' } } },
      { value: { role: ceo, selection: { accountRef: b.accountRef } } },
    ]);
    expect(count(f, 'budget.reservation')).toBe(2);

    const multiple = (current: typeof a) => Promise.all(
      [1, 2, 3].map(i => current.recheck(current.request(), async () => current.official(1000 + i))));
    const aResults = (await multiple(a)).filter(Boolean);
    const quotaId = JSON.stringify(['execution.ACCOUNT_QUOTA_EXHAUSTED', 'account', a.accountRef]);
    expect(f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id: quotaId }))?.value.status).toBe('resolved');
    expect(aResults).toHaveLength(1);
    expect(aResults[0]?.messageIds).toEqual([a.accountRef + '/one', a.accountRef + '/two']);
    expect(f.write(tx => tx.readRow({ domain: 'execution.accountRecovery', id: aResults[0]!.round.attemptId }))?.value)
      .toMatchObject({ accountRef: a.accountRef, session: a.target, tree: a.session.tree, identitySourceRef: 'verified/editor' });
    expect(b.recovery()).toMatchObject({ state: bBefore.state, account: bBefore.account, session: bBefore.session });
    expect(balance()).toEqual(bBalance);
    expect(persistedSeat()).toEqual(bSeat);
    expect(openLoginItems(f)).toHaveLength(1);
    a.terminal('ACCOUNT_QUOTA_EXHAUSTED', 20_000, 'new-transport-request');
    expect(a.state().state).toBe('available');

    const bResults = (await multiple(b)).filter(Boolean);
    expect(bResults).toHaveLength(1);
    expect(bResults[0]?.messageIds).toEqual([b.accountRef + '/one', b.accountRef + '/two']);
    expect(openLoginItems(f)).toEqual([]);
    expect(count(f, 'budget.reservation')).toBe(4);
  } finally { f.db.close(); }
});

it('keeps a scheduled occurrence pending during a cooldown and uses a sourced estimate when the window is missing', async () => {
  const f = fixture();
  const now = Date.parse('2026-11-01T02:30:00Z');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 1);
  try {
    const a = seat(f, editor, scope, studio);
    const occurrence = schedule(f, now);
    const request = { ...a.request(), occurrence };
    a.driverState({ state: 'cooldown', retryAtMs: now,
      observedAtMs: now - 1, sourceRef: '429' });
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, a.session.tree,
      { kind: 'driver.terminal', header: header('complete'), target: a.target, state: 'completed', sourceRef: 'completed' }, now - 1));
    expect(f.write(tx => prepareMailWake(f.db, tx, f.budget, request))).toBeUndefined();
    const readOccurrence = () => f.write(tx => tx.readRow(occurrenceRef(occurrence.id)))?.value;
    expect(readOccurrence()).toMatchObject({ status: 'pending' });
    clock.mockReturnValue(now);
    const sample = a.official(now);
    expect((await a.recheck(request, async () => ({ ...sample, state: { ...sample.state, state: 'unknown' } })))?.occurrence)
      .toMatchObject({ occurrenceId: occurrence.id, prompt: 'Read incoming work' });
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
      f.write(tx => recordDriverAccountState(tx, link, a.session.tree, { ...data, account: value }));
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

it('checks the earlier vendor session and its live tools after releasing an unsent attempt', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    f.finish(a.frame);
    a.mail('queued');
    const unsent = a.request();
    f.write(tx => {
      expect(prepareMailWake(f.db, tx, f.budget, unsent)).toBeDefined();
      recordRoundFailure(f.db, tx, { attemptId: unsent.round.attemptId, reason: 'no permit consumed' });
    });
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: unsent.round.attemptId }))?.value.state).toBe('released');
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: editor.roleId }))?.value.attemptId).toBe(unsent.round.attemptId);
    const resource = { target: a.target, kind: 'tool' as const, state: 'live' as const,
      requestId: 'background-tool', sourceRef: 'background-start' };
    f.write(tx => observeBackgroundTool(tx, resource));
    const sample = a.official(2000);
    const resume = () => a.recheck(a.request(), async () => sample);
    expect(a.recovery()).toMatchObject({ session: a.target, blockers: [resource] });
    expect(await resume()).toBeUndefined();
    f.write(tx => observeBackgroundTool(tx, resource, 'background-end'));
    expect(await a.recheck(a.request(), async () => ({ state: sample.state, identity: sample.identity }))).toBeUndefined();
    expect((await resume())?.messageIds).toEqual(['queued']);
  } finally { f.db.close(); }
});

it('lets a terminated attempt resume after the caller explicitly abandons reconciliation', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    const { round } = a.target;
    a.mail('queued');
    f.write(tx => recordRoundFailure(f.db, tx, { attemptId: round.attemptId, reason: 'host lost' }));
    const probe = vi.fn(async () => a.official(2000));
    expect(await a.recheck(a.request(), probe)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(execute(f.writer, { target: editor, protocolMajor: 1, commandId: 'abandon', method: 'actions.reconcile',
      params: { round, originalRequestId: a.frame.permit.intentId, disposition: 'abandon' } }, owner, reconcileAction(f.db)))
      .toMatchObject({ result: { state: 'abandoned' } });
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId }))?.value.state).toBe('terminated');
    expect((await a.recheck(a.request(), probe))?.messageIds).toEqual(['queued']);
    expect(probe).toHaveBeenCalledOnce();
  } finally { f.db.close(); }
});

it('leaves the wake pending when a placement handoff starts during the account probe', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    const { round } = a.target;
    a.driverState({ state: 'available', sourceRef: 'available', observedAtMs: 900 });
    f.finish(a.frame);
    a.mail('queued');
    expect(await a.recheck(a.request(), async () => {
      f.write(tx => tx.apply(beginHandoff(tx, {
        handoffId: 'handoff', commandId: 'close', role: editor, generation: round.occupancyGeneration,
        operator: owner, operation: 'close', state: 'pendingHandoff',
        outgoing: { execution: host, sessionId: round.sessionId, attemptId: round.attemptId, trees: [a.session.tree] },
        sourceWatermark: tx.commitSequence,
      })));
      return a.official(2000);
    })).toBeUndefined();
    expect(a.recovery()).toMatchObject({ state: 'rechecking', pendingWakeId: 'queued' });
    const probe = vi.fn(async () => a.official(3000));
    expect(await a.recheck(a.request(), probe)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(a.state().sourceRef).toBe('available');
    expect(count(f, 'budget.reservation')).toBe(1);
  } finally { f.db.close(); }
});

it('accepts the original host observation drained after reconnect on the authenticated tree', () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    const { round } = a.target;
    const { attemptId } = round;
    const { request, permit } = f.write(tx => beginRoundReconnect(tx, attemptId, 'replacement-engine'));
    const resumedLink = { ...link, engineLaunchId: request.header.engineLaunchId, connectionGeneration: request.header.connectionGeneration };
    const original = f.write(tx => tx.readRow({ domain: 'execution.send', id: attemptId }))!.value.identity as TreeIdentityReport;
    const tree = a.session.tree;
    f.write(tx => confirmRoundReconnect(tx, attemptId, resumedLink,
      { ...original, header: request.header, challenge: request.challenge, activeRound: round },
      { kind: 'driver.checkpoint', tree, header: request.header, challenge: request.challenge, driverLaunchId: 'replacement-host',
        positions: [], liveRound: { consumptionId: permit.consumptionId, target: a.target, pendingRequests: [] } }));
    const report: AccountReport = { kind: 'driver.accountState', header: { ...request.header, requestId: 'drained-account' },
      target: a.target, session: a.session,
      account: { accountRef: a.accountRef, state: 'cooldown', observedAtMs: 1000, retryAtMs: 2000, sourceRef: 'old-host-429' } };
    expect(() => f.write(tx => recordDriverAccountState(tx, resumedLink, { ...tree, treeId: 'other-tree' }, report))).toThrow();
    expect(a.state().state).toBe('unknown');
    expect(f.write(tx => recordDriverAccountState(tx, resumedLink, tree, report))).toEqual(report.account);
    const current = { ...report, session: { ...a.session, driverLaunchId: 'replacement-host' },
      account: { ...report.account, observedAtMs: 3000, retryAtMs: 4000, sourceRef: 'new-host-429' } };
    expect(f.write(tx => recordDriverAccountState(tx, resumedLink, tree, current))).toEqual(current.account);
  } finally { f.db.close(); }
});

it('retains the strictest overlapping cooldown, including equal-time and indefinite 429s', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    a.driverState({ state: 'cooldown', observedAtMs: 1000, retryAtMs: 2000, sourceRef: 'first-429' });
    a.driverState({ state: 'cooldown', observedAtMs: 1100, retryAtMs: 1800, sourceRef: 'shorter-429' });
    expect(a.state()).toMatchObject({ retryAtMs: 2000, sourceRef: 'first-429' });
    a.driverState({ state: 'cooldown', observedAtMs: 1000, retryAtMs: 2500, sourceRef: 'same-time-longer-429' });
    expect(a.state()).toMatchObject({ retryAtMs: 2500, sourceRef: 'same-time-longer-429' });
    a.driverState({ state: 'cooldown', observedAtMs: 2500, retryAtMs: 2600, sourceRef: 'new-window-429' });
    expect(a.state()).toMatchObject({ retryAtMs: 2600, sourceRef: 'new-window-429' });
    a.driverState({ state: 'cooldown', observedAtMs: 2500, sourceRef: 'indefinite-429' });
    a.driverState({ state: 'cooldown', observedAtMs: 2700, retryAtMs: 2800, sourceRef: 'short-429' });
    expect(a.state()).toEqual({ accountRef: a.accountRef, state: 'cooldown', observedAtMs: 2500, sourceRef: 'indefinite-429' });
    a.driverState({ state: 'cooldown', observedAtMs: 2800, retryAtMs: 2500, sourceRef: 'expired-during-indefinite-429' });
    expect(a.state()).toEqual({ accountRef: a.accountRef, state: 'cooldown', observedAtMs: 2500, sourceRef: 'indefinite-429' });

    f.finish(a.frame);
    a.mail('queued-for-recovery');
    expect((await a.recheck(a.request(), async () => a.official(3000)))?.messageIds).toEqual(['queued-for-recovery']);
    const newCooldown = { state: 'cooldown' as const, observedAtMs: 4000, retryAtMs: 5000, sourceRef: 'after-recovery-429' };
    a.driverState(newCooldown);
    a.driverState({ state: 'cooldown', observedAtMs: 2500, sourceRef: 'indefinite-429' });
    expect(a.state()).toEqual({ accountRef: a.accountRef, ...newCooldown });
    a.driverState({ state: 'cooldown', observedAtMs: 4100, retryAtMs: 3900, sourceRef: 'expired-during-long-429' });
    expect(a.state()).toEqual({ accountRef: a.accountRef, ...newCooldown });

    a.driverState({ state: 'cooldown', observedAtMs: 5000, retryAtMs: 5000, sourceRef: 'zero-duration-429' });
    a.driverState({ state: 'cooldown', observedAtMs: 5000, retryAtMs: 6000, sourceRef: 'same-time-upgrade-429' });
    expect(a.state()).toMatchObject({ observedAtMs: 5000, retryAtMs: 6000, sourceRef: 'same-time-upgrade-429' });
  } finally { f.db.close(); }
});

it('merges a Codex unknown window report while retaining the available state and its source', () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    a.driverState({ state: 'available', observedAtMs: 1000, sourceRef: 'official-available' });
    const before = a.state();
    const window = { accountRef: a.accountRef, windowId: 'w', usedBps: 1200,
      basis: { kind: 'reported' as const, observedAtMs: 2000, sourceRef: 'codex-window' } };
    a.driverState({ state: 'unknown', observedAtMs: 2000, sourceRef: 'codex-window', windows: [window] });
    expect(a.state()).toEqual({ ...before, windows: [window] });
    expect(a.recovery()).toMatchObject({ state: 'available' });
  } finally { f.db.close(); }
});

it('rejects incompatible input before probing and rechecks the selected workspace after probing', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    f.finish(a.frame);
    a.mail('first-root');
    const { roleInput, ...requested } = a.request();
    const noProbe = vi.fn(async () => a.official(2000));
    const { round } = requested;
    expect(await a.recheck({ ...requested, round: { ...round, sessionId: 'stale' } }, noProbe)).toBeUndefined();
    expect(await a.recheck({ ...requested, round: { ...round, occupancyGeneration: 99 } }, noProbe)).toBeUndefined();
    expect(await a.recheck({ ...requested, roleInput: { ...roleInput!, workspace: studio } }, noProbe)).toBeUndefined();
    expect(noProbe).not.toHaveBeenCalled();
    expect(await a.recheck(requested, async () => {
      f.write(tx => {
        const ref = deliveryRef('first-root', editor.roleId);
        put(tx, ref, { ...tx.readRow(ref)!.value, status: 'consumed' });
      });
      expect(f.post(scope, 'changed-root', studio, editor).status).toBe('received');
      return a.official(2000);
    })).toBeUndefined();
    expect(a.state().state).toBe('unknown');
    expect(count(f, 'budget.reservation')).toBe(1);
  } finally { f.db.close(); }
});

it('creates one login reminder without a signed-in identity and reopens it under the current business', async () => {
  const f = fixture();
  try {
    const previous = seat(f, ceo, global, office, { configRef: 'shared' });
    const current = seat(f, editor, scope, repo, { configRef: 'shared' });
    expect(current.accountRef).toBe(previous.accountRef);
    f.finish(previous.frame);
    previous.mail('resume-ceo');
    const expired = (a: typeof previous, observedAtMs: number) => async () => ({
      state: { accountRef: a.accountRef, state: 'loginRequired' as const, observedAtMs, sourceRef: 'login/' + observedAtMs },
    });
    expect(await previous.recheck(previous.request(), expired(previous, 1000))).toBeUndefined();
    expect(await previous.recheck(previous.request(), expired(previous, 1000))).toBeUndefined();
    const [first] = openLoginItems(f);
    expect(openLoginItems(f)).toHaveLength(1);
    expect(first).toMatchObject({ sourceRole: ceo, scope: 'company', conversationId: 'desk/ceo' });
    expect(previous.state().state).toBe('loginRequired');
    current.terminal('ACCOUNT_LOGIN_REQUIRED', 1500);
    expect(openLoginItems(f)).toMatchObject([{ itemId: first.itemId }]);
    expect(count(f, 'budget.reservation')).toBe(2);
    expect((await previous.recheck(previous.request(), async () => previous.official(2000)))?.messageIds).toEqual(['resume-ceo']);
    expect(openLoginItems(f)).toEqual([]);
    current.mail('resume-editor');
    expect(await current.recheck(current.request(), expired(current, 3000))).toBeUndefined();
    expect(await current.recheck(current.request(), expired(current, 3000))).toBeUndefined();
    expect(openLoginItems(f)).toMatchObject([{ itemId: first.itemId, sourceRole: editor, scope: 'business',
      businessId: scope.businessId, conversationId: 'desk/editor', sourceId: 'login/3000' }]);
    expect(count(f, 'budget.reservation')).toBe(3);
  } finally { f.db.close(); }
});

it('links a login reminder to the selected occurrence even when the role has pending mail', async () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, studio);
    f.finish(a.frame);
    a.mail('mail-origin');
    const occurrence = schedule(f, Date.parse('2026-11-01T02:30:00Z'));
    expect(await a.recheck({ ...a.request(), occurrence }, async () => ({
      state: { accountRef: a.accountRef, state: 'loginRequired', observedAtMs: 1000, sourceRef: 'scheduled-login' },
    }))).toBeUndefined();
    expect(openLoginItems(f)).toMatchObject([{ sourceRole: editor, conversationId: 'owner/editor', sourceId: 'scheduled-login' }]);
    expect(f.write(tx => tx.readRow(occurrenceRef(occurrence.id)))?.value.status).toBe('pending');
    expect(f.write(tx => tx.readRow(mailWakeupRef(editor)))?.value).toMatchObject({ conversationId: 'desk/editor', status: 'pending' });
  } finally { f.db.close(); }
});

it('shows a pending wake as rechecking when its bound account has no verified identity', () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo, { verifyIdentity: false });
    f.write(tx => tx.apply({ rows: [{ ref: { domain: 'execution.hostCommands', id: a.session.tree.launchId },
      expectedVersion: 0, next: { version: 1, value: { tree: a.session.tree, commandVersions: { 'driver.accountIdentityAnchor': 1 } } } }] }));
    a.driverState({ state: 'available', observedAtMs: 1000, sourceRef: 'available' });
    f.finish(a.frame);
    a.mail('queued');
    expect(a.recovery()).toMatchObject({ state: 'rechecking', pendingWakeId: 'queued', account: { state: 'available' } });
  } finally { f.db.close(); }
});
