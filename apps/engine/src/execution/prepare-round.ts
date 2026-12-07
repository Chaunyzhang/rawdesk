import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { sameInstance } from '@rawdesk/contracts/devices';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { freezePeerGrants } from './peer-grants.js';
import type { PeerOpenContext } from './peer-placement.js';
import { type AccountBudgetState } from '@rawdesk/budget/reserve';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { checkInboundHeader } from '@rawdesk/command-runtime/round-ports';
import { roundDeliveryRef, returnUnsentDelivery } from '@rawdesk/conversations/delivery';
import { atLimit, readLedger, ledgerId } from '@rawdesk/budget/limits';
import { rejectRound } from '@rawdesk/command-runtime/admit-round';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { readAccountBinding, readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import type { Occupant } from '@rawdesk/occupancy/attempt';
import { authenticated, currentPlacement, launchRef, placementTrustError, remoteProfile,
  type Launch, type PeerExecutionPort, type PeerLink, type PeerRoute } from './peer-placement.js';
import { resolveInvalidReport } from './ingest.js';
import { takeOpen, markUnconfirmed } from './dispatch.js';
import { intentRef, requeueUnsentMail } from './wake.js';
import { boundaryServed } from './round-boundary.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type { CompanyAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { OpenRound } from '@rawdesk/contracts/driver';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { handoffInputRef } from '@rawdesk/occupancy/attempt';
import { claimHandoffInput } from '@rawdesk/occupancy/handoff';
import { handoffPrompt } from './handoff-material.js';
import { dispatchStatus } from '@rawdesk/occupancy/close-worker';
import { grantRef } from '@rawdesk/privacy/grant';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { clearAgentMissing } from '@rawdesk/owner-inbox/system-messages';
import { roleAgent } from './role-agent.js';
import { explicitProfile, missingAccountNotice, type LaunchProfile } from './account-config.js';
import { accountRecheckRef, latestVendorRound, observeDiscoveredLogin, ownerRequestedRecheck } from './account-recovery.js';
import { restoredRound } from './version-schedule.js';
import { currentBoundaryCredentials } from './boundary-credentials.js';
import { safeWakeBoundary } from './wait-boundary.js';
import { prepareRoleSession, settingsFor } from './role-input.js';
import { executionConfig, budgetFor } from './round-config.js';
import { attemptRef, pendingOccurrenceSelection, occurrenceSelection, nextMailSelection, put, type prepareMailWake, type MailIntent, type WakeRequest } from './wake.js';

export interface IdleRound {
  tree: OpenRound['tree']; generation: number; proxyHeader: OpenRound['header'];
  configuration: string; systemPrompt?: string; through: number; cliSecret: string; occupancyGeneration: number;
}

type LaunchConfig = LaunchProfile;
const accountSnapshot = (binding: Pick<LaunchConfig, 'accountRef' | 'accountConfigVersion'>) =>
  ({ domain: 'backups.configuration', id: JSON.stringify(['account', binding.accountRef, binding.accountConfigVersion, null]) });

export function prepareRound(deps: {
  options: Start; company: CompanyAddress; db: DatabaseSync; commit: Commit;
  recheck?(request: WakeRequest, budget: ReturnType<typeof budgetFor>): void;
  idle: Map<string, IdleRound>; prepareWake: typeof prepareMailWake;
}, role: RoleAddress, unsent?: MailIntent, occurrence?: Omit<NonNullable<WakeRequest['occurrence']>, 'boundary'>) {
  const { options, db, commit, idle, prepareWake } = deps;
  return commit('execution.prepare', tx => {
    const placed = currentPlacement(tx, role);
    if (placed && !sameInstance(placed.execution, options.instance)) return;
    const local = executionConfig(options.endpoint.instanceRoot);
    if (dispatchStatus(tx, role).paused) return;
    const currentId = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.attemptId;
    const wait = typeof currentId === 'string' ? tx.readRow({ domain: 'wakeups.finishRound', id: currentId })?.value : undefined;
    if (typeof currentId === 'string' && wait && !wait.disposition) {
      const attempt = tx.readRow(attemptRef(currentId))?.value as RoundAttempt<'wire'> | undefined;
      if (attempt && attempt.state !== 'released' && attempt.state !== 'terminated' && safeWakeBoundary(db, tx, attempt.binding.round)) return;
    }
    const trigger = occurrence && { ...occurrence, boundary: (round: RoundAttempt['binding']['round']) => safeWakeBoundary(db, tx, round) };
    const prior = unsent && tx.readRow(attemptRef(unsent.round.attemptId))?.value as RoundAttempt<'wire'> | undefined;
    const selected = unsent ? { scope: unsent.scope ?? workScope(tx, prior?.binding ?? {}, role), workspace: unsent.workspace }
      : trigger ? occurrenceSelection(db, tx, role, trigger) : nextMailSelection(db, tx, role);
    if (!selected) return;
    const { scope, workspace } = selected;
    const snapshot = prior && tx.readRow(accountSnapshot(prior.binding))?.value.contents;
    const frozen: LaunchConfig | undefined = unsent?.launchProfile ?? (typeof snapshot === 'string' ? JSON.parse(snapshot) : undefined);
    const account = roleAgent(tx, role, scope, local, true);
    // The Stage-1 profile describes exactly one local Claude installation. Never
    // use its executable, price, or credentials for a different registration.
    const localBinding = account.source === 'explicit' && isDeepStrictEqual(account.account.registration.execution, options.instance);
    const configured = account.source === 'legacy' ? account.config : localBinding
      ? explicitProfile(options.endpoint.instanceRoot, account.account, account.binding.selection, local) : undefined;
    const profile: LaunchConfig | undefined = frozen ?? configured;
    if (!profile) {
      if (account.source === 'missing' || localBinding) {
        const notice = missingAccountNotice(tx, role, scope, localBinding);
        if (notice.rows.length) tx.apply(notice);
      }
      return;
    }
    if (configured) {
      const rows = clearAgentMissing(tx, role, scope);
      if (rows.length) tx.apply({ rows });
    }
    if (!unsent && profile.account) {
      const state = observeDiscoveredLogin(tx, options.endpoint.instanceRoot, profile.account, role, scope);
      if (state === 'identityChanged') return;
      // A stopped vendor session reaches the original-session probe below. Before
      // the first round, discovery is the only source that can clear this stop.
      if (!tx.readRow({ domain: 'execution.accountStop', id: profile.account.accountRef }) &&
          (state === 'loginRequired' || state === 'exhausted' &&
          tx.readRow({ domain: 'occupancy.accountStatus', id: profile.account.accountRef })?.value.ordinaryUsageAllowed !== false)) return;
    }
    const currentSession = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.sessionId;
    const restored = typeof currentSession === 'string' ? restoredRound(tx, role.roleId, currentSession) : undefined;
    const config = restored && restored.runtime.accountRef === profile.accountRef && restored.runtime.accountConfigVersion === profile.accountConfigVersion
      ? { ...profile, driverVersion: restored.version.driverVersion } : profile;
    const model = !frozen && account.source === 'explicit' ? account.binding.selection.model ?? config.model : config.model;
    const appointed = config.account || account.source === 'legacy' && 'inherited' in account;
    const input = unsent?.roleInput ?? settingsFor(tx, role, selected);
    const pendingTree = restored && !boundaryServed(db, restored.handoffId) ? restored.session.tree : undefined;
    const immutableSeat = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
    const sameBoundary = !!pendingTree && !!immutableSeat && immutableSeat.model === model &&
      immutableSeat.accountRef === config.accountRef && immutableSeat.accountConfigVersion === config.accountConfigVersion &&
      immutableSeat.businessId === scope.businessId && isDeepStrictEqual(immutableSeat.execution, options.instance);
    const holder = unsent ? unsent.round : prepareRoleSession(db, tx, role, input, {
      execution: options.instance, accountRef: config.accountRef, accountConfigVersion: config.accountConfigVersion,
      accountWindowIds: config.windows.map(window => window.windowId), model,
      driverVersion: config.driverVersion, grantVersion: 0, ruleVersion: 0,
    }, { hotReload: sameBoundary, ...(appointed && !config.officialDefaultModel && { selectedModel: model }) });
    if (!holder) return;
    const round = unsent?.round ?? { role, attemptId: randomUUID(), roundId: randomUUID(),
      sessionId: holder.sessionId, occupancyGeneration: holder.occupancyGeneration };
    const bound = prior?.binding ?? tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
    if (!bound || typeof bound.model !== 'string' || bound.accountRef !== config.accountRef || bound.accountConfigVersion !== config.accountConfigVersion ||
      bound.driverVersion !== config.driverVersion) return;
    const businessId = scope.businessId;
    const credentials = businessId === undefined ? {} : config.credentials?.[businessId] ?? {};
    const grants = businessId === undefined ? [] : Object.keys(credentials).map(credentialRef =>
      tx.readRow(grantRef({ businessId, execution: options.instance, credentialRef }))?.version ?? 0);
    const configuration = JSON.stringify([round.sessionId, round.occupancyGeneration, scope, bound.settingsVersion,
      workspace, bound.model, config.executable, config.configDir, config.accountConfigVersion,
      config.accountRef, config.driverVersion, config.sharedRoot, config.officialDefaultModel, config.authMode, credentials, grants]);
    const previous = idle.get(role.roleId);
    const priorIntent = typeof currentId === 'string' ? tx.readRow({ domain: 'execution.mailIntent', id: currentId })?.value as MailIntent | undefined : undefined;
    const sameSession = priorIntent?.round.sessionId === round.sessionId;
    // A prewarmed process already inherited its OS environment. Retire it before
    // sending any new input when the live grant, scope or frozen role prompt changed.
    const originalInput = pendingTree ? (tx.readRow({ domain: 'execution.mailIntent', id: restored!.originalAttempt })?.value as MailIntent)?.roleInput : undefined;
    const settingsChanged = originalInput && (originalInput.settingsVersion !== input.settingsVersion || originalInput.prompt !== input.prompt);
    const carry = pendingTree && restored?.carry && tx.readRow(handoffInputRef(restored.handoffId))?.value.input;
    const replacePrepared = !!pendingTree && sameBoundary && round.sessionId === currentSession && ((settingsChanged && !carry) ||
      !currentBoundaryCredentials(tx, pendingTree.launchId, businessId, options.instance, credentials));
    const selectedTree = sameBoundary && round.sessionId === currentSession && !replacePrepared ? pendingTree : undefined;
    const resume = replacePrepared && carry ? undefined : unsent?.resume ?? (replacePrepared ? { vendorSessionId: restored!.vendorSessionId, generation: restored!.generation + 1 } : undefined) ?? (sameSession && wait?.disposition === 'released' ? wait.resume as MailIntent['resume'] :
      sameSession && typeof currentId === 'string' && tx.readRow(attemptRef(currentId))?.value.state === 'released' ? priorIntent?.resume : undefined);
    const reuse = !replacePrepared && !resume && previous?.configuration === configuration ? previous : undefined;
    if (trigger && reuse) {
      const peer = tx.readRow({ domain: 'execution.hostCommands', id: reuse.tree.launchId })?.value;
      const versions = peer?.commandVersions as Record<string, number> | undefined;
      if (!isDeepStrictEqual(peer?.tree, reuse.tree) || (versions?.['driver.openRoundV2'] ?? 0) < 1) return;
    }
    const request: WakeRequest = {
      round, ...(replacePrepared && (!unsent || !isDeepStrictEqual(unsent.tree, pendingTree)) && { replacesPrepared: pendingTree }), ...(resume && { resume }), ...(trigger && { occurrence: trigger }), tree: unsent?.tree ?? selectedTree ?? reuse?.tree ?? { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 },
      workspace, roleInput: input, ...(appointed && { launchProfile: config }), credentialRefs: Object.keys(credentials), estimate: {
        intentId: unsent?.intentId ?? randomUUID(), currency: config.currency,
        estimatedMicros: config.estimatedMicros, ...(config.estimatedCredits && { estimatedCredits: config.estimatedCredits }), windows: config.windows, basis: {
          kind: 'estimated', observedAtMs: Date.now(), confidence: 'low',
          reason: '本机 Agent 的轮前用量预估', sourceRef: config.estimateSource,
        },
      },
    };
    const budget = budgetFor(config, db);
    if (!unsent) {
      const status = tx.readRow({ domain: 'occupancy.accountStatus', id: config.accountRef })?.value;
      const ref = accountRecheckRef(role, round.sessionId, scope, config.accountRef);
      const pending = tx.readRow(ref)?.value.pending;
      if (pending || status?.state === 'loginRequired' || status?.state === 'cooldown' ||
          status?.state === 'exhausted' && status.ordinaryUsageAllowed !== false) {
        // Another role may restore this account first, or budget may still hold this wake.
        // Keep the original session check attached to this seat until its own admission commits.
        if (!pending) put(tx, ref, { pending: true });
        if (status?.state !== 'cooldown' || typeof status.retryAtMs !== 'number' || Date.now() >= status.retryAtMs ||
            ownerRequestedRecheck(tx, role, { accountRef: config.accountRef, sourceRef: String(status.sourceRef) })) deps.recheck?.(request, budget);
        return;
      }
    }
    const intent = prepareWake(db, tx, budget, request);
    if (!intent) {
      if (!unsent && tx.readRow({ domain: 'occupancy.accountStatus', id: config.accountRef })?.value.ordinaryUsageAllowed === false)
        deps.recheck?.(request, budget);
      return;
    }
    if (typeof currentId === 'string' && currentId !== intent.round.attemptId && wait && !wait.disposition)
      put(tx, { domain: 'wakeups.finishRound', id: currentId }, { ...wait, disposition: 'retained' });
    const ref = accountSnapshot(config);
    if (!tx.readRow(ref)) tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1,
      value: { contents: canonicalOwnerJSON(config) } } }] });
    const first = claimHandoffInput(tx, round)?.input;
    const systemPrompt = reuse?.systemPrompt ?? (first ? handoffPrompt(first) : input.prompt);
    const recoveryTree = unsent?.resume && tx.readRow({ domain: 'execution.accountRecovery', id: round.attemptId })?.value.tree as OpenRound['tree'] | undefined;
    const retiringTree = pendingTree && !isDeepStrictEqual(pendingTree, intent.tree)
      ? { tree: pendingTree, occupancyGeneration: round.occupancyGeneration } : previous ?? (recoveryTree && !isDeepStrictEqual(recoveryTree, intent.tree)
      ? { tree: recoveryTree, occupancyGeneration: round.occupancyGeneration } : undefined);
    return { intent, scope, request, credentials, configuration, reuse, boundaryTree: selectedTree, previous: retiringTree, systemPrompt,
      config: { ...config, model: bound.model }, budget };
  });
}

