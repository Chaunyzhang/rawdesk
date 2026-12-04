import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import type { AccountReport, AccountState, RoundTerminal, TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import type { RecoveryStatus, RegisteredAccount } from '@rawdesk/contracts/harness';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type BudgetPort } from '@rawdesk/command-runtime/round-ports';
import { accountIsStopped, accountStatusRef, observeAccountStatus, readAccountStatus } from '@rawdesk/occupancy/account-status';
import { readAccountBinding, readRegisteredAccount, registerAccount, type AccountIdentityEvidence } from '@rawdesk/occupancy/accounts';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { record } from '@rawdesk/owner-inbox/item';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { sameVendorRound } from './ingest.js';
import { currentProviderSession } from './provider-requests.js';
import { sessionResources } from './subagent-reports.js';
import { attemptRef, intentRef, nextMailSelection, occurrenceSelection, prepareMailWake, put, type MailIntent, type WakeRequest } from './wake.js';

const loginKind = 'execution.ACCOUNT_LOGIN_REQUIRED';
const loginItem = (id: string) => ({ domain: 'owner-inbox.item', id: JSON.stringify([loginKind, 'account', id]) });
const vendorRound = (tx: TransactionReader, id: string) =>
  tx.readRow({ domain: 'execution.vendorRound', id })?.value as VendorRoundRef | undefined;

type Origin = { role: RoleAddress; scope: ExecutionScope; conversationId: string };

function writeObservation(tx: WriteTransaction, observed: AccountState, origin: Origin, verifiedRecovery = false) {
  const { account, changes } = observeAccountStatus(tx, observed, verifiedRecovery);
  tx.apply(changes);
  const ref = loginItem(account.accountRef);
  const item = tx.readRow(ref);
  if (account.state === 'loginRequired' && item?.value.status !== 'open') {
    if (item) put(tx, ref, { ...item.value, sourceId: account.sourceRef!, status: 'open' });
    else tx.apply(record(tx, { ...origin.scope, sourceRole: origin.role, conversationId: origin.conversationId,
      itemId: ref.id, kind: loginKind, sourceId: account.sourceRef!, status: 'open', visibility: 'owner',
      body: '账号 ' + account.accountRef + ' 需要在官方程序中重新登录。' }));
  } else if (account.state === 'available' && item?.value.status === 'open') {
    put(tx, ref, { ...item.value, status: 'resolved' });
  }
  return account;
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
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt<'wire'> | undefined;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  const original = tx.readRow({ domain: 'execution.finalEvidence', id: JSON.stringify([attemptId, 'result', fact.sourceRef, null]) })?.value;
  if (!attempt || !intent || attempt.terminalSourceId !== fact.sourceRef || typeof original?.occurredAtMs !== 'number') return;
  const { role } = intent.round;
  const account = writeObservation(tx, { accountRef: attempt.binding.accountRef, state: states[error.code],
    sourceRef: fact.sourceRef, observedAtMs: original.occurredAtMs },
  { role, scope: readExecutionScope(role.companyId, attempt.binding), conversationId: intent.conversationId });
  // The original terminal and its raw reason remain in the chat evidence.
  // Task-11 may already have created a round-level item for this failure.
  if (error.code === 'ACCOUNT_LOGIN_REQUIRED') {
    const ref = { domain: 'owner-inbox.item', id: JSON.stringify([loginKind, attemptId]) };
    const item = tx.readRow(ref);
    if (item?.value.status === 'open') put(tx, ref, { ...item.value, status: 'resolved' });
  }
  return account;
}

