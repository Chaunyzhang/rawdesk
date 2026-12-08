import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import { atLimit, readLedger, ledgerId } from '@rawdesk/budget/limits';
import { rejectRound } from '@rawdesk/command-runtime/admit-round';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader } from '@rawdesk/command-runtime/round-ports';
import type { ExecutionScope, WorldAddress, RoleAddress } from '@rawdesk/contracts/base';
import { sameInstance } from '@rawdesk/contracts/devices';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import type { LedgerScope, RoundAttempt } from '@rawdesk/contracts/round';
import { canCarryCredentialGrant, readInstalledPresets, readNodeScopeCapabilities } from '@rawdesk/organization/world-preset';
import { roundDeliveryRef, returnUnsentDelivery } from '@rawdesk/conversations/delivery';
import { readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import type { Occupant } from '@rawdesk/occupancy/attempt';
import { dispatchStatus } from '@rawdesk/occupancy/close-worker';
import { claimHandoffInput } from '@rawdesk/occupancy/handoff';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { accountRecheckRef, latestVendorRound, ownerRequestedRecheck, readOriginalAccountSnapshot } from './account-recovery.js';
import { takeOpen, markUnconfirmed } from './dispatch.js';
import { handoffPrompt } from './handoff-material.js';
import { resolveInvalidReport } from './ingest.js';
import type { PendingOriginal, PendingRecovery, RecoveryObservation } from './pending-recovery.js';
import { freezePeerGrants } from './peer-grants.js';
import { authenticated, currentPlacement, launchRef, placementTrustError,
  type Launch, type PeerExecutionPort, type PeerLink, type PeerOpenContext, type PeerRoute } from './peer-placement.js';
import { budgetFor } from './round-config.js';
import { preparePeerInput, type IdleRound } from './round-preparation.js';
import { safeWakeBoundary } from './wait-boundary.js';
import { attemptRef, intentRef, requeueUnsentMail, pendingOccurrenceSelection, occurrenceSelection, nextMail, nextMailSelection,
  openInputRef, put, type prepareMailWake, type MailIntent, type WakeRequest } from './wake.js';

export interface LocalRoundDeps {
  options: Start; world: WorldAddress; db: DatabaseSync; commit: Commit;
  recheck?(request: WakeRequest, budget: ReturnType<typeof budgetFor>): void;
  idle: Map<string, IdleRound>; prepareWake: typeof prepareMailWake;
}
export type OccurrenceRequest = Omit<NonNullable<WakeRequest['occurrence']>, 'boundary'>;

export function selectLocalMail(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress, unsent?: MailIntent, occurrence?: OccurrenceRequest) {
  if (dispatchStatus(tx, role).paused) return;
  const currentId = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.attemptId;
  const wait = typeof currentId === 'string' ? tx.readRow({ domain: 'wakeups.finishRound', id: currentId })?.value : undefined;
  if (typeof currentId === 'string' && wait && !wait.disposition) {
    const attempt = tx.readRow(attemptRef(currentId))?.value as RoundAttempt | undefined;
    if (attempt && attempt.state !== 'released' && attempt.state !== 'terminated' && safeWakeBoundary(db, tx, attempt.binding.round)) return;
  }
  const trigger = occurrence && { ...occurrence, boundary: (round: RoundAttempt['binding']['round']) => safeWakeBoundary(db, tx, round) };
  const prior = unsent && tx.readRow(attemptRef(unsent.round.attemptId))?.value as RoundAttempt | undefined;
  const mailWake = unsent || trigger ? undefined : nextMail(db, tx, role);
  const selected = unsent ? { scope: unsent.scope ?? workScope(tx, prior?.binding ?? {}, role), workspace: unsent.workspace }
    : trigger ? occurrenceSelection(db, tx, role, trigger) : mailWake?.selection;
  if (!selected) return;
  return { selected, mailWake, prior, currentId, wait, trigger };
}
export type LocalMail = NonNullable<ReturnType<typeof selectLocalMail>>;

// A local holder must consume its permit on this writer before sending business input.
// A prior writer can die between recording the dispatch and confirming the native tree.
export function reconcileInterruptedOpens(db: DatabaseSync, commit: Commit, writerLaunch: string) {
  const pending = db.prepare(`SELECT a.id FROM current_rows a JOIN current_rows s
    ON s.domain='execution.send' AND s.id=a.id
    WHERE a.domain='occupancy.attempt' AND a.value_json->>'$.state'='starting'
    AND a.value_json->>'$.inputState'='possiblySent' AND s.value_json->>'$.header.engineLaunchId'<>?
    AND s.value_json->>'$.identity.agent.pid' IS NULL
    AND NOT EXISTS (SELECT 1 FROM current_rows r WHERE r.domain='execution.remoteLaunch' AND r.id=a.id)`).all(writerLaunch);
  for (const { id } of pending) {
    commit('execution.recheckLocalOpen', tx => {
      const attemptId = String(id);
      const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined;
      if (!attempt || attempt.terminalSourceId || !sameInstance(attempt.binding.execution, tx.world)) return;
      const original = readOriginalAccountSnapshot(tx, attempt.binding.round);
      if (!original) return;
      const send = tx.readRow({ domain: 'execution.send', id: attemptId })?.value;
      const header = send?.header as RemoteOpenRound['launch']['header'] | undefined;
      const hold = tx.readRow({ domain: 'budget.reservation', id: original.intent.intentId })?.value;
      const permit = hold?.permit as Launch['permit'] | undefined;
      if (attempt.state !== 'starting' || attempt.inputState !== 'possiblySent' || send?.identity ||
          !header || header.engineLaunchId === writerLaunch || header.requestId !== original.intent.intentId ||
          !sameInstance(header.sender, tx.world) || !sameInstance(header.receiver, tx.world) ||
          hold?.state !== 'reserved' || !permit || !isDeepStrictEqual(permit.binding, original.binding)) return;
      markUnconfirmed(tx, { attemptId, reason: '原引擎在确认进程树前退出，按原开轮许可核对', hostLost: true });
    });
  }
}

export function admitLocalRound(deps: LocalRoundDeps, tx: WriteTransaction, { currentId, wait, selected: { scope } }: LocalMail,
  { request, budget, accountRef }: { request: WakeRequest; budget: ReturnType<typeof budgetFor>; accountRef: string }, unsent?: MailIntent) {
  const { db, prepareWake } = deps;
  const { round } = request;
  const { role } = round;
  if (!unsent) {
    const status = tx.readRow({ domain: 'occupancy.accountStatus', id: accountRef })?.value;
    const ref = accountRecheckRef(role, round.sessionId, scope, accountRef);
    const pending = tx.readRow(ref)?.value.pending;
    if (pending || status?.state === 'loginRequired' || status?.state === 'cooldown' ||
        status?.state === 'exhausted' && status.ordinaryUsageAllowed !== false) {
      // Another role may restore this account first, or budget may still hold this wake.
      // Keep the original session check attached to this seat until its own admission commits.
      if (!pending) put(tx, ref, { pending: true });
      if (status?.state !== 'cooldown' || typeof status.retryAtMs !== 'number' || Date.now() >= status.retryAtMs ||
          ownerRequestedRecheck(tx, role, { accountRef, sourceRef: String(status.sourceRef) })) deps.recheck?.(request, budget);
      return;
    }
  }
  const intent = prepareWake(db, tx, budget, request);
  if (!intent) {
    if (!unsent && tx.readRow({ domain: 'occupancy.accountStatus', id: accountRef })?.value.ordinaryUsageAllowed === false)
      deps.recheck?.(request, budget);
    return;
  }
  if (typeof currentId === 'string' && currentId !== intent.round.attemptId && wait && !wait.disposition)
    put(tx, { domain: 'wakeups.finishRound', id: currentId }, { ...wait, disposition: 'retained' });
  return intent;
}

const validRejection = driverValidator('#/definitions/OpenRoundRejected');

type PeerWake = {
  world: WorldAddress; db: DatabaseSync; commit: Commit; peer?: PeerExecutionPort;
  probes?: Pick<ReturnType<typeof import('./account-probes.js').worldAccountProbes>, 'recover' | 'pending'>;
  options: Pick<Start, 'buildId'>; committed?: { postMessage(watermark: number): void }; schedule?(): void;
  state: { active: boolean; closing: boolean; relinquished: boolean }; prepareWake: typeof prepareMailWake;
};

const receiptRef = (id: string) => ({ domain: 'execution.peerReceipt', id });
const activeWriter = (deps: PeerWake) => deps.state.active && !deps.state.closing && !deps.state.relinquished;

function canCarryNodeBudget(tx: TransactionReader, scope: ExecutionScope | undefined) {
  if (scope?.scope !== 'node') return false;
  const installed = readInstalledPresets(tx);
  if (installed.length === 0) return true;
  return readNodeScopeCapabilities(tx, scope.scopeId)?.canCarryBudget ?? false;
}

function canCarryScopeCredentials(tx: TransactionReader, scope: ExecutionScope) {
  const installed = readInstalledPresets(tx);
  if (installed.length === 0) return scope.scope === 'node';
  return scope.scope === 'world'
    ? canCarryCredentialGrant(installed, { kind: 'world' })
    : readNodeScopeCapabilities(tx, scope.scopeId)?.canCarryCredential ?? false;
}

function moneyLedgers(tx: TransactionReader, scope: ExecutionScope | undefined, accountRef: string, apiKey: boolean) {
  const scopes: LedgerScope[] = [{ kind: 'world', scopeId: tx.world.worldId }];
  if (scope?.scope === 'node' && canCarryNodeBudget(tx, scope)) scopes.push({ kind: 'node', scopeId: scope.scopeId });
  if (apiKey) scopes.push({ kind: 'accountMoney', scopeId: accountRef });
  let currency = 'USD';
  for (const ledgerScope of scopes) {
    const id = ledgerId(ledgerScope);
    const row = tx.readRow({ domain: 'budget.ledger', id }) ?? tx.readRow({ domain: 'budget.limit', id });
    const stored = row?.value.scope as LedgerScope | undefined;
    if (stored?.currency) { currency = stored.currency; break; }
  }
  return { scopes, currency };
}

// Let the budget writer publish a first threshold and apply any newer official reading.
function knownPeerBrake(tx: TransactionReader, seat: Occupant, scope?: ExecutionScope) {
  const registered = readRegisteredAccount(tx, seat.accountRef);
  if (!registered || registered.suspectedIdentitySourceRef) return true;
  const apiKey = registered.account.registration.authMode === 'apiKey';
  const status = tx.readRow({ domain: 'occupancy.accountStatus', id: seat.accountRef })?.value as AccountBudgetState | undefined;
  const credits = !apiKey && status?.ordinaryUsageAllowed === false;
  if (status?.state === 'loginRequired' || (status?.state === 'exhausted' && !credits) ||
      (status?.state === 'cooldown' && (status.retryAtMs === undefined || status.retryAtMs > Date.now()))) return true;

  const { scopes, currency } = moneyLedgers(tx, scope, seat.accountRef, apiKey);
  const stopped = (scope: LedgerScope, observedAt?: number) => {
    const balance = readLedger(tx, scope).value;
    const recordedAt = scope.kind === 'accountWindow' ? balance.windowObservedAtMs : balance.creditsBalance?.observedAtMs;
    if (observedAt !== undefined && observedAt > (recordedAt ?? -1)) return false;
    return (balance.notified === 100 && atLimit(balance)) || (scope.kind === 'accountCredits' &&
      balance.creditsBalance !== undefined && balance.creditsBalance.amount <= balance.reserved);
  };
  if (scopes.some(scope => stopped({ ...scope, currency }))) return true;
  if (credits) {
    const id = ledgerId({ kind: 'accountCredits', scopeId: seat.accountRef });
    const limit = tx.readRow({ domain: 'budget.limit', id })?.value;
    return !limit?.creditsEnabled || stopped(limit.scope as LedgerScope, status?.credits?.basis.observedAtMs);
  }
  return !apiKey && seat.accountWindowIds.some(windowId => stopped({ kind: 'accountWindow', scopeId: seat.accountRef, windowId },
    status?.windows?.find(w => w.windowId === windowId)?.basis.observedAtMs));
}

function publish<T>(deps: PeerWake, method: string, run: (tx: WriteTransaction) => T) {
  const before = watermark(deps.db);
  const result = deps.commit(method, run);
  const after = watermark(deps.db);
  if (after > before) deps.committed?.postMessage(after);
  return result;
}

function prepareRemote(deps: PeerWake, tx: WriteTransaction, role: RoleAddress, link: PeerLink, seat: Occupant,
  unsent?: MailIntent, occurrence?: OccurrenceRequest): RemoteOpenRound | undefined {
  const { db } = deps;
  if (unsent && (!sameInstance(unsent.execution, seat.execution) || unsent.round.sessionId !== seat.sessionId ||
      unsent.round.occupancyGeneration !== seat.occupancyGeneration || unsent.round.attemptId !== seat.attemptId)) return;
  if (dispatchStatus(tx, role).paused) return;
  const trigger = occurrence && {
    ...occurrence,
    boundary: (round: RoundAttempt['binding']['round']) => safeWakeBoundary(db, tx, round)
  };
  const mailWake = unsent || trigger ? undefined : nextMail(db, tx, role);
  const selected = unsent ? { scope: unsent.scope, workspace: unsent.workspace } :
    trigger ? occurrenceSelection(db, tx, role, trigger) : mailWake?.selection;
  if (!selected?.scope || !currentPlacement(tx, role)) return;
  const prepared = preparePeerInput(db, tx, role, link, seat, { ...selected, scope: selected.scope }, unsent);
  if (!prepared) return;
  const { account, profile, estimate, windows, input, round, tree } = prepared;
  const { currency } = moneyLedgers(tx, selected.scope, seat.accountRef, account.registration.authMode === 'apiKey');
  const scopeKey = selected.scope.scope === 'world' ? 'world' : selected.scope.scopeId;
  const requested = (canCarryScopeCredentials(tx, selected.scope) ? link.credentialRefs?.[scopeKey] ?? [] : []).map(item =>
    typeof item === 'string' ? { credentialRef: item, resourceKind: 'credential' as const } : item);
  const intent = deps.prepareWake(db, tx, budgetFor(), { round, tree, workspace: profile.workspace,
    credentialRefs: requested.filter(item => item.resourceKind !== 'browserIdentity').map(item => item.credentialRef), roleInput: input,
    ...(mailWake && { mailSelection: mailWake }), ...(trigger && { occurrence: trigger }), estimate: {
      intentId: unsent?.intentId ?? randomUUID(), estimatedMicros: estimate.estimatedMicros, currency,
      ...(estimate.tokens && { tokens: estimate.tokens }), ...(estimate.estimatedCredits && { estimatedCredits: estimate.estimatedCredits }), windows: windows.map(w => w!),
      basis: { kind: 'estimated', observedAtMs: Date.now(), confidence: 'low',
        sourceRef: profile.accountRef, reason: '执行机轮前用量预估' } } });
  if (!intent) return;
  freezePeerGrants(tx, round, requested);
  const local = { deviceId: tx.world.deviceId, instanceId: tx.world.instanceId };
  const header = { sender: local, receiver: link.execution, protocolMajor: 1, requestId: intent.intentId,
    connectionGeneration: link.connectionGeneration, engineLaunchId: link.engineLaunchId };
  const open = takeOpen(tx, round.attemptId, { local, peer: link.execution, ...header },
    { kind: 'tree.challenge', challenge: randomUUID(), tree, header }, deps.options.buildId);
  if (!open) return;
  const { permit, workspace, inputs } = open;
  const launch = { header: open.header, tree, permit, workspace, parameterDigest: openRoundDigest(open) };
  const frame: RemoteOpenRound = { kind: 'execution.openRound', launch, inputs };
  const error = checkRemoteOpenRound(link, undefined, frame);
  if (error) throw Error('Invalid remote launch: ' + error);
  const first = claimHandoffInput(tx, round)?.input;
  const challenge = tx.readRow({ domain: 'execution.send', id: round.attemptId })!.value.challenge;
  put(tx, { domain: 'execution.peerOpenContext', id: round.attemptId }, { account, challenge,
    systemPrompt: first ? handoffPrompt(first) : input.prompt, settingsVersion: input.settingsVersion,
    credentialNames: canCarryScopeCredentials(tx, selected.scope) ? link.credentialNames?.[scopeKey] ?? {} : {}, open });
  put(tx, launchRef(round.attemptId), launch);
  return frame;
}

type PeerOriginal = PendingOriginal<'execution.remoteLaunch', { launch: Launch; attemptVersion: number; admissionVersion: number }>;
type PeerOutcome = Awaited<ReturnType<PeerExecutionPort['lookup']>>;

function pendingPeerOpen(tx: TransactionReader, launch: Launch): PeerOriginal | undefined {
  const { round } = launch.permit.binding;
  const id = round.attemptId;
  const row = tx.readRow(launchRef(id)), attempt = tx.readRow(attemptRef(id));
  const reservation = tx.readRow({ domain: 'budget.reservation', id: launch.permit.intentId });
  if (!row || !isDeepStrictEqual(row.value, launch) || tx.readRow(receiptRef(id)) || !attempt ||
      !isDeepStrictEqual(attempt.value.binding, launch.permit.binding) ||
      attempt.value.terminalSourceId || attempt.value.state === 'released' || attempt.value.state === 'terminated' ||
      !reservation || reservation.value.state === 'released') return;
  const admission = tx.readRow({ domain: 'execution.peerAdmission', id });
  return { world: tx.world, domain: 'execution.remoteLaunch', originalId: id, version: row.version,
    generation: round.occupancyGeneration, identity: { launch, attemptVersion: attempt.version, admissionVersion: admission?.version ?? 0 },
    evidenceRefs: [launch.header.requestId, launch.permit.permitId] };
}

async function peerObservation(launch: Launch, call: () => Promise<PeerOutcome>): Promise<RecoveryObservation<PeerOutcome, never>> {
  try {
    const evidence = await call();
    if (!isDeepStrictEqual(evidence.launch, launch) || evidence.state === 'unknown') return { state: 'unknown', evidence };
    return { state: evidence.state === 'accepted' ? 'received' : 'notSent', evidence };
  } catch { return { state: 'unknown' }; }
}

function peerOpenRecovery(deps: PeerWake, link: PeerRoute): PendingRecovery<PeerOriginal, PeerOutcome, never> {
  return {
    register(tx, original) {
      return isDeepStrictEqual(pendingPeerOpen(tx, original.identity.launch), original) ? original : undefined;
    },
    async lookup(original) {
      const { launch } = original.identity;
      return { original, observation: await peerObservation(launch, () => deps.peer!.lookup(link, launch)) };
    },
    settle(tx, decision) {
      if (!this.register(tx, decision.original)) return 'stale';
      const { originalId: id, identity: { launch: original } } = decision.original;
      const attempt = tx.readRow(attemptRef(id))!.value as RoundAttempt;
      const reservation = tx.readRow({ domain: 'budget.reservation', id: original.permit.intentId })!.value;
      const admission = { domain: 'execution.peerAdmission', id };
      const outcome = decision.observation.evidence;
      function unknown(reason: string) {
        if (attempt.state === 'needsReconciliation') return 'unchanged' as const;
        markUnconfirmed(tx, { attemptId: id, reason });
        return 'applied' as const;
      }
      if (!authenticated(tx, original.permit.binding.execution, link) || decision.observation.state === 'unknown' || !outcome || outcome.state === 'unknown') {
        const disconnected = !outcome && tx.readRow(admission)?.value.link;
        if (disconnected) put(tx, admission, { requestId: original.header.requestId });
        const status = unknown('等待执行机核对原启动号');
        return disconnected ? 'applied' : status;
      }
      if (outcome.state === 'rejected') {
        const report = outcome.rejection;
        if (reservation.state !== 'reserved' || !validRejection(report) || report.attemptId !== id || report.permitId !== original.permit.permitId ||
            report.header.requestId !== original.header.requestId ||
            checkInboundHeader({ local: deps.world, peer: link.execution, engineLaunchId: link.engineLaunchId,
              connectionGeneration: link.connectionGeneration }, report.header) ||
            attempt.inputState === 'vendorAccepted' || attempt.inputState === 'consumed' ||
            tx.readRow(openInputRef(id)) || (tx.readRow({ domain: 'budget.permitUse', id: original.permit.permitId }) &&
              !tx.readRow({ domain: 'execution.peerHandshake', id })?.value.checkpoint)) {
          return unknown('执行机回执与原启动或已用凭证不符');
        }
        tx.apply(rejectRound(tx, original, report));
        const intent = tx.readRow(intentRef(id))!.value as MailIntent;
        requeueUnsentMail(tx, intent);
        for (const messageId of intent.messageIds) {
          if (!tx.readRow(roundDeliveryRef(messageId, intent.round.role))?.value.round) continue;
          const change = returnUnsentDelivery(tx, messageId, intent.round);
          if (change) tx.apply(change);
        }
      } else {
        const current = tx.readRow({ domain: 'occupancy.current', id: original.permit.binding.round.role.roleId })?.value;
        if (reservation.state === 'reserved' && current?.attemptId === id && attempt.state === 'needsReconciliation') put(tx, attemptRef(id), { ...attempt, state: 'starting' });
      }
      if (outcome.state === 'accepted' && !tx.readRow({ domain: 'budget.permitUse', id: original.permit.permitId })) {
        const { world, execution, engineLaunchId, connectionGeneration, subject, trustVersion, accountRef } = link;
        const bound = { world, execution, engineLaunchId, connectionGeneration, subject, trustVersion, accountRef };
        if (isDeepStrictEqual(tx.readRow(admission)?.value.link, bound) && attempt.state !== 'needsReconciliation') return 'unchanged';
        resolveInvalidReport(tx, id, '执行机已确认收到原启动号。');
        if (!isDeepStrictEqual(tx.readRow(admission)?.value.link, bound)) put(tx, admission, { requestId: original.header.requestId, link: bound });
        return 'applied';
      }
      resolveInvalidReport(tx, id, outcome.state === 'accepted' ? '执行机已确认收到原启动号。' : '执行机已确认拒绝原启动，预留已释放。');
      put(tx, receiptRef(id), { state: outcome.state, requestId: original.header.requestId });
      return 'applied';
    },
  };
}

async function remoteReceipt(deps: PeerWake, link: PeerRoute | PeerLink, launch: Launch, frame?: RemoteOpenRound) {
  const recovery = peerOpenRecovery(deps, link);
  const original = deps.commit('execution.originalPeerOpen', tx => pendingPeerOpen(tx, launch));
  if (!original) return;
  let observation: RecoveryObservation<PeerOutcome, never>;
  if (frame && 'estimate' in link) {
    const context = deps.commit('execution.originalOpenContext', tx => {
      const saved = tx.readRow({ domain: 'execution.peerOpenContext', id: original.originalId })?.value as PeerOpenContext | undefined;
      return saved && { account: saved.account, challenge: saved.challenge, credentialNames: saved.credentialNames,
        systemPrompt: saved.systemPrompt, settingsVersion: saved.settingsVersion };
    });
    observation = await peerObservation(launch, () => deps.peer!.open(link, frame, context));
  } else {
    ({ observation } = await recovery.lookup(original));
  }
  if (!activeWriter(deps)) return;
  const result = publish(deps, 'execution.remoteReceipt', tx => {
    const status = recovery.settle(tx, { original, observation });
    const receipt = tx.readRow(receiptRef(original.originalId));
    if (!receipt) return 'retry';
    if (status === 'applied' && receipt.value.state === 'rejected') return 'rejected';
  });
  if (result === 'rejected' && deps.schedule) setImmediate(deps.schedule);
  if (result === 'retry') return 'retry' as const;
}

// An asynchronous connect or lookup may overlap a replacement. Re-read the seat
// and grant in the writer before admission. Only a freshly committed frame may be sent.
export async function drivePeerRound(deps: PeerWake, role: RoleAddress, unsent?: MailIntent, occurrence?: OccurrenceRequest) {
  const row = deps.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(role.roleId);
  const seat = row && JSON.parse(String(row.value_json)) as Occupant;
  if (!seat?.execution || sameInstance(seat.execution, deps.world))
    return unsent && !sameInstance(unsent.execution, deps.world) ? 'handled' : 'local';
  if (!seat.sessionId || !activeWriter(deps) || !deps.peer) return 'handled';

  // Inspect durable work without generating a writer commit on each scheduler sweep.
  const query = deps.db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const tx: TransactionReader = { world: deps.world, commitSequence: watermark(deps.db), findReceipt: () => undefined,
    readRow(ref) {
      const row = query.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    } };
  const attemptId = seat.attemptId;
  const attempt = attemptId ? tx.readRow(attemptRef(attemptId))?.value : undefined;
  const live = attempt && !attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'terminated';
  const original = live && attemptId && !tx.readRow(receiptRef(attemptId)) &&
    tx.readRow(launchRef(attemptId))?.value as Launch | undefined;
  if (!original) {
    if (dispatchStatus(tx, role).paused || (live && (!unsent || unsent.round.attemptId !== attemptId ||
        attempt.inputState !== 'intentRecorded'))) return 'handled';
    if (tx.readRow({ domain: 'occupancy.placement', id: role.roleId })?.value.state === 'pendingHandoff') return 'handled';
    const selected = unsent ?? (occurrence ? pendingOccurrenceSelection(deps.db, tx, role,
      { ...occurrence, boundary: round => safeWakeBoundary(deps.db, tx, round) }) : nextMailSelection(deps.db, tx, role));
    if (!selected?.scope) return 'handled';
    if (!unsent && deps.probes) {
      if (latestVendorRound(deps.db, role, seat.sessionId, seat.occupancyGeneration)) {
        const pending = deps.probes.pending(role.roleId);
        if (pending) await pending;
        if (!activeWriter(deps)) return 'handled';
      }
      const status = tx.readRow({ domain: 'occupancy.accountStatus', id: seat.accountRef })?.value;
      if (status && (status.state === 'loginRequired' || status.state === 'exhausted' || status.state === 'cooldown' &&
          (typeof status.retryAtMs !== 'number' || Date.now() >= status.retryAtMs ||
           ownerRequestedRecheck(tx, role, { accountRef: seat.accountRef, sourceRef: String(status.sourceRef) })))) {
        await deps.probes.recover({ round: { role, sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration,
          roundId: randomUUID(), attemptId: randomUUID() }, tree: { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 },
          ...(occurrence && { occurrence: { ...occurrence, boundary: round => safeWakeBoundary(deps.db, tx, round) } }) }, budgetFor());
        if (!activeWriter(deps)) return 'handled';
      }
    }
    if (!unsent && knownPeerBrake(tx, seat, selected.scope)) return 'handled';
  }
  if (placementTrustError(tx, seat.execution)) {
    if (original && attempt?.state === 'starting') publish(deps, 'execution.unconfirmedPeer', writer =>
      markUnconfirmed(writer, { attemptId: original.permit.binding.round.attemptId, reason: '原执行机授权已变更，等待核对' }));
    return 'handled';
  }
  // A queued launch already has an authenticated route. Poll that binding for its original
  // receipt, without re-describing the account or negotiating another startup.
  const queued = original && tx.readRow({ domain: 'execution.peerAdmission', id: original.permit.binding.round.attemptId })?.value.link as PeerRoute | undefined;
  if (original && queued && authenticated(tx, seat.execution, queued))
    return await remoteReceipt(deps, queued, original) ?? 'handled';
  const pending = original && pendingPeerOpen(tx, original);
  const link = await deps.peer.connect(deps.world, seat.execution, seat.accountRef, seat.model,
      original ? undefined : readRegisteredAccount(tx, seat.accountRef)?.account).catch(() => undefined);
  if (!activeWriter(deps)) return 'handled';
  if (!link && !original) return 'retry';
  const frame = publish(deps, 'execution.prepareRemote', tx => {
    const current = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value as Occupant | undefined;
    if (!current || !isDeepStrictEqual(current, seat)) return;
    if (original && (!pending || !isDeepStrictEqual(pending, pendingPeerOpen(tx, original)))) return;
    if (!link || link.accountRef !== seat.accountRef || !authenticated(tx, seat.execution, link)) {
      if (original && tx.readRow(attemptRef(original.permit.binding.round.attemptId))?.value.state === 'starting')
        markUnconfirmed(tx, { attemptId: original.permit.binding.round.attemptId, reason: '原执行机离线，等待核对' });
      return;
    }
    if (original) return original;
    return prepareRemote(deps, tx, role, link, seat, unsent, occurrence);
  });
  if (link && frame) {
    const result = 'kind' in frame ? await remoteReceipt(deps, link, frame.launch, frame) : await remoteReceipt(deps, link, frame);
    if (result === 'retry') return 'retry';
  }
  return !link ? 'retry' : 'handled';
}

// A replaced or closed seat still owes an outcome for its original consumption.
export async function reconcileRetiredLaunch(deps: PeerWake, launch: Launch) {
  const { execution, accountRef, model } = launch.permit.binding;
  if (!activeWriter(deps) || deps.commit('execution.originalTrust', tx => placementTrustError(tx, execution))) return;
  const link = await deps.peer?.connect(deps.world, execution, accountRef, model).catch(() => undefined);
  if (!activeWriter(deps)) return;
  if (!link) return 'retry' as const;
  if (link.accountRef !== accountRef) return;
  if (deps.commit('execution.checkOriginalPeer', tx => authenticated(tx, execution, link)))
    return remoteReceipt(deps, link, launch);
}