const validRejection = driverValidator('#/definitions/OpenRoundRejected');

type PeerWake = {
  company: CompanyAddress; db: DatabaseSync; commit: Commit; peer?: PeerExecutionPort;
  probes?: Pick<ReturnType<typeof import('./account-probes.js').companyAccountProbes>, 'recover' | 'pending'>;
  options: Pick<Start, 'buildId'>; committed?: { postMessage(watermark: number): void }; schedule?(): void;
  state: { active: boolean; closing: boolean; relinquished: boolean }; prepareWake: typeof prepareMailWake;
};
type OccurrenceRequest = Omit<NonNullable<WakeRequest['occurrence']>, 'boundary'>;

const receiptRef = (id: string) => ({ domain: 'execution.peerReceipt', id });
const activeWriter = (deps: PeerWake) => deps.state.active && !deps.state.closing && !deps.state.relinquished;

function moneyLedgers(tx: TransactionReader, businessId: string | undefined, accountRef: string, apiKey: boolean) {
  const scopes: LedgerScope[] = [{ kind: 'company', scopeId: tx.company.companyId }];
  if (businessId) scopes.push({ kind: 'business', scopeId: businessId });
  if (apiKey) scopes.push({ kind: 'accountMoney', scopeId: accountRef });
  let currency = 'USD';
  for (const scope of scopes) {
    const id = ledgerId(scope);
    const row = tx.readRow({ domain: 'budget.ledger', id }) ?? tx.readRow({ domain: 'budget.limit', id });
    const stored = row?.value.scope as LedgerScope | undefined;
    if (stored?.currency) { currency = stored.currency; break; }
  }
  return { scopes, currency };
}

