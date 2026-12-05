import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { sameInstance } from '@rawdesk/contracts/devices';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { consumePermit } from '@rawdesk/budget/reserve';
import { ledgerId } from '@rawdesk/budget/limits';
import { rejectRound } from '@rawdesk/command-runtime/admit-round';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { readAccountBinding, readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import type { Occupant } from '@rawdesk/occupancy/attempt';
import { authenticated, currentPlacement, launchRef, placementTrustError, remoteProfile,
  type Launch, type PeerExecutionPort, type PeerLink } from './peer-placement.js';
import { invalidReportItemId } from './ingest.js';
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
import { explicitProfile, missingAccountNotice, resolveAccountConfig, type LaunchProfile } from './account-config.js';
import { accountRecheckRef, ownerRequestedRecheck } from './account-recovery.js';
import { restoredRound } from './version-schedule.js';
import { currentBoundaryCredentials } from './boundary-credentials.js';
import { safeWakeBoundary } from './wait-boundary.js';
import { prepareRoleSession, settingsFor } from './role-input.js';
import { executionConfig, budgetFor } from './round-config.js';
import { attemptRef, occurrenceSelection, nextMailSelection, put, type prepareMailWake, type MailIntent, type WakeRequest } from './wake.js';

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
    const account = resolveAccountConfig(tx, role, scope, local);
    if (!frozen && account.source === 'missing') {
      const notice = missingAccountNotice(tx, role, scope);
      if (notice.rows.length) tx.apply(notice);
      return;
    }
    // The Stage-1 profile describes exactly one local Claude installation. Never
    // use its executable, price, or credentials for a different registration.
    const profile = frozen ?? (account.source === 'legacy' ? account.config : account.source === 'explicit' &&
      isDeepStrictEqual(account.account.registration.execution, options.instance)
      ? explicitProfile(options.endpoint.instanceRoot, account.account, account.binding.selection, local) : undefined) as LaunchConfig | undefined;
    if (!profile) return;
    const currentSession = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.sessionId;
    const restored = typeof currentSession === 'string' ? restoredRound(tx, role.roleId, currentSession) : undefined;
    const config = restored && restored.runtime.accountRef === profile.accountRef && restored.runtime.accountConfigVersion === profile.accountConfigVersion
      ? { ...profile, driverVersion: restored.version.driverVersion } : profile;
    const model = !frozen && account.source === 'explicit' ? account.binding.selection.model ?? config.model : config.model;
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
    }, { hotReload: sameBoundary, ...(config.account && !config.officialDefaultModel && { selectedModel: model }) });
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
      workspace, roleInput: input, ...(config.account && { launchProfile: config }), credentialRefs: Object.keys(credentials), estimate: {
        intentId: unsent?.intentId ?? randomUUID(), currency: config.currency,
        estimatedMicros: config.estimatedMicros, ...(config.estimatedCredits && { estimatedCredits: config.estimatedCredits }), windows: config.windows, basis: {
          kind: 'estimated', observedAtMs: Date.now(), confidence: 'low',
          reason: '本机账号配置的轮前预估', sourceRef: config.estimateSource,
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
  state: { active: boolean; closing: boolean; relinquished: boolean }; prepareWake: typeof prepareMailWake;
};
type OccurrenceRequest = Omit<NonNullable<WakeRequest['occurrence']>, 'boundary'>;

const receiptRef = (id: string) => ({ domain: 'execution.peerReceipt', id });
const activeWriter = (deps: PeerWake) => deps.state.active && !deps.state.closing && !deps.state.relinquished;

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
  if ('error' in profile || profile.accountConfigVersion !== seat.accountConfigVersion) return;
  const estimate = link.estimate;
  if (!estimate || !Number.isSafeInteger(estimate.estimatedMicros) || estimate.estimatedMicros < 0) return;
  const windows = profile.accountWindowIds.map(id => estimate.windows?.find(w => w.windowId === id));
  if (windows.some(w => !w || !Number.isSafeInteger(w.reservedBps) || w.reservedBps < 0)) return;
  const input = unsent?.roleInput ?? settingsFor(tx, role, { ...selected, scope: selected.scope });
  const holder = unsent?.round ?? prepareRoleSession(db, tx, role, input, {
    execution: profile.execution, accountRef: profile.accountRef, accountConfigVersion: profile.accountConfigVersion,
    driverVersion: link.driverVersion ?? profile.driverVersion, model: seat.model, accountWindowIds: profile.accountWindowIds,
    grantVersion: 0, ruleVersion: 0 }, { hotReload: false, selectedModel: seat.model });
  if (!holder || holder.occupancyGeneration !== seat.occupancyGeneration) return;
  const round = unsent?.round ?? { role, sessionId: holder.sessionId, occupancyGeneration: holder.occupancyGeneration,
    roundId: randomUUID(), attemptId: randomUUID() };
  const tree = unsent?.tree ?? { launchId: randomUUID(), treeId: randomUUID(), treeGeneration: 1 };
  const id = ledgerId({ kind: 'company', scopeId: tx.company.companyId });
  const ledger = tx.readRow({ domain: 'budget.ledger', id }) ?? tx.readRow({ domain: 'budget.limit', id });
  const currency = (ledger?.value.scope as { currency?: string } | undefined)?.currency ?? 'USD';
  const intent = deps.prepareWake(db, tx, budgetFor(undefined, db), { round, tree, workspace: profile.workspace,
    credentialRefs: selected.scope.businessId ? link.credentialRefs?.[selected.scope.businessId] ?? [] : [], roleInput: input, ...(trigger && { occurrence: trigger }), estimate: {
      intentId: unsent?.intentId ?? randomUUID(), estimatedMicros: estimate.estimatedMicros, currency,
      ...(estimate.tokens && { tokens: estimate.tokens }), ...(estimate.estimatedCredits && { estimatedCredits: estimate.estimatedCredits }), windows: windows.map(w => w!),
      basis: { kind: 'estimated', observedAtMs: Date.now(), confidence: 'low',
        sourceRef: profile.accountRef, reason: '执行机轮前用量预估' } } });
  if (!intent) return;
  const local = { deviceId: tx.company.deviceId, instanceId: tx.company.instanceId };
  const header = { sender: local, receiver: link.execution, protocolMajor: 1, requestId: intent.intentId,
    connectionGeneration: link.connectionGeneration, engineLaunchId: link.engineLaunchId };
  const open = takeOpen(tx, round.attemptId, { local, peer: link.execution, ...header },
    { kind: 'tree.challenge', challenge: randomUUID(), tree, header }, link.engineLaunchId, link.commandVersions!);
  if (!open) return;
  const { permit, workspace, inputs } = open;
  const launch = { header: open.header, tree, permit, workspace, parameterDigest: openRoundDigest(open) };
  const frame: RemoteOpenRound = { kind: 'execution.openRound', launch, inputs };
  const error = checkRemoteOpenRound(link, undefined, frame);
  if (error) throw Error('Invalid remote launch: ' + error);
  put(tx, launchRef(round.attemptId), launch);
  return frame;
}

