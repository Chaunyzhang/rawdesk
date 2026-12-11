import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { ExecutionScope, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { AccountState, RoundTerminal } from '@rawdesk/contracts/driver';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { readAccountStatus } from '@rawdesk/occupancy/account-status';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { readAccountRecovery, recheckAccountWake, recordDriverAccountState, recordTerminalAccountState } from '../../src/execution/account-recovery.js';
import { consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { deliveryRef, prepareMailWake, type WakeRequest } from '../../src/execution/wake.js';
import { header, link } from './role-commands.js';
import { account, type fixture, host } from './world.js';

type Fixture = ReturnType<typeof fixture>;

export function seat(f: Fixture, role: RoleAddress, scope: ExecutionScope, workspace: WorkspaceRef,
  { configRef = role.roleId, verifyIdentity = true, bindingScope = scope } = {}) {
  const registration = { execution: host, driverId: 'codex', authMode: 'subscription' as const, configRef };
  const identity = { registration, subjectId: 'subject/' + configRef, sourceRef: 'verified/' + configRef };
  const registered = f.write(tx => {
    const result = registerAccount(tx, { ...registration, ...(verifyIdentity && { identityEvidenceRef: identity.sourceRef }) },
      verifyIdentity ? identity : undefined);
    tx.apply(result.changes);
    tx.apply(accountBindingChange({ role, scope: bindingScope, occupancyGeneration: 0, version: 1,
      selection: { accountRef: result.result.accountRef, driverId: registration.driverId } }));
    return result.result;
  });
  const { accountRef } = registered;
  const roleInput = f.write(tx => settingsFor(tx, role, { scope, workspace }));
  const occupant = f.write(tx => prepareRoleSession(f.db, tx, role, roleInput,
    { ...account, accountRef, accountConfigVersion: String(registered.version) }, { hotReload: true }))!;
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
  f.accept(frame, false);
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
  function mail(id: string, mailScope = scope, mailWorkspace = workspace) {
    expect(f.post(mailScope, id, mailWorkspace, role).status).toBe('received');
    expect(f.write(tx => tx.readRow(deliveryRef(id, role.roleId)))?.value.status).toBe('pending');
    expect(f.write(tx => tx.readRow(mailWakeupRef(role)))?.value).toMatchObject({ status: 'pending', messageId: id });
  }
  return { target, session, frame, accountRef, terminal, state, recovery, request, recheck, official, mail, driverState };
}

export function openLoginItems(f: Fixture) {
  return f.db.prepare(`SELECT value_json FROM current_rows WHERE domain='owner-inbox.item'
    AND value_json->>'$.kind'='execution.ACCOUNT_LOGIN_REQUIRED' AND value_json->>'$.status'='open'`).all()
    .map(row => JSON.parse(String(row.value_json)));
}