// The typed report is attached to a verified original send. It is account
// evidence only, so it cannot acknowledge input or reconcile the attempt.
export function recordDriverAccountState(tx: WriteTransaction, link: AuthenticatedRoundLink, report: AccountReport) {
  if (!getValidator('#/definitions/AccountReport')(report) || checkInboundHeader(link, report.header) ||
      link.local.deviceId !== tx.company.deviceId || link.local.instanceId !== tx.company.instanceId)
    throw new Error('Invalid account report');
  const { attemptId, role } = report.target.round;
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt<'wire'> | undefined;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  const original = vendorRound(tx, attemptId);
  const session = currentProviderSession(tx, attemptId);
  if (!attempt || !intent || !original || !sameVendorRound(original, report.target) ||
      !equal(intent.tree, report.session.tree) || !equal(session, report.session) ||
      !equal(attempt.binding.execution, link.peer) || attempt.binding.accountRef !== report.account.accountRef)
    throw new Error('Account report does not match the original round');
  return writeObservation(tx, report.account,
    { role, scope: readExecutionScope(role.companyId, attempt.binding), conversationId: intent.conversationId });
}

type RecheckTarget = {
  account: RegisteredAccount;
  bindingVersion: number;
  occupancyGeneration: number;
  sessionId: string;
  session?: VendorRoundRef;
};
type SessionEvidence = Pick<VendorRoundRef, 'vendorSessionId'> & {
  tree: TreeRef;
  accountRef: string;
  accountVersion: number;
} & Pick<RegisteredAccount['registration'], 'execution' | 'configRef' | 'driverId' | 'authMode'>;
type OfficialObservation = {
  identity: AccountIdentityEvidence;
  state: AccountState;
  session?: SessionEvidence;
};

function recheckTarget(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope): RecheckTarget | undefined {
  if (role.companyId !== tx.company.companyId || scope.companyId !== role.companyId ||
      role.deviceId !== tx.company.deviceId || role.instanceId !== tx.company.instanceId) return;
  const binding = readAccountBinding(tx, role, scope);
  if (!binding || !equal(binding.role, role) || !equal(binding.scope, scope)) return;
  const registered = readRegisteredAccount(tx, binding.selection.accountRef);
  const { current, attempt } = occupancyOf(tx, role);
  if (!registered || registered.suspectedIdentitySourceRef || !current || !equal(current.role, role) ||
      typeof current.sessionId !== 'string' || typeof current.occupancyGeneration !== 'number' ||
      current.accountRef !== registered.account.accountRef) return;
  const prior = attempt?.binding.round;
  const session = prior && prior.sessionId === current.sessionId ? vendorRound(tx, prior.attemptId) : undefined;
  return { account: registered.account, bindingVersion: binding.version,
    sessionId: current.sessionId, occupancyGeneration: current.occupancyGeneration, ...(session && { session }) };
}

function sameAccount(tx: TransactionReader, account: RegisteredAccount, identity: AccountIdentityEvidence) {
  const { identityEvidenceRef, ...registration } = account.registration;
  if (!identityEvidenceRef || !identity.sourceRef || !identity.subjectId || !equal(registration, identity.registration)) return false;
  // Use H-39's comparison without applying registration or changing an alias.
  const check = registerAccount(tx, { ...registration, identityEvidenceRef: identity.sourceRef }, identity);
  return !check.pending && check.result.accountRef === account.accountRef;
}

// The supervisor supplies the host allocation after challenging the actual
// tree. The session ID comes from the original vendor connection.
function sameSession(verified: SessionEvidence | undefined, original: VendorRoundRef, tree: TreeRef, account: RegisteredAccount) {
  const { execution, configRef, driverId, authMode } = account.registration;
  return !!verified && verified.vendorSessionId === original.vendorSessionId && equal(verified.tree, tree) &&
    verified.accountRef === account.accountRef && verified.accountVersion === account.version &&
    equal(verified.execution, execution) && verified.configRef === configRef && verified.driverId === driverId &&
    verified.authMode === authMode;
}

function selectedWake(db: DatabaseSync, tx: TransactionReader, request: WakeRequest) {
  return request.occurrence ? occurrenceSelection(db, tx, request.round.role, request.occurrence) :
    nextMailSelection(db, tx, request.round.role);
}