async function remoteReceipt(deps: PeerWake, link: PeerLink, original: Launch, frame?: RemoteOpenRound) {
  const { commit, peer } = deps;
  const id = original.permit.binding.round.attemptId;
  let outcome: Awaited<ReturnType<PeerExecutionPort['lookup']>> | undefined;
  try { outcome = frame ? await peer!.open(link, frame) : await peer!.lookup(link, original); }
  catch { /* A disconnected channel cannot prove non-receipt. */ }
  if (!activeWriter(deps)) return;
  commit('execution.remoteReceipt', tx => {
    if (!isDeepStrictEqual(tx.readRow(launchRef(id))?.value, original) || tx.readRow(receiptRef(id))) return;
    const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt<'wire'> | undefined;
    if (!attempt || attempt.terminalSourceId || attempt.state === 'released') return;
    if (!authenticated(tx, original.permit.binding.execution, link) || !outcome || !isDeepStrictEqual(outcome.launch, original) ||
        (outcome.state !== 'accepted' && outcome.state !== 'rejected')) {
      if (attempt.state !== 'needsReconciliation') markUnconfirmed(tx, { attemptId: id, reason: '等待执行机核对原启动号' });
      return;
    }
    if (outcome.state === 'rejected') {
      const report = outcome.rejection;
      if (!validRejection(report) || report.attemptId !== id || report.permitId !== original.permit.permitId ||
          !isDeepStrictEqual(report.header, { ...original.header,
          sender: original.header.receiver, receiver: original.header.sender })) {
        markUnconfirmed(tx, { attemptId: id, reason: '执行机回执与原启动不符' });
        return;
      }
      tx.apply(rejectRound(tx, original, report));
      requeueUnsentMail(tx, tx.readRow(intentRef(id))!.value as MailIntent);
    } else {
      // Record a verified earlier use against its original reservation, even after handoff.
      // This receipt cannot authorize another open or change the successor's settings.
      if (!tx.readRow({ domain: 'budget.permitUse', id: original.permit.permitId }))
        tx.apply(consumePermit(tx, original.permit));
      const current = tx.readRow({ domain: 'occupancy.current', id: original.permit.binding.round.role.roleId })?.value;
      if (current?.attemptId === id && attempt.state === 'needsReconciliation') put(tx, attemptRef(id), { ...attempt, state: 'starting' });
    }
    const noticeRef = { domain: 'owner-inbox.item', id: invalidReportItemId(id) };
    const notice = tx.readRow(noticeRef)?.value;
    if (notice?.status === 'open') put(tx, noticeRef, { ...notice, status: 'resolved',
      body: outcome.state === 'accepted' ? '执行机已确认收到原启动号。' : '执行机已确认拒绝原启动，预留已释放。' });
    put(tx, receiptRef(id), { state: outcome.state, requestId: original.header.requestId });
  });
}

