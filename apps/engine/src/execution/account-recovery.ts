import { discoveredLogin, windowsForAccount, type LaunchProfile } from './account-config.js';
import { randomUUID } from 'node:crypto';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { BudgetSource } from '@rawdesk/budget/limits';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import { localFailure } from '@rawdesk/device-transport/local';
import { prepareMailWake } from './wake.js';
import { recoverWakeWork } from './triggers.js';
import type { HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import type { AccountReport, AccountState, DriverCapabilities, RoundTerminal, TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { loginObservationFor, type LocalAgent, type LoginObservationCapabilities, type RecoveryStatus, type RegisteredAccount } from '@rawdesk/contracts/harness';
import type { RoundAttempt, WindowReading } from '@rawdesk/contracts/round';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type BudgetPort } from '@rawdesk/command-runtime/round-ports';
import { accountIsStopped, accountStatusRef, observeAccountStatus, readAccountStatus } from '@rawdesk/occupancy/account-status';
import { readRegisteredAccount, registerAccount, type AccountIdentityEvidence } from '@rawdesk/occupancy/accounts';
import { placementRef } from '@rawdesk/occupancy/attempt';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { agentName, clearReminder, failureBody, openReminder, organizationName } from '@rawdesk/owner-inbox/system-messages';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import { roleAgent, type AppointedRoleInput, type RoundAppointment } from './role-agent.js';
import { sameVendorRound } from './ingest.js';
import { confirmedProviderHost, observeProviderSession, witnessedProviderSession } from './provider-requests.js';
import { sessionResources } from './subagent-reports.js';
import { attemptRef, intentRef, nextMail, nextMailSelection, occurrenceSelection, put, type MailIntent, type WakeRequest } from './wake.js';

const loginKind = 'execution.ACCOUNT_LOGIN_REQUIRED';
const quotaKind = 'execution.ACCOUNT_QUOTA_EXHAUSTED';
const reminderId = (kind: typeof loginKind | typeof quotaKind, accountRef: string) => JSON.stringify([kind, 'account', accountRef]);
const vendorRound = (tx: TransactionReader, id: string) =>
  tx.readRow({ domain: 'execution.vendorRound', id })?.value as VendorRoundRef | undefined;

type Origin = { role: RoleAddress; scope: ExecutionScope; conversationId: string; attemptId?: string };

export const accountRecheckRef = (role: RoleAddress, sessionId: string, scope: ExecutionScope, accountRef: string) =>
  ({ domain: 'execution.pendingAccountRecheck', id: JSON.stringify([role.roleId, sessionId, scope.scope === 'node' ? scope.scopeId : null, accountRef]) });

const manualRef = (role: RoleAddress) => ({ domain: 'execution.accountResume', id: role.roleId });
export function ownerRequestedRecheck(tx: TransactionReader, role: RoleAddress, status: Pick<AccountState, 'accountRef' | 'sourceRef'>) {
  const manual = tx.readRow(manualRef(role))?.value;
  return !!status.sourceRef && manual?.accountRef === status.accountRef && manual.sourceRef === status.sourceRef;
}

export function resumeAccountCommand(base: CommandHandler): CommandHandler {
  return { ...base, decide(tx, command, caller) {
    const decision = base.decide(tx, command, caller);
    if ('error' in decision || caller.principal !== 'owner') return decision;
    const role = command.target as RoleAddress;
    const id = occupancyOf(tx, role, false).current?.accountRef;
    const status = typeof id === 'string' && readAccountStatus(tx, id);
    if (status && status.sourceRef && ['exhausted', 'cooldown', 'loginRequired'].includes(status.state)) {
      const ref = manualRef(role), version = tx.readRow(ref)?.version ?? 0;
      return { ...decision, changes: { ...decision.changes, rows: [...decision.changes.rows ?? [], { ref, expectedVersion: version,
        next: { version: version + 1, value: { accountRef: id, sourceRef: status.sourceRef, commandId: command.commandId } } }] } };
    }
    return decision;
  } };
}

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

function writeObservation(tx: WriteTransaction, observed: AccountState, origin: Origin | undefined, verifiedRecovery = false,
  reportedState = observed.state, authenticated?: boolean, quotaRecovery: boolean | 'retry' = verifiedRecovery,
  budget?: BudgetPort, windowOrigin = origin) {
  const { account, changes, priorState, quota, quotaRecovered } = observeAccountStatus(tx, observed, verifiedRecovery, reportedState, authenticated, quotaRecovery);
  if (changes.rows.length) tx.apply(changes);
  if (origin?.attemptId && account.sourceRef === observed.sourceRef &&
      ['loginRequired', 'cooldown', 'exhausted'].includes(account.state)) {
    const ref = { domain: 'execution.accountStop', id: account.accountRef };
    const stop = { sourceRef: account.sourceRef, attemptId: origin.attemptId };
    if (tx.readRow(ref)?.value.sourceRef !== stop.sourceRef) put(tx, ref, stop);
  }
  if (priorState !== account.state && (verifiedRecovery || quotaRecovered) && ['loginRequired', 'cooldown', 'exhausted'].includes(priorState))
    requireOriginalSessionRecheck(tx, account.accountRef);
  for (const kind of [loginKind, quotaKind] as const) {
    const itemId = reminderId(kind, account.accountRef);
    const cause = kind === loginKind ? account : quota;
    const active = kind === loginKind ? cause?.state === 'loginRequired' : cause?.state === 'exhausted' || cause?.state === 'cooldown';
    const recovered = kind === quotaKind && quotaRecovered && account.state === 'loginRequired';
    if (origin && active && observed.sourceRef === cause?.sourceRef && tx.readRow({ domain: 'owner-inbox.item', id: itemId })?.value.status !== 'open') {
      const role = organizationName(tx, 'role', origin.role.roleId) ?? '这个岗位';
      tx.apply(openReminder(tx, { ...origin.scope, sourceRole: origin.role, conversationId: origin.conversationId,
        sourceId: observed.sourceRef ?? itemId, status: 'open', itemId, kind, visibility: 'owner',
        body: failureBody(kind, role, agentName(tx, account.accountRef)) }, { ...account, ...cause }));
    } else if (recovered) {
      // 016 handles visible availability and login-only recovery. The separate
      // quota recovery while still logged out is the one transition it cannot see.
      const version = tx.readRow({ domain: 'owner-inbox.item', id: itemId })?.version;
      if (version !== undefined) {
        const rows = clearReminder(tx, itemId, kind, version);
        if (rows.length) tx.apply({ rows });
      }
    }
  }
  applyObservedWindows(tx, account.accountRef, observed.windows, windowOrigin, observed.sourceRef, budget);
  return account;
}

// Reads and writes compare the same official sample with the registered login.
export function discoveryObservation(tx: TransactionReader, account: RegisteredAccount,
  agent: LocalAgent, subject?: { subjectId: string; sourceRef: string }, capabilities?: LoginObservationCapabilities) {
  const { observation: sample, authenticated } = agent;
  if (agent.state === 'unavailable' || !sample?.sourceRef || sample.observedAtMs === undefined) return;
  const { accountRef, registration } = account;
  const prior = readAccountStatus(tx, accountRef);
  const stored = tx.readRow(accountStatusRef(accountRef))?.value;
  const loginTime = (stored?.loginEvidence as { observedAtMs?: number } | undefined)?.observedAtMs;
  const stale = sample.observedAtMs < Math.max(prior.observedAtMs ?? -1, loginTime ?? -1);
  const { identityEvidenceRef, ...config } = registration;
  const anchor = { domain: 'execution.accountAnchor', id: accountRef };
  const previous = tx.readRow(anchor)?.value as AccountIdentityEvidence | undefined;
  const identity = subject?.sourceRef && subject.subjectId ? { subjectId: subject.subjectId, sourceRef: subject.sourceRef, registration: config } : undefined;
  const mismatch = !!(identity && (previous || identityEvidenceRef) && !sameAccount(tx, account, identity));
  if (stale && mismatch) return;
  const trust = loginObservationFor({ state: sample, ...(authenticated !== undefined && { authenticated }),
    ...(subject && { subjectId: subject.subjectId, identitySource: subject.sourceRef }),
    ...(capabilities?.boundUsageProbe && { boundUsage: true }) }, capabilities);
  const needsOriginal = !previous && !identityEvidenceRef && !!tx.readRow({ domain: 'execution.accountStop', id: accountRef });
  const verified = authenticated === true && !mismatch && (!!identity && !needsOriginal || !!trust?.boundUsageProbe);
  const ready = trust?.loginOnlyRecovery;
  const state = verified && ready && sample.state === 'unknown'
    ? 'available' : verified || sample.state === 'loginRequired' ? sample.state : 'unknown';
  const observed = { ...sample, state, accountRef,
    ...(sample.windows && { windows: verified ? sample.windows.map(w => ({ ...w, accountRef })) : [] }) };
  return { identity, anchor, previous, mismatch, stale, verified, observed, prior, reportedState: verified ? sample.state : state };
}

export function observeDiscoveredLogin(tx: WriteTransaction, root: string, account: RegisteredAccount,
  role?: RoleAddress, scope?: ExecutionScope) {
  const found = discoveredLogin(root, account);
  const reading = found && discoveryObservation(tx, account, found.agent, found.subject, found.capabilities);
  if (!reading) return;
  if (reading.stale && !reading.verified) return;
  const { identity, previous, anchor, mismatch, verified, observed } = reading;
  const { accountRef, registration } = account;
  if (identity && mismatch) {
    if (previous && !registration.identityEvidenceRef)
      tx.apply(registerAccount(tx, { ...registration, identityEvidenceRef: previous.sourceRef }, previous).changes);
    tx.apply(registerAccount(tx, { ...registration, identityEvidenceRef: identity.sourceRef }, identity).changes);
    return 'identityChanged';
  }
  if (verified && !reading.stale && identity && !previous && !registration.identityEvidenceRef) put(tx, anchor, identity);
  const origin = role && scope ? { role, scope, conversationId: 'owner/' + role.roleId } : undefined;
  const status = writeObservation(tx, observed, origin, verified, reading.reportedState, verified ? true : undefined).state;
  if (found.balance && verified) applyAccountBalance(tx, accountRef, { ...found.balance, state: observed },
    createBudgetPort());
  return status;
}

// Releasing an account stop does not itself authorize new mail on the original session.
function requireOriginalSessionRecheck(tx: WriteTransaction, accountRef: string) {
  const stop = tx.readRow({ domain: 'execution.accountStop', id: accountRef })?.value;
  const attempt = typeof stop?.attemptId === 'string' && tx.readRow(attemptRef(stop.attemptId))?.value as RoundAttempt | undefined;
  if (!attempt || attempt.binding.accountRef !== accountRef) return;
  const { round } = attempt.binding;
  const scope = readOriginalAccountSnapshot(tx, round)?.scope;
  if (!scope) return;
  const current = occupancyOf(tx, round.role, false).current;
  if (current?.sessionId !== round.sessionId || current.accountRef !== accountRef || current.occupancyGeneration !== round.occupancyGeneration ||
      recoveryAgent(tx, round.role, scope)?.binding.selection.accountRef !== accountRef) return;
  const ref = accountRecheckRef(round.role, round.sessionId, scope, accountRef);
  if (!tx.readRow(ref)?.value.pending) put(tx, ref, { pending: true });
}

// The original terminal fact supplies its first observation time, even when
// a replacement connection replays the same terminal under a new request ID.
export function recordTerminalAccountState(tx: WriteTransaction, report: RoundTerminal) {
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
  const prior = readAccountStatus(tx, attempt.binding.accountRef);
  // A terminal quota failure refers to this same round's official limit notification.
  // Preserve its reported reset so the scheduler can recheck the original window.
  const sameWindow = error.code === 'ACCOUNT_QUOTA_EXHAUSTED' && prior.state === 'cooldown' && prior.retryAtMs !== undefined &&
    tx.readRow({ domain: 'execution.accountWindow', id: attemptId })?.value.sourceRef === prior.sourceRef;
  const account = writeObservation(tx, { accountRef: attempt.binding.accountRef, state: sameWindow ? 'cooldown' : states[error.code],
    ...(sameWindow && { retryAtMs: prior.retryAtMs! }),
    sourceRef: fact.sourceRef, observedAtMs: original.occurredAtMs },
  { role, attemptId, scope: snapshot.scope, conversationId: intent.conversationId });
  return account;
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
    return writeObservation(tx, { accountRef: report.account.accountRef, state: 'unknown', windows: report.account.windows },
      undefined, false, 'unknown', undefined, false, budget, { role, attemptId, scope: snapshot.scope, conversationId: intent.conversationId });
  }
  if (report.account.state === 'cooldown' && report.account.retryAtMs !== undefined)
    put(tx, { domain: 'execution.accountWindow', id: attemptId }, { sourceRef: report.account.sourceRef, retryAtMs: report.account.retryAtMs });
  const registered = readRegisteredAccount(tx, report.account.accountRef);
  const knownSubject = !!(registered?.account.registration.identityEvidenceRef || tx.readRow({ domain: 'execution.accountAnchor', id: report.account.accountRef }));
  return writeObservation(tx, report.account, { role, attemptId, scope: snapshot.scope, conversationId: intent.conversationId },
    false, report.account.state, undefined, knownSubject, budget);
}

