import { retryHintRef } from './dispatch-retry.js';
import { automaticSince, discoveredLogin, type LaunchProfile } from './account-config.js';
import type { BudgetSource } from '@rawdesk/budget/limits';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { localFailure } from '@rawdesk/device-transport/local';
import { recoverWakeWork } from './triggers.js';
import type { HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import type { AccountReport, AccountState, RoundTerminal, TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { type LocalAgent, type RecoveryStatus, type RegisteredAccount } from '@rawdesk/contracts/harness';
import type { RoundAttempt, WindowReading } from '@rawdesk/contracts/round';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type BudgetPort } from '@rawdesk/command-runtime/round-ports';
import { accountStatusRef, observeAccountStatus, readAccountStatus } from '@rawdesk/occupancy/account-status';
import { readRegisteredAccount, seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { placementRef } from '@rawdesk/occupancy/attempt';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { agentName, clearReminder, failureBody, openReminder, organizationName } from '@rawdesk/owner-inbox/system-messages';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { roleAgent, type AppointedRoleInput, type RoundAppointment } from './role-agent.js';
import { sameVendorRound } from './ingest.js';
import { confirmedProviderHost, observeProviderSession, witnessedProviderSession } from './provider-requests.js';
import { sessionResources } from './subagent-reports.js';
import { attemptRef, intentRef, nextMailSelection, occurrenceSelection, put, type MailIntent, type WakeRequest } from './wake.js';

const loginKind = 'execution.ACCOUNT_LOGIN_REQUIRED';
const quotaKind = 'execution.ACCOUNT_QUOTA_EXHAUSTED';
const reminderId = (kind: typeof loginKind | typeof quotaKind, accountRef: string) => JSON.stringify([kind, 'account', accountRef]);
const vendorRound = (tx: TransactionReader, id: string) =>
  tx.readRow({ domain: 'execution.vendorRound', id })?.value as VendorRoundRef | undefined;

type Origin = { role: RoleAddress; scope: ExecutionScope; conversationId: string; attemptId?: string };

function budgetWindowSource(tx: TransactionReader, origin: Origin, accountRef: string, sourceRef?: string): BudgetSource {
  const intent = origin.attemptId ? tx.readRow(intentRef(origin.attemptId))?.value as MailIntent | undefined : undefined;
  const reservation = intent ? tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value as { permit?: { consumptionId?: string; intentId?: string } } | undefined : undefined;
  const intentId = intent?.intentId ?? reservation?.permit?.intentId ?? sourceRef ?? 'account/' + accountRef;
  const consumptionId = reservation?.permit?.consumptionId ?? (origin.attemptId ? 'round/' + origin.attemptId : 'account/' + accountRef);
  return {
    role: origin.role, worldId: origin.scope.worldId, scope: origin.scope.scope,
    ...(origin.scope.scope === 'node' && { scopeId: origin.scope.scopeId }),
    intentId, consumptionId, sourceId: sourceRef ?? intentId,
  };
}

function applyObservedWindows(
  tx: WriteTransaction, accountRef: string, windows: readonly WindowReading[] | undefined,
  origin?: Origin, sourceRef?: string, budget?: BudgetPort,
) {
  if (!windows?.length || readRegisteredAccount(tx, accountRef)?.account.registration.authMode === 'apiKey') return;
  const port = budget?.observeWindows ? budget : createBudgetPort();
  const source = origin ? budgetWindowSource(tx, origin, accountRef, sourceRef ?? windows[0]?.basis.sourceRef) : undefined;
  tx.apply(port.observeWindows!(tx, accountRef, windows, source));
}

function writeObservation(tx: WriteTransaction, observed: AccountState, origin?: Origin, authenticated?: boolean,
  budget?: BudgetPort, failure = false) {
  const { account, changes } = observeAccountStatus(tx, observed, authenticated);
  if (changes.rows.length) tx.apply(changes);
  if (account.sourceRef !== observed.sourceRef) return account;
  for (const kind of [loginKind, quotaKind] as const) {
    const itemId = reminderId(kind, account.accountRef);
    const active = kind === loginKind ? account.state === 'loginRequired' : account.state === 'exhausted';
    if (origin && failure && active && tx.readRow({ domain: 'owner-inbox.item', id: itemId })?.value.status !== 'open') {
      const role = organizationName(tx, 'role', origin.role.roleId) ?? '这个岗位';
      tx.apply(openReminder(tx, { ...origin.scope, sourceRole: origin.role, conversationId: origin.conversationId,
        sourceId: observed.sourceRef ?? itemId, status: 'open', itemId, kind, visibility: 'owner',
        body: failureBody(kind, role, agentName(tx, account.accountRef)) }, account));
    } else if (account.state === 'available' || kind === loginKind && authenticated) {
      const rows = clearReminder(tx, itemId, kind, tx.readRow({ domain: 'owner-inbox.item', id: itemId })?.version);
      if (rows.length) tx.apply({ rows });
    }
  }
  applyObservedWindows(tx, account.accountRef, observed.windows, origin, observed.sourceRef, budget);
  return account;
}

export function discoveryObservation(accountRef: string, agent: LocalAgent): AccountState {
  const sample = agent.observation;
  if (!sample) return { accountRef, state: 'unknown' };
  return { ...sample, accountRef, ...(sample.windows && { windows: sample.windows.map(window => ({ ...window, accountRef })) }) };
}

export function observeDiscoveredLogin(tx: WriteTransaction, root: string, account: RegisteredAccount,
  role?: RoleAddress, scope?: ExecutionScope) {
  const found = discoveredLogin(root, account);
  if (!found?.agent.observation) return;
  const observed = discoveryObservation(account.accountRef, found.agent);
  const origin = role && scope ? { role, scope, conversationId: 'owner/' + role.roleId } : undefined;
  const status = writeObservation(tx, observed, origin, found.agent.authenticated);
  if (found.balance && status.sourceRef === observed.sourceRef)
    applyAccountBalance(tx, account.accountRef, { ...found.balance, state: observed });
  return status.state;
}

export function recordTerminalAccountState(tx: WriteTransaction, report: RoundTerminal, root?: string) {
  const { attemptId } = report.target.round;
  const receipt = tx.readRow({ domain: 'execution.report', id: JSON.stringify([attemptId, report.header.requestId]) })?.value;
  const fact = receipt?.fact as Omit<RoundTerminal, 'header'> | undefined;
  const error = fact?.error;
  if (fact?.kind !== 'driver.terminal' || fact.sourceRef !== report.sourceRef ||
      error?.evidenceLevel !== 'direct') return;
  const states = { ACCOUNT_LOGIN_REQUIRED: 'loginRequired', ACCOUNT_QUOTA_EXHAUSTED: 'exhausted' } as const;
  if (error.code === 'VENDOR_ERROR') return;
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  const original = tx.readRow({ domain: 'execution.finalEvidence', id: JSON.stringify([attemptId, 'result', fact.sourceRef, null]) })?.value;
  if (!attempt || !intent || attempt.terminalSourceId !== fact.sourceRef || typeof original?.occurredAtMs !== 'number') return;
  const snapshot = readOriginalAccountSnapshot(tx, intent.round);
  if (!snapshot || !originalLoginIsCurrent(tx, snapshot)) return;
  const { role } = intent.round;
  const registration = snapshot.account?.registration;
  // Only the original terminal transaction can request a switch. Neither a
  // replay nor any out-of-turn status/usage observation is a trigger.
  if (registration?.authMode === 'subscription' && registration.execution.instanceId === tx.world.instanceId &&
      registration.execution.deviceId === tx.world.deviceId && fact.state === 'failed' &&
      error.code === 'ACCOUNT_QUOTA_EXHAUSTED' && (registration.driverId !== 'claude' || error.quotaConfirmed === true) &&
      !error.rateLimited && !/\b429\b/.test(error.vendorReason) &&
      receipt?.commitSequence === tx.commitSequence && !intent.summary &&
      ['codex', 'claude', 'agy'].includes(registration.driverId) && root && automaticSince(root) !== undefined) {
    const process = registration.driverId === 'agy' && tx.readRow({ domain: 'execution.agyProcess', id: role.roleId })?.value;
    put(tx, { domain: 'execution.pendingAccountSwitch', id: role.roleId }, {
      attemptId, role, accountRef: attempt.binding.accountRef, driverId: registration.driverId,
      ...(process && process.launchId === intent.tree.launchId && { startedAt: process.startedAt }),
      failedAtMs: original.occurredAtMs, ...(error.retryAtMs && { retryAtMs: error.retryAtMs }),
    });
  }
  return writeObservation(tx, { accountRef: attempt.binding.accountRef, state: states[error.code],
    sourceRef: fact.sourceRef, observedAtMs: original.occurredAtMs },
    { role, attemptId, scope: snapshot.scope, conversationId: intent.conversationId },
    error.code === 'ACCOUNT_LOGIN_REQUIRED' ? false : undefined, undefined, true);
}

// The typed report is attached to a verified original send. It is account
// evidence only, so it cannot acknowledge input or reconcile the attempt.
export function recordDriverAccountState(tx: WriteTransaction, link: AuthenticatedRoundLink, tree: TreeRef, report: AccountReport, db?: DatabaseSync,
  budget?: BudgetPort) {
  if (!getValidator('#/definitions/AccountReport')(report) || checkInboundHeader(link, report.header) ||
      link.local.deviceId !== tx.world.deviceId || link.local.instanceId !== tx.world.instanceId)
    throw new Error('Invalid account report');
  const { attemptId, role } = report.target.round;
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  let original = vendorRound(tx, attemptId);
  const hostRef = { domain: 'execution.hostSession', id: attemptId };
  // Claude emits system/init only once per hot session. Its first event on a later prompt
  // can be quota evidence, before either the input echo or model activity.
  if (db && !tx.readRow(hostRef) && intent && attempt && equal(intent.round, report.target.round) &&
      equal(intent.tree, tree) && equal(tree, report.session.tree) && equal(attempt.binding.execution, link.peer) &&
      attempt.binding.accountRef === report.account.accountRef && tx.readRow({ domain: 'execution.send', id: attemptId })?.value.identity) {
    const previous = db.prepare(`SELECT v.value_json FROM current_rows h JOIN current_rows v ON v.id=h.id AND v.domain='execution.vendorRound'
      WHERE h.domain='execution.hostSession' AND h.value_json->>'$.tree.launchId'=? AND v.value_json->>'$.round.sessionId'=?
      AND v.value_json->>'$.vendorSessionId'=? ORDER BY h.commit_sequence DESC LIMIT 1`)
      .get(tree.launchId, intent.round.sessionId, report.target.vendorSessionId);
    const prior = previous && JSON.parse(String(previous.value_json)) as VendorRoundRef | undefined;
    const old = prior && tx.readRow(attemptRef(prior.round.attemptId))?.value as RoundAttempt | undefined;
    const priorHost = prior && tx.readRow({ ...hostRef, id: prior.round.attemptId })?.value;
    if (prior && old && priorHost && equal(prior.round.role, role) && prior.round.occupancyGeneration === intent.round.occupancyGeneration &&
        prior.vendorConnectionGeneration === report.target.vendorConnectionGeneration && old.binding.accountRef === report.account.accountRef &&
        old.binding.accountConfigVersion === attempt.binding.accountConfigVersion &&
        equal(priorHost.tree, tree) && priorHost.vendorInstanceId === report.session.vendorInstanceId &&
        (witnessedProviderSession(tx, prior.round.attemptId, report.session) || confirmedProviderHost(tx, attemptId, report.session))) {
      observeProviderSession(tx, attemptId, tree, report.session);
      if (!original) {
        original = report.target;
        put(tx, { domain: 'execution.vendorRound', id: attemptId }, original);
      }
    }
  }
  if (!attempt || !intent || !original || !sameVendorRound(original, report.target) ||
      !equal(tree, intent.tree) || !equal(intent.tree, report.session.tree) ||
      !witnessedProviderSession(tx, attemptId, report.session) ||
      !equal(attempt.binding.execution, link.peer) || attempt.binding.accountRef !== report.account.accountRef)
    throw new Error('Account report does not match the original round');
  const snapshot = readOriginalAccountSnapshot(tx, report.target.round);
  if (!snapshot || !originalLoginIsCurrent(tx, snapshot)) return readAccountStatus(tx, report.account.accountRef);
  if (!report.account.sourceRef || report.account.observedAtMs === undefined) {
    if (!report.account.windows?.length) return readAccountStatus(tx, report.account.accountRef);
    applyObservedWindows(tx, report.account.accountRef, report.account.windows,
      { role, attemptId, scope: snapshot.scope, conversationId: intent.conversationId }, undefined, budget);
    return readAccountStatus(tx, report.account.accountRef);
  }
  if (!attempt.terminalSourceId && (report.account.state === 'cooldown' || report.account.state === 'exhausted'))
    put(tx, retryHintRef(attemptId), report.account);
  return writeObservation(tx, report.account, { role, attemptId, scope: snapshot.scope, conversationId: intent.conversationId },
    undefined, budget, true);
}

type SessionEvidence = Pick<VendorRoundRef, 'vendorSessionId'> & {
  vendorConnectionGeneration?: number;
  tree: TreeRef;
  accountRef: string;
  accountVersion: number;
} & Pick<RegisteredAccount['registration'], 'execution' | 'configRef' | 'driverId' | 'authMode'>;
export type OfficialObservation = Pick<AccountBudgetState, 'ordinaryUsageAllowed' | 'credits'> & {
  authenticated?: boolean;
  session: SessionEvidence;
  state: AccountState;
};

export function latestVendorRound(db: DatabaseSync, role: RoleAddress, sessionId: string, generation: number) {
  const rows = db.prepare(`SELECT value_json FROM current_rows WHERE domain='execution.vendorRound'
    AND value_json->>'$.round.role.roleId'=? AND value_json->>'$.round.sessionId'=?
    AND value_json->>'$.round.occupancyGeneration'=? ORDER BY commit_sequence DESC, id DESC`)
    .iterate(role.roleId, sessionId, generation);
  for (const row of rows) {
    const session = JSON.parse(String(row.value_json)) as VendorRoundRef;
    if (equal(session.round.role, role)) return session;
  }
}

function recoveryAgent(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope) {
  const agent = roleAgent(tx, role, scope, true);
  if (agent.source === 'missing') return;
  if (agent.binding && equal(agent.binding.role, role) && equal(agent.binding.scope, agent.selectionScope)) return { ...agent, binding: agent.binding };
}

function recoverySession(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope, accountRef: string) {
  if (role.worldId !== tx.world.worldId || scope.worldId !== role.worldId ||
      role.deviceId !== tx.world.deviceId || role.instanceId !== tx.world.instanceId) return;
  if (tx.readRow(placementRef(role))?.value.state === 'pendingHandoff') return;
  const agent = recoveryAgent(tx, role, scope);
  if (agent?.source !== 'explicit' || agent.account.accountRef !== accountRef) return;
  const { current } = occupancyOf(tx, role, false);
  if (!current || !equal(current.role, role) ||
      typeof current.sessionId !== 'string' || typeof current.occupancyGeneration !== 'number' ||
      current.accountRef !== agent.account.accountRef) return;
  const session = latestVendorRound(db, role, current.sessionId, current.occupancyGeneration);
  if (session) {
    const original = readOriginalAccountSnapshot(tx, session.round);
    if (!original || original.binding.accountRef !== agent.account.accountRef ||
        !equal(original.binding.execution, agent.execution) || current.accountConfigVersion !== original.binding.accountConfigVersion ||
        (original.account && !equal(original.account, agent.account)) ||
        (original.appointment && (original.appointment.version !== agent.version || !equal(original.appointment.scope, agent.selectionScope)))) return;
  }
  return session;
}

function applyAccountBalance(tx: WriteTransaction, accountRef: string, observed: Pick<OfficialObservation, 'state' | 'ordinaryUsageAllowed' | 'credits'>) {
  const { ordinaryUsageAllowed, credits, state } = observed;
  const ref = accountStatusRef(accountRef);
  const row = tx.readRow(ref)?.value;
  if (!row || row.sourceRef !== state.sourceRef || (ordinaryUsageAllowed == null && !credits)) return;
  const next = { ...row, ...(ordinaryUsageAllowed != null && { ordinaryUsageAllowed }), ...(credits && { credits }) };
  if (equal(row, next)) return;
  put(tx, ref, next);
}

export const accountProfileSnapshotRef = (binding: Pick<LaunchProfile, 'accountRef' | 'accountConfigVersion'>) =>
  ({ domain: 'backups.configuration', id: JSON.stringify(['account', binding.accountRef, binding.accountConfigVersion]) });

export interface OriginalAccountSnapshot {
  intent: MailIntent;
  binding: RoundAttempt['binding'];
  scope: ExecutionScope;
  appointment?: RoundAppointment;
  profile?: LaunchProfile;
  account?: RegisteredAccount;
}

// Re-read by original round ID. A new appointment cannot supply any part of an old admission.
export function readOriginalAccountSnapshot(tx: TransactionReader, round: MailIntent['round']): OriginalAccountSnapshot | undefined {
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt | undefined;
  const binding = attempt?.binding;
  if (!intent || !binding || !equal(intent.round, round) || !equal(binding.round, round) ||
      !equal(binding.execution, intent.execution) || attempt?.tree && !equal(attempt.tree, intent.tree)) return;
  let scope: ExecutionScope;
  try { scope = readExecutionScope(tx.world.worldId, binding); } catch { return; }
  const expectedRoleScope = seatExecutionScope(round.role, scope);
  if (intent.scope && !equal(intent.scope, scope) || intent.roleInput &&
      (!equal(intent.roleInput.scope, expectedRoleScope) || !equal(intent.roleInput.workspace, intent.workspace))) return;
  const contents = !intent.launchProfile && tx.readRow(accountProfileSnapshotRef(binding))?.value.contents;
  let profile = intent.launchProfile;
  if (!profile && typeof contents === 'string') {
    try { profile = JSON.parse(contents); } catch { return; }
    if (!profile) return;
  }
  if (profile && (profile.accountRef !== binding.accountRef || profile.accountConfigVersion !== binding.accountConfigVersion)) return;
  const peer = tx.readRow({ domain: 'execution.peerOpenContext', id: round.attemptId })?.value.account as RegisteredAccount | undefined;
  const frozen = profile?.account ?? peer;
  const saved = readRegisteredAccount(tx, binding.accountRef);
  const account = frozen ?? (saved && !saved.suspectedIdentitySourceRef && String(saved.account.version) === binding.accountConfigVersion
    ? saved.account : undefined);
  if (account && (account.accountRef !== binding.accountRef || !equal(account.registration.execution, binding.execution) ||
      !profile?.account && String(account.version) !== binding.accountConfigVersion)) return;
  const appointment = (intent.roleInput as AppointedRoleInput | undefined)?.appointment;
  if (appointment && (appointment.accountRef !== binding.accountRef || !equal(appointment.agent.execution, binding.execution) ||
      account && appointment.agent.driverId !== account.registration.driverId)) return;
  return { intent, binding, scope, ...(appointment && { appointment }), ...(profile && { profile }), ...(account && { account }) };
}

export function samplingAccount(tx: TransactionReader, intent: MailIntent) {
  const original = readOriginalAccountSnapshot(tx, intent.round);
  if (original && equal(original.intent.tree, intent.tree) && equal(original.binding.execution, intent.execution) &&
      originalLoginIsCurrent(tx, original)) return original.account;
}

function originalLoginIsCurrent(tx: TransactionReader, original: OriginalAccountSnapshot) {
  const { round } = original.binding;
  const current = occupancyOf(tx, round.role, false).current;
  if (!current || current.sessionId !== round.sessionId || current.occupancyGeneration !== round.occupancyGeneration) return false;
  const saved = readRegisteredAccount(tx, original.binding.accountRef);
  if (!original.account) return false;
  return !!saved && !saved.suspectedIdentitySourceRef && equal(saved.account, original.account);
}

export function captureAccountSample(tx: WriteTransaction, intent: MailIntent, observed: OfficialObservation,
  budget: ReturnType<typeof createBudgetPort>) {
  const originalRound = readOriginalAccountSnapshot(tx, intent.round);
  const account = originalRound?.account;
  const target = vendorRound(tx, intent.round.attemptId);
  if (!originalRound || !equal(originalRound.intent.tree, intent.tree) || originalRound.intent.intentId !== intent.intentId ||
      !account || !target || !sameSession(observed.session, target, intent.tree, account) ||
      observed.state.accountRef !== account.accountRef || !observed.state.sourceRef || observed.state.observedAtMs === undefined ||
      !getValidator('#/definitions/AccountState')(observed.state)) return;
  if (!originalLoginIsCurrent(tx, originalRound)) return;
  const origin = { attemptId: intent.round.attemptId, role: intent.round.role, scope: originalRound.scope, conversationId: originalRound.intent.conversationId };
  writeObservation(tx, observed.state, origin, observed.authenticated, budget);
  applyAccountBalance(tx, account.accountRef, observed);
}

// The supervisor supplies the host allocation after challenging the actual
// tree. The session ID comes from the original vendor connection.
function sameSession(verified: SessionEvidence | undefined, original: VendorRoundRef, tree: TreeRef, account: RegisteredAccount) {
  const { execution, configRef, driverId, authMode } = account.registration;
  return !!verified && verified.vendorSessionId === original.vendorSessionId && equal(verified.tree, tree) &&
    (verified.vendorConnectionGeneration === undefined || verified.vendorConnectionGeneration === original.vendorConnectionGeneration) &&
    verified.accountRef === account.accountRef && verified.accountVersion === account.version &&
    equal(verified.execution, execution) && verified.configRef === configRef && verified.driverId === driverId &&
    verified.authMode === authMode;
}

export function publicAccountRecovery(db: DatabaseSync, tx: TransactionReader, request: HarnessRequest<'occupancy.recoveryStatus'>) {
  const { target: role, params } = request;
  const nowMs = Date.now();
  const bound = (scope: ExecutionScope) => recoveryAgent(tx, role, scope)?.binding.selection.accountRef;
  const { current } = occupancyOf(tx, role, false);
  const scope = seatExecutionScope(tx, role);
  const mail = nextMailSelection(db, tx, role);
  const mailAccount = mail && bound(scope);
  if (mail && mailAccount && (!params.accountRef || params.accountRef === mailAccount))
    return readAccountRecovery(db, tx, role, scope, mailAccount, nowMs);
  const occurrence = recoverWakeWork(db, nowMs).occurrences.find(item => {
    if (!equal(item.role, role)) return false;
    const account = bound(scope);
    return account && (!params.accountRef || account === params.accountRef);
  });
  const account = params.accountRef ?? bound(scope) ?? current?.accountRef;
  if (typeof account !== 'string') throw localFailure('NOT_FOUND', request.commandId);
  return readAccountRecovery(db, tx, role, scope, account, nowMs, occurrence && { id: occurrence.occurrenceId, scope });
}

export function readAccountRecovery(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope,
  accountRef: string, nowMs: number, occurrence?: NonNullable<WakeRequest['occurrence']> | { id: string; scope: ExecutionScope }): RecoveryStatus {
  const account = readAccountStatus(tx, accountRef);
  const session = recoverySession(db, tx, role, scope, accountRef);
  const wake = occurrence && 'scope' in occurrence ? occurrence :
    occurrence ? occurrenceSelection(db, tx, role, occurrence) : nextMailSelection(db, tx, role);
  const marker = tx.readRow(mailWakeupRef(role))?.value;
  const binding = recoveryAgent(tx, role, scope)?.binding;
  const pendingWakeId = binding?.selection.accountRef === accountRef && equal(wake?.scope, scope)
    ? occurrence?.id ?? (typeof marker?.messageId === 'string' ? marker.messageId : undefined) : undefined;
  const { current, attempt } = occupancyOf(tx, role);
  const sameHolder = current?.accountRef === accountRef && equal(current.role, role);
  const blockers = sameHolder && typeof current.sessionId === 'string' ? sessionResources(db, current.sessionId) : [];
  const handoff = sameHolder && tx.readRow(placementRef(role))?.value.state === 'pendingHandoff';
  const uncertain = attempt?.binding.accountRef === accountRef && equal(attempt.binding.round.role, role) &&
    attempt.state === 'needsReconciliation';
  const state = blockers.length || uncertain || handoff || readRegisteredAccount(tx, accountRef)?.suspectedIdentitySourceRef
    ? 'rechecking' : account.state === 'loginRequired' ? 'needsOfficialLogin' : account.state === 'available' ? 'available' : 'unknown';
  return { account, role, ...(session && { session }), state, blockers, ...(pendingWakeId && { pendingWakeId }), commitSequence: tx.commitSequence };
}