// A window reset, reconnect and the owner's Continue action use the same two
// ports. The probe runs outside the writer and only reads verified official
// status. The commit checks the original binding again before any reservation.
export async function recheckAccountWake(db: DatabaseSync, request: WakeRequest, ports: {
  write<T>(run: (tx: WriteTransaction) => T): T | Promise<T>;
  readOfficialStatus(target: RecheckTarget): Promise<OfficialObservation | undefined>;
  budget: BudgetPort;
}) {
  const { round, tree } = request;
  const selected = await ports.write(tx => {
    const wake = selectedWake(db, tx, request);
    const target = wake && recheckTarget(tx, round.role, wake.scope);
    if (target && wake) return { target, scope: wake.scope,
      statusVersion: tx.readRow(accountStatusRef(target.account.accountRef))?.version ?? 0 };
  });
  if (!selected) return;
  const observed = await ports.readOfficialStatus(selected.target);
  if (!observed) return;
  return ports.write(tx => {
    const wake = selectedWake(db, tx, request);
    if (!wake || !equal(wake.scope, selected.scope)) return;
    const current = recheckTarget(tx, round.role, wake.scope);
    if (!current || !equal(current, selected.target)) return;
    const { account, session } = current;
    const { attempt } = occupancyOf(tx, round.role);
    if (current.sessionId !== round.sessionId || current.occupancyGeneration !== round.occupancyGeneration ||
        (attempt?.state === 'needsReconciliation' || (attempt && attempt.binding.round.sessionId === round.sessionId &&
          !attempt.terminalSourceId && attempt.state !== 'released'))) return;
    if (observed.state.accountRef !== account.accountRef || !sameAccount(tx, account, observed.identity)) return;
    if (session && (!sameSession(observed.session, session, tree, account) ||
        sessionResources(db, session.round.sessionId).length)) return;
    const status = tx.readRow(accountStatusRef(account.accountRef));
    if ((status?.version ?? 0) !== selected.statusVersion &&
        !(status?.value.state === 'available' && observed.state.state === 'available')) return;
    const marker = tx.readRow(mailWakeupRef(round.role))?.value;
    const state = writeObservation(tx, observed.state, { role: round.role, scope: wake.scope,
      conversationId: typeof marker?.conversationId === 'string' ? marker.conversationId : 'owner/' + round.role.roleId }, true);
    // The budget port owns every admission decision, including credits.
    // Passing a fresh sample here cannot bypass any of those checks.
    const intent = prepareMailWake(db, tx, ports.budget, request);
    if (intent) put(tx, { domain: 'execution.accountRecovery', id: round.attemptId }, {
      accountRef: account.accountRef, bindingVersion: current.bindingVersion, identitySourceRef: observed.identity.sourceRef,
      ...(state.sourceRef && { statusSourceRef: state.sourceRef }), ...(session && { session, tree }),
    });
    return intent;
  });
}

export function readAccountRecovery(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope,
  accountRef: string, nowMs: number, occurrence?: NonNullable<WakeRequest['occurrence']>): RecoveryStatus {
  const account = readAccountStatus(tx, accountRef);
  const target = recheckTarget(tx, role, scope);
  const session = target?.account.accountRef === accountRef ? target.session : undefined;
  const wake = occurrence ? occurrenceSelection(db, tx, role, occurrence) : nextMailSelection(db, tx, role);
  const marker = tx.readRow(mailWakeupRef(role))?.value;
  const binding = readAccountBinding(tx, role, scope);
  const pendingWakeId = equal(binding?.role, role) && binding?.selection.accountRef === accountRef && equal(wake?.scope, scope)
    ? occurrence?.id ?? (typeof marker?.messageId === 'string' ? marker.messageId : undefined) : undefined;
  const blockers = session ? sessionResources(db, session.round.sessionId) : [];
  const { attempt } = occupancyOf(tx, role);
  const uncertain = attempt?.binding.accountRef === accountRef && attempt.state === 'needsReconciliation';
  const state = account.state === 'loginRequired' ? 'needsOfficialLogin' :
    accountIsStopped(account, nowMs) ? 'waiting' :
      (blockers.length || uncertain || account.state === 'cooldown' || (pendingWakeId && !target)) ? 'rechecking' :
        account.state === 'available' ? 'available' : 'unknown';
  return { account, role, ...(session && { session }), state, blockers, ...(pendingWakeId && { pendingWakeId }), commitSequence: tx.commitSequence };
}