type RecheckTarget = {
  account: RegisteredAccount;
  bindingVersion: number;
  bindingScope: ExecutionScope;
  occupancyGeneration: number;
  sessionId: string;
  session?: VendorRoundRef;
};
type SessionEvidence = Pick<VendorRoundRef, 'vendorSessionId'> & {
  vendorConnectionGeneration?: number;
  tree: TreeRef;
  accountRef: string;
  accountVersion: number;
} & Pick<RegisteredAccount['registration'], 'execution' | 'configRef' | 'driverId' | 'authMode'>;
export type OfficialObservation = Pick<AccountBudgetState, 'ordinaryUsageAllowed' | 'credits'> & {
  authenticated?: boolean;
  loginObservation?: LoginObservationCapabilities;
  resumable?: boolean;
  treeExited?: boolean;
  boundUsage?: boolean;
  session?: SessionEvidence;
} & (
  { state: AccountState & { state: 'loginRequired' }; identity?: AccountIdentityEvidence } |
  { state: AccountState & { state: Exclude<AccountState['state'], 'loginRequired'> }; identity: AccountIdentityEvidence } |
  { boundUsage: true; state: AccountState; identity?: undefined }
);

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

function recheckTarget(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope): RecheckTarget | undefined {
  if (role.worldId !== tx.world.worldId || scope.worldId !== role.worldId ||
      role.deviceId !== tx.world.deviceId || role.instanceId !== tx.world.instanceId) return;
  if (tx.readRow(placementRef(role))?.value.state === 'pendingHandoff') return;
  const agent = recoveryAgent(tx, role, scope);
  if (agent?.source !== 'explicit') return;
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
  return { account: agent.account, bindingVersion: agent.binding.version, bindingScope: agent.selectionScope,
    sessionId: current.sessionId, occupancyGeneration: current.occupancyGeneration, ...(session && { session }) };
}