// Let the budget writer publish a first threshold and apply any newer official reading.
function knownPeerBrake(tx: TransactionReader, seat: Occupant, businessId?: string) {
  const registered = readRegisteredAccount(tx, seat.accountRef);
  if (!registered || registered.suspectedIdentitySourceRef) return true;
  const apiKey = registered.account.registration.authMode === 'apiKey';
  const status = tx.readRow({ domain: 'occupancy.accountStatus', id: seat.accountRef })?.value as AccountBudgetState | undefined;
  const credits = !apiKey && status?.ordinaryUsageAllowed === false;
  if (status?.state === 'loginRequired' || (status?.state === 'exhausted' && !credits) ||
      (status?.state === 'cooldown' && (status.retryAtMs === undefined || status.retryAtMs > Date.now()))) return true;

  const { scopes, currency } = moneyLedgers(tx, businessId, seat.accountRef, apiKey);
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
  if (dispatchStatus(tx, role).paused || (link.commandVersions?.['execution.openRound'] ?? 0) < 1) return;
  const trigger = occurrence && { ...occurrence, commandVersions: link.commandVersions!,
    boundary: (round: RoundAttempt['binding']['round']) => safeWakeBoundary(db, tx, round) };
  const selected = unsent ? { scope: unsent.scope, workspace: unsent.workspace } :
    trigger ? occurrenceSelection(db, tx, role, trigger) : nextMailSelection(db, tx, role);
  if (!selected?.scope || !currentPlacement(tx, role)) return;
  const selection = readAccountBinding(tx, role, selected.scope)?.selection ?? { accountRef: seat.accountRef, model: seat.model };
  const account = readRegisteredAccount(tx, seat.accountRef);
  if (!account || account.suspectedIdentitySourceRef || selection.accountRef !== seat.accountRef) return;
  const profile = remoteProfile(db, tx, role, 'execution.prepare', seat.execution, selection, account.account, selected.workspace);
  if ('error' in profile) return;
  const estimate = link.estimate;
  if (!estimate || !Number.isSafeInteger(estimate.estimatedMicros) || estimate.estimatedMicros < 0) return;
  const windows = profile.accountWindowIds.map(id => estimate.windows?.find(w => w.windowId === id));
  if (windows.some(w => !w || !Number.isSafeInteger(w.reservedBps) || w.reservedBps < 0)) return;
  const input = unsent?.roleInput ?? settingsFor(tx, role, { ...selected, scope: selected.scope });
  const holder = unsent?.round ?? prepareRoleSession(db, tx, role, input, {
    execution: profile.execution, accountRef: profile.accountRef, accountConfigVersion: profile.accountConfigVersion,
    driverVersion: link.driverVersion ?? profile.driverVersion, model: seat.model, accountWindowIds: profile.accountWindowIds,
    grantVersion: 0, ruleVersion: 0 }, { hotReload: false, selectedModel: seat.model });
  const bound = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
  if (!holder || holder.occupancyGeneration !== seat.occupancyGeneration ||
      bound?.accountConfigVersion !== (unsent ? seat.accountConfigVersion : profile.accountConfigVersion)) return;
  const round = unsent?.round ?? { role, sessionId: holder.sessionId, occupancyGeneration: holder.occupancyGeneration,
    roundId: randomUUID(), attemptId: randomUUID() };
  const tree = unsent?.tree ?? { launchId: randomUUID(), treeId: randomUUID(), treeGeneration: 1 };
  const { currency } = moneyLedgers(tx, selected.scope.businessId, seat.accountRef, account.account.registration.authMode === 'apiKey');
  const business = selected.scope.businessId;
  const requested = (business ? link.credentialRefs?.[business] ?? [] : []).map(item =>
    typeof item === 'string' ? { credentialRef: item, resourceKind: 'credential' as const } : item);
  const intent = deps.prepareWake(db, tx, budgetFor(undefined, db), { round, tree, workspace: profile.workspace,
    credentialRefs: requested.filter(item => item.resourceKind !== 'browserIdentity').map(item => item.credentialRef), roleInput: input, ...(trigger && { occurrence: trigger }), estimate: {
      intentId: unsent?.intentId ?? randomUUID(), estimatedMicros: estimate.estimatedMicros, currency,
      ...(estimate.tokens && { tokens: estimate.tokens }), ...(estimate.estimatedCredits && { estimatedCredits: estimate.estimatedCredits }), windows: windows.map(w => w!),
      basis: { kind: 'estimated', observedAtMs: Date.now(), confidence: 'low',
        sourceRef: profile.accountRef, reason: '执行机轮前用量预估' } } });
  if (!intent) return;
  freezePeerGrants(tx, round, requested);
  const local = { deviceId: tx.company.deviceId, instanceId: tx.company.instanceId };
  const header = { sender: local, receiver: link.execution, protocolMajor: 1, requestId: intent.intentId,
    connectionGeneration: link.connectionGeneration, engineLaunchId: link.engineLaunchId };
  const open = takeOpen(tx, round.attemptId, { local, peer: link.execution, ...header },
    { kind: 'tree.challenge', challenge: randomUUID(), tree, header }, deps.options.buildId, link.commandVersions!);
  if (!open) return;
  const { permit, workspace, inputs } = open;
  const launch = { header: open.header, tree, permit, workspace, parameterDigest: openRoundDigest(open) };
  const frame: RemoteOpenRound = { kind: 'execution.openRound', launch, inputs };
  const error = checkRemoteOpenRound(link, undefined, frame);
  if (error) throw Error('Invalid remote launch: ' + error);
  const first = claimHandoffInput(tx, round)?.input;
  const challenge = tx.readRow({ domain: 'execution.send', id: round.attemptId })!.value.challenge;
  put(tx, { domain: 'execution.peerOpenContext', id: round.attemptId }, { account: account.account, challenge,
    systemPrompt: first ? handoffPrompt(first) : input.prompt, settingsVersion: input.settingsVersion,
    credentialNames: business ? link.credentialNames?.[business] ?? {} : {}, open });
  put(tx, launchRef(round.attemptId), launch);
  return frame;
}