// An asynchronous connect or lookup may overlap a replacement. Re-read the seat
// and grant in the writer before admission. Only a freshly committed frame may be sent.
export async function drivePeerRound(deps: PeerWake, role: RoleAddress, unsent?: MailIntent, occurrence?: OccurrenceRequest) {
  const row = deps.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(role.roleId);
  const seat = row && JSON.parse(String(row.value_json)) as Occupant;
  if (!seat?.execution || sameInstance(seat.execution, deps.company)) return !!unsent && !sameInstance(unsent.execution, deps.company);
  if (!seat.sessionId || !activeWriter(deps) || !deps.peer) return true;
  const attemptId = seat.attemptId;
  const original = attemptId && deps.commit('execution.originalRemoteLaunch', tx => {
    const attempt = tx.readRow(attemptRef(attemptId))?.value;
    if (attempt?.terminalSourceId || (attempt?.state !== 'starting' && attempt?.state !== 'needsReconciliation') ||
        tx.readRow(receiptRef(attemptId))) return;
    return tx.readRow(launchRef(attemptId))?.value as Launch | undefined;
  });
  const allowed = deps.commit('execution.checkPlacementTrust', tx => !placementTrustError(tx, seat.execution));
  const link = allowed ? await deps.peer.connect(deps.company, seat.execution, seat.accountRef, seat.model).catch(() => undefined) : undefined;
  if (!activeWriter(deps)) return true;
  const frame = deps.commit('execution.prepareRemote', tx => {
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
    if ('kind' in frame) await remoteReceipt(deps, link, frame.launch, frame);
    else await remoteReceipt(deps, link, frame);
  }
  return true;
}

// A replaced or closed seat still owes an outcome for its original consumption.
export async function reconcileRetiredLaunch(deps: PeerWake, launch: Launch) {
  const { execution, accountRef, model } = launch.permit.binding;
  if (!activeWriter(deps) || deps.commit('execution.originalTrust', tx => placementTrustError(tx, execution))) return;
  const link = await deps.peer?.connect(deps.company, execution, accountRef, model).catch(() => undefined);
  if (!link || link.accountRef !== accountRef || !activeWriter(deps)) return;
  if (deps.commit('execution.checkOriginalPeer', tx => authenticated(tx, execution, link)))
    await remoteReceipt(deps, link, launch);
}