function sameAccount(tx: TransactionReader, account: RegisteredAccount, identity: AccountIdentityEvidence) {
  const { identityEvidenceRef, ...registration } = account.registration;
  if (!identity.sourceRef || !identity.subjectId || !equal(registration, identity.registration)) return false;
  const anchor = tx.readRow({ domain: 'execution.accountAnchor', id: account.accountRef })?.value;
  if (!identityEvidenceRef && anchor) return anchor.subjectId === identity.subjectId && equal(anchor.registration, identity.registration);
  if (!identityEvidenceRef) return false;
  // Use H-39's comparison without applying registration or changing an alias.
  const check = registerAccount(tx, { ...registration, identityEvidenceRef: identity.sourceRef }, identity);
  return !check.pending && check.result.accountRef === account.accountRef;
}

export function applyAccountBalance(tx: WriteTransaction, accountRef: string, observed: Pick<OfficialObservation, 'state' | 'ordinaryUsageAllowed' | 'credits'>,
  budget: Pick<ReturnType<typeof createBudgetPort>, 'observeCredits'>) {
  const { ordinaryUsageAllowed, credits, state } = observed;
  if (!getValidator('#/definitions/AccountState')(state) || state.accountRef !== accountRef ||
      typeof state.observedAtMs !== 'number' || !state.sourceRef) return;
  const ref = accountStatusRef(accountRef);
  const row = tx.readRow(ref)?.value ?? { accountRef, state: 'unknown' };
  const previousCredits = row.credits as AccountBudgetState['credits'];
  const creditTime = Math.max(Number(row.creditsObservedAtMs ?? -1), previousCredits?.basis.observedAtMs ?? -1);
  const creditChanged = credits && credits.basis.observedAtMs > creditTime;
  const ordinaryTime = Number(row.ordinaryObservedAtMs ?? (typeof row.ordinaryUsageAllowed === 'boolean' ? row.balanceObservedAtMs : undefined) ?? -1);
  const ordinaryChanged = typeof ordinaryUsageAllowed === 'boolean' && (state.observedAtMs > ordinaryTime ||
    state.observedAtMs === ordinaryTime && !ordinaryUsageAllowed && row.ordinaryUsageAllowed === true);
  // A complete limits read carries the window list (possibly empty). Partial
  // ordinary-usage updates and exhausted-account reports need not carry credits.
  const clearCredits = !credits && ordinaryUsageAllowed === true && state.state === 'available' && state.windows !== undefined &&
    state.observedAtMs > creditTime && (ordinaryChanged || state.observedAtMs === ordinaryTime && row.ordinaryUsageAllowed === true);
  if (!creditChanged && !ordinaryChanged && !clearCredits) return;
  if (creditChanged) tx.apply(budget.observeCredits(tx, accountRef, credits));
  const next = { ...row, ...(ordinaryChanged && { ordinaryUsageAllowed, ordinaryObservedAtMs: state.observedAtMs }),
    ...(creditChanged && { credits }), balanceObservedAtMs: Math.max(state.observedAtMs, Number(row.balanceObservedAtMs ?? -1)) };
  if (clearCredits) {
    delete next.credits;
    Object.assign(next, { creditsObservedAtMs: state.observedAtMs });
  }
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
  const expectedRoleScope: ExecutionScope = round.role.roleId === 'raw' ? { scope: 'world', worldId: round.role.worldId } : scope;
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

function probeCapabilities(observed: OfficialObservation) {
  return loginObservationFor({ ...observed, ...(observed.identity && { subjectId: observed.identity.subjectId, identitySource: observed.identity.sourceRef }) });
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
  if (observed.state.state === 'loginRequired') {
    if (!observed.identity || sameAccount(tx, account, observed.identity)) writeObservation(tx, observed.state, origin);
    return;
  }
  if (observed.authenticated === false) return;
  const trust = probeCapabilities(observed);
  if (trust?.boundUsageProbe && !observed.identity && account.registration.authMode === 'subscription') {
    writeObservation(tx, observed.state, origin, true, observed.state.state, true, true, budget);
    applyAccountBalance(tx, account.accountRef, observed, budget);
    return;
  }
  const identity = observed.identity;
  const { identityEvidenceRef, ...registration } = account.registration;
  if (!identity || !identity.subjectId || !identity.sourceRef || !equal(registration, identity.registration)) return;
  const stored = tx.readRow(accountStatusRef(account.accountRef))?.value;
  const loginTime = (stored?.loginEvidence as { observedAtMs?: number } | undefined)?.observedAtMs;
  if ((observed.state.observedAtMs ?? -1) < Math.max(Number(stored?.observedAtMs ?? -1), loginTime ?? -1) && !sameAccount(tx, account, identity)) return;
  const evidence = { domain: 'execution.accountIdentityEvidence', id: identity.sourceRef };
  if (!tx.readRow(evidence)) put(tx, evidence, { ...identity });
  const ref = { domain: 'execution.accountAnchor', id: account.accountRef };
  const previous = tx.readRow(ref)?.value as AccountIdentityEvidence | undefined;
  if (!previous && !identityEvidenceRef) {
    const prior = readAccountStatus(tx, account.accountRef);
    const stop = tx.readRow({ domain: 'execution.accountStop', id: account.accountRef })?.value;
    const stopped = ['loginRequired','cooldown','exhausted'].includes(prior.state);
    if (stopped && (stop?.attemptId !== intent.round.attemptId || stop.sourceRef !== prior.sourceRef)) return;
    put(tx, ref, { ...identity });
    if (stopped) {
      applyAccountBalance(tx, account.accountRef, observed, budget);
      return;
    }
  } else if (!sameAccount(tx, account, identity)) {
    if (previous && !identityEvidenceRef) tx.apply(registerAccount(tx, { ...registration, identityEvidenceRef: previous.sourceRef }, previous).changes);
    tx.apply(registerAccount(tx, { ...registration, identityEvidenceRef: identity.sourceRef }, identity).changes);
    return;
  }
  const prior = readAccountStatus(tx, account.accountRef);
  const loginOnly = trust?.loginOnlyRecovery && prior.state === 'loginRequired' && observed.state.state === 'unknown';
  writeObservation(tx, loginOnly ? { ...observed.state, state: 'available' } : observed.state, origin,
    true, observed.state.state, observed.authenticated ?? true, true, budget);
  applyAccountBalance(tx, account.accountRef, observed, budget);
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

export type PeerAccountCheck = Pick<WakeRequest, 'round' | 'tree' | 'occurrence'> & { roleInput?: WakeRequest['roleInput'] };
function recheckSelection(db: DatabaseSync, tx: TransactionReader, request: WakeRequest | PeerAccountCheck) {
  const { round, roleInput } = request;
  const occurrence = request.occurrence && occurrenceSelection(db, tx, round.role, request.occurrence);
  const mail = !request.occurrence && nextMail(db, tx, round.role);
  const wake = occurrence || (mail && mail.selection);
  const seatScope = wake && (round.role.roleId === 'raw' ? { scope: 'world' as const, worldId: round.role.worldId } : wake.scope);
  if (!wake || !seatScope || (roleInput && (!equal(roleInput.scope, seatScope) || !equal(roleInput.workspace, wake.workspace)))) return;
  const source = mail ? { domain: 'conversations.message', id: mail.first.messageId } : occurrenceRef(request.occurrence!.id);
  const target = recheckTarget(db, tx, round.role, seatScope);
  if (!target || target.sessionId !== round.sessionId || target.occupancyGeneration !== round.occupancyGeneration) return;
  const { attempt } = occupancyOf(tx, round.role);
  if (attempt?.state === 'needsReconciliation' || (attempt && attempt.binding.round.sessionId === round.sessionId &&
      !attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'terminated')) return;
  return { wake, mail: mail || undefined, source, sourceVersion: tx.readRow(source)!.version, target, conversationId: occurrence?.conversationId };
}

// A window reset, reconnect and the owner's Continue action use the same two
// ports. The probe runs outside the writer and only reads verified official
// status. The commit checks the original binding again before any reservation.
export async function recheckAccountWake(db: DatabaseSync, request: WakeRequest | PeerAccountCheck, ports: {
  write<T>(run: (tx: WriteTransaction) => T): T | Promise<T>;
  readOfficialStatus(target: RecheckTarget): Promise<OfficialObservation | undefined>;
  budget: BudgetPort;
}) {
  const { round, tree } = request;
  const selected = await ports.write(tx => {
    const selection = recheckSelection(db, tx, request);
    if (!selection) return;
    const { target, wake, source, sourceVersion } = selection;
    const pending = accountRecheckRef(round.role, round.sessionId, wake.scope, target.account.accountRef);
    const before = tx.readRow(pending);
    if ('estimate' in request) {
      const value = { pending: true, wake: source, sourceVersion, occupancyGeneration: target.occupancyGeneration,
        bindingVersion: target.bindingVersion, ...(target.session && { originalAttemptId: target.session.round.attemptId }) };
      if (!equal(before?.value, value)) put(tx, pending, value);
    }
    return { ...selection, pending, pendingVersion: tx.readRow(pending)?.version,
      statusVersion: tx.readRow(accountStatusRef(selection.target.account.accountRef))?.version ?? 0 };
  });
  if (!selected) return;
  const observed = await ports.readOfficialStatus(selected.target);
  if (!observed) return;
  return ports.write(tx => {
    const selection = recheckSelection(db, tx, request);
    if (!selection || !equal(selection.source, selected.source) || selection.sourceVersion !== selected.sourceVersion ||
        tx.readRow(selected.pending)?.version !== selected.pendingVersion) return;
    const { wake, target: current, conversationId } = selection;
    if (!equal(wake.scope, selected.wake.scope) || !equal(wake.workspace, selected.wake.workspace) ||
        !equal(current, selected.target)) return;
    const { account, session } = current;
    if (observed.state.accountRef !== account.accountRef || !observed.state.sourceRef || observed.state.observedAtMs === undefined ||
        !getValidator('#/definitions/AccountState')(observed.state)) return;
    const originalTree = session && (tx.readRow(intentRef(session.round.attemptId))?.value as MailIntent | undefined)?.tree;
    if (session && observed.session && !sameSession(observed.session, session, originalTree ?? tree, account)) return;
    const status = tx.readRow(accountStatusRef(account.accountRef));
    if ((status?.version ?? 0) !== selected.statusVersion &&
        !(status?.value.state === 'available' && observed.state.state === 'available')) return;
    const marker = tx.readRow(mailWakeupRef(round.role))?.value;
    const origin = { role: round.role, scope: wake.scope, conversationId: conversationId ??
      (typeof marker?.conversationId === 'string' ? marker.conversationId : 'owner/' + round.role.roleId) };
    if (observed.state.state === 'loginRequired') {
      if (!observed.identity || sameAccount(tx, account, observed.identity)) writeObservation(tx, observed.state, origin);
      return;
    }
    if (observed.authenticated === false) return;
    const trust = probeCapabilities(observed);
    const boundUsage = trust?.boundUsageProbe && account.registration.authMode === 'subscription' &&
      observed.session?.accountRef === account.accountRef && observed.session.accountVersion === account.version;
    if (observed.identity ? !sameAccount(tx, account, observed.identity) : !boundUsage) return;
    if (session && !observed.session || sessionResources(db, current.sessionId).length) return;
    // A replacement writer may have lost its in-memory socket. The holder must still
    // prove the old session supports restore before opening a fresh process for it.
    const cold = session && originalTree && (observed.treeExited || !equal(originalTree, tree));
    if (cold && !observed.resumable) return;
    const prior = readAccountStatus(tx, account.accountRef);
    const unknown = observed.state.state === 'unknown';
    const retry = unknown && observed.authenticated === true &&
      (prior.state === 'cooldown' && prior.retryAtMs !== undefined && Date.now() >= prior.retryAtMs ||
        ownerRequestedRecheck(tx, round.role, prior));
    const loginOnly = unknown && trust?.loginOnlyRecovery && prior.state === 'loginRequired';
    const state = writeObservation(tx, retry || loginOnly ? { ...observed.state, state: 'available' } : observed.state,
      origin, true, observed.state.state, observed.authenticated ?? true, retry ? 'retry' : true, ports.budget);
    if ('observeCredits' in ports.budget) applyAccountBalance(tx, account.accountRef, observed, ports.budget as ReturnType<typeof createBudgetPort>);
    if (!('estimate' in request)) return;
    const windows = account.registration.authMode === 'apiKey' ? request.estimate.windows
      : windowsForAccount(tx, db, account.accountRef, request.estimate.windows, account.registration.authMode);
    const resume = cold ? { vendorSessionId: session.vendorSessionId, generation: session.vendorConnectionGeneration + 1,
      ...(originalTree && { sourceTree: originalTree }) } : request.resume;
    const intent = prepareMailWake(db, tx, ports.budget, { ...request,
      estimate: { ...request.estimate, windows },
      ...(account.registration.authMode !== 'apiKey' && { syncAccountWindows: true }),
      ...(selection.mail && { mailSelection: selection.mail }),
      ...(cold && equal(tree, originalTree) && { tree: { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 } }), ...(resume && { resume }) });
    if (intent) {
      const pending = accountRecheckRef(round.role, round.sessionId, wake.scope, account.accountRef);
      if (tx.readRow(pending)?.value.pending) put(tx, pending, { pending: false, attemptId: round.attemptId });
      put(tx, { domain: 'execution.accountRecovery', id: round.attemptId }, {
        accountRef: account.accountRef, bindingVersion: current.bindingVersion, ...(observed.identity && { identitySourceRef: observed.identity.sourceRef }),
        ...(boundUsage && { usageSourceRef: observed.state.sourceRef }),
        ...(state.sourceRef && { statusSourceRef: state.sourceRef }), ...(session && { session, tree: originalTree ?? tree }),
      });
    }
    return intent;
  });
}

export function publicAccountRecovery(db: DatabaseSync, tx: TransactionReader, request: HarnessRequest<'occupancy.recoveryStatus'>) {
  const { target: role, params } = request;
  const nowMs = Date.now();
  const bound = (scope: ExecutionScope) => recoveryAgent(tx, role, scope)?.binding.selection.accountRef;
  const { current } = occupancyOf(tx, role, false);
  const mail = nextMailSelection(db, tx, role);
  const mailAccount = mail && bound(mail.scope);
  if (mail && mailAccount && (!params.accountRef || params.accountRef === mailAccount))
    return readAccountRecovery(db, tx, role, mail.scope, mailAccount, nowMs);
  const occurrence = recoverWakeWork(db, nowMs).occurrences.find(item => {
    if (!equal(item.role, role)) return false;
    const account = bound(workScope(tx, item.scope));
    return account && (!params.accountRef || account === params.accountRef);
  });
  const scope = occurrence ? workScope(tx, occurrence.scope) : workScope(tx, current ?? {}, role);
  const account = params.accountRef ?? bound(scope) ?? current?.accountRef;
  if (typeof account !== 'string') throw localFailure('NOT_FOUND', request.commandId);
  return readAccountRecovery(db, tx, role, scope, account, nowMs, occurrence && { id: occurrence.occurrenceId, scope });
}

export function readAccountRecovery(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope,
  accountRef: string, nowMs: number, occurrence?: NonNullable<WakeRequest['occurrence']> | { id: string; scope: ExecutionScope }): RecoveryStatus {
  const account = readAccountStatus(tx, accountRef);
  const target = recheckTarget(db, tx, role, scope);
  const session = target?.account.accountRef === accountRef ? target.session : undefined;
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
  const retrying = target && tx.readRow(accountRecheckRef(role, target.sessionId, scope, accountRef))?.value.pending;
  const tree = session && (tx.readRow(intentRef(session.round.attemptId))?.value as MailIntent | undefined)?.tree;
  const capabilities = tree && tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value.capabilities as DriverCapabilities | undefined;
  const needsAnchor = !!capabilities?.accountIdentityAnchor &&
    !target?.account.registration.identityEvidenceRef &&
    !tx.readRow({ domain: 'execution.accountAnchor', id: accountRef });
  const state = account.state === 'loginRequired' ? 'needsOfficialLogin' :
    accountIsStopped(account, nowMs) ? 'waiting' :
      (blockers.length || uncertain || handoff || retrying || readRegisteredAccount(tx, accountRef)?.suspectedIdentitySourceRef || account.state === 'cooldown' ||
        (pendingWakeId && needsAnchor)) ? 'rechecking' :
        account.state === 'available' ? 'available' : 'unknown';
  return { account, role, ...(session && { session }), state, blockers, ...(pendingWakeId && { pendingWakeId }), commitSequence: tx.commitSequence };
}