async function remoteReceipt(deps: PeerWake, link: PeerRoute | PeerLink, original: Launch, frame?: RemoteOpenRound) {
  const { peer } = deps;
  const id = original.permit.binding.round.attemptId;
  let outcome: Awaited<ReturnType<PeerExecutionPort['lookup']>> | undefined;
  try {
    const stored = frame && deps.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.peerOpenContext' AND id=?").get(id);
    const saved = stored && JSON.parse(String(stored.value_json)) as PeerOpenContext | undefined;
    const context = saved && { account: saved.account, challenge: saved.challenge, credentialNames: saved.credentialNames,
      systemPrompt: saved.systemPrompt, settingsVersion: saved.settingsVersion };
    if (frame && 'estimate' in link) outcome = await peer!.open(link, frame, context);
    else if (!frame) outcome = await peer!.lookup(link, original);
  }
  catch { /* A disconnected channel cannot prove non-receipt. */ }
  if (!activeWriter(deps)) return;
  const result = publish(deps, 'execution.remoteReceipt', tx => {
    if (!isDeepStrictEqual(tx.readRow(launchRef(id))?.value, original) || tx.readRow(receiptRef(id))) return;
    const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt<'wire'> | undefined;
    const reservation = tx.readRow({ domain: 'budget.reservation', id: original.permit.intentId })?.value;
    if (!attempt || attempt.terminalSourceId || attempt.state === 'released' || attempt.state === 'terminated' ||
        !reservation || reservation.state === 'released') return;
    const admission = { domain: 'execution.peerAdmission', id };
    if (!outcome && tx.readRow(admission)?.value.link) put(tx, admission, { requestId: original.header.requestId });
    if (!authenticated(tx, original.permit.binding.execution, link) || !outcome || !isDeepStrictEqual(outcome.launch, original) ||
        (outcome.state !== 'accepted' && outcome.state !== 'rejected')) {
      if (attempt.state !== 'needsReconciliation') markUnconfirmed(tx, { attemptId: id, reason: '等待执行机核对原启动号' });
      return 'retry' as const;
    }
    if (outcome.state === 'rejected') {
      const report = outcome.rejection;
      if (reservation.state !== 'reserved' || !validRejection(report) || report.attemptId !== id || report.permitId !== original.permit.permitId ||
          report.header.requestId !== original.header.requestId ||
          checkInboundHeader({ local: deps.company, peer: link.execution, engineLaunchId: link.engineLaunchId,
            connectionGeneration: link.connectionGeneration }, report.header) ||
          attempt.inputState === 'vendorAccepted' || attempt.inputState === 'consumed' ||
          tx.readRow({ domain: 'budget.permitUse', id: original.permit.permitId })) {
        if (attempt.state !== 'needsReconciliation') markUnconfirmed(tx, { attemptId: id, reason: '执行机回执与原启动或已用凭证不符' });
        return 'retry' as const;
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
    resolveInvalidReport(tx, id, outcome.state === 'accepted' ? '执行机已确认收到原启动号。' : '执行机已确认拒绝原启动，预留已释放。');
    if (outcome.state === 'accepted' && !tx.readRow({ domain: 'budget.permitUse', id: original.permit.permitId })) {
      const { company, execution, engineLaunchId, connectionGeneration, subject, trustVersion, accountRef } = link;
      const bound = { company, execution, engineLaunchId, connectionGeneration, subject, trustVersion, accountRef };
      if (!isDeepStrictEqual(tx.readRow(admission)?.value.link, bound))
        put(tx, admission, { requestId: original.header.requestId, link: bound });
      return 'retry' as const;
    }
    put(tx, receiptRef(id), { state: outcome.state, requestId: original.header.requestId });
    return outcome.state;
  });
  if (result === 'rejected' && deps.schedule) setImmediate(deps.schedule);
  if (result === 'retry') return 'retry' as const;
}

// An asynchronous connect or lookup may overlap a replacement. Re-read the seat
// and grant in the writer before admission. Only a freshly committed frame may be sent.
export async function drivePeerRound(deps: PeerWake, role: RoleAddress, unsent?: MailIntent, occurrence?: OccurrenceRequest) {
  const row = deps.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(role.roleId);
  const seat = row && JSON.parse(String(row.value_json)) as Occupant;
  if (!seat?.execution || sameInstance(seat.execution, deps.company))
    return unsent && !sameInstance(unsent.execution, deps.company) ? 'handled' : 'local';
  if (!seat.sessionId || !activeWriter(deps) || !deps.peer) return 'handled';

  // Inspect durable work without generating a writer commit on each scheduler sweep.
  const query = deps.db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const tx: TransactionReader = { company: deps.company, commitSequence: watermark(deps.db), findReceipt: () => undefined,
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
          ...(occurrence && { occurrence: { ...occurrence, boundary: round => safeWakeBoundary(deps.db, tx, round) } }) }, budgetFor(undefined, deps.db));
        if (!activeWriter(deps)) return 'handled';
      }
    }
    if (!unsent && knownPeerBrake(tx, seat, selected.scope.businessId)) return 'handled';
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
  const link = await deps.peer.connect(deps.company, seat.execution, seat.accountRef, seat.model,
      original ? undefined : readRegisteredAccount(tx, seat.accountRef)?.account).catch(() => undefined);
  if (!activeWriter(deps)) return 'handled';
  if (!link && !original) return 'retry';
  const frame = publish(deps, 'execution.prepareRemote', tx => {
    const current = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value as Occupant | undefined;
    if (!current || !isDeepStrictEqual(current, seat)) return;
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
  const link = await deps.peer?.connect(deps.company, execution, accountRef, model).catch(() => undefined);
  if (!activeWriter(deps)) return;
  if (!link) return 'retry' as const;
  if (link.accountRef !== accountRef) return;
  if (deps.commit('execution.checkOriginalPeer', tx => authenticated(tx, execution, link)))
    return remoteReceipt(deps, link, launch);
}
