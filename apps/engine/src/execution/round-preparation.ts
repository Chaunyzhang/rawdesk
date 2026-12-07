import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { OpenRound } from '@rawdesk/contracts/driver';
import { readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import { handoffInputRef, type Occupant } from '@rawdesk/occupancy/attempt';
import { claimHandoffInput } from '@rawdesk/occupancy/handoff';
import { clearAgentMissing } from '@rawdesk/owner-inbox/system-messages';
import { grantRef } from '@rawdesk/privacy/grant';
import { explicitProfile, missingAccountNotice, type LaunchProfile, type LegacyExecutionConfig } from './account-config.js';
import { accountProfileSnapshotRef, observeDiscoveredLogin, readOriginalAccountSnapshot } from './account-recovery.js';
import { currentBoundaryCredentials } from './boundary-credentials.js';
import { handoffPrompt } from './handoff-material.js';
import { remoteProfile, type PeerLink } from './peer-placement.js';
import { appointedInput, roleAgent } from './role-agent.js';
import { prepareRoleSession, settingsFor, type RoleSelection } from './role-input.js';
import type { LocalMail, LocalRoundDeps } from './round-admission.js';
import { boundaryServed } from './round-boundary.js';
import { budgetFor } from './round-config.js';
import { restoredRound } from './version-schedule.js';
import { attemptRef, type MailIntent, type WakeRequest } from './wake.js';

export interface IdleRound {
  tree: OpenRound['tree']; generation: number; proxyHeader: OpenRound['header'];
  configuration: string; systemPrompt?: string; through: number; cliSecret: string; occupancyGeneration: number;
}

// Both phases run in the caller's writer transaction. Only an admitted intent freezes the profile and claims a handoff input.
export function prepareLocalInput({ options, db, idle }: Pick<LocalRoundDeps, 'options' | 'db' | 'idle'>,
  tx: WriteTransaction, role: RoleAddress, { selected, prior, currentId, wait, trigger }: LocalMail,
  local: LegacyExecutionConfig | undefined, unsent?: MailIntent) {
  const { scope, workspace } = selected;
  const original = unsent && readOriginalAccountSnapshot(tx, unsent.round);
  if (unsent && (!original || original.intent.intentId !== unsent.intentId || !isDeepStrictEqual(unsent.tree, original.intent.tree) ||
      !isDeepStrictEqual(selected.scope, original.scope) || !isDeepStrictEqual(selected.workspace, original.intent.workspace))) return;
  if (original) unsent = original.intent;
  // Early Stage-1 writers only recorded the local profile ID and version.
  const frozen = original?.profile ?? (original && local?.accountRef === original.binding.accountRef &&
    local.accountConfigVersion === original.binding.accountConfigVersion ? local : undefined);
  const account = !unsent ? roleAgent(tx, role, scope, local, true) : undefined;
  const localBinding = account?.source === 'explicit' && isDeepStrictEqual(account.execution, options.instance);
  const configured = account?.source === 'legacy' ? account.config : localBinding
    ? explicitProfile(options.endpoint.instanceRoot, account.account, account.binding.selection, local) : undefined;
  const profile: LaunchProfile | undefined = unsent ? frozen : configured;
  if (!profile) {
    if (account?.source === 'missing' || account?.source === 'unavailable' || localBinding) {
      const notice = missingAccountNotice(tx, role, scope, !!localBinding || account?.source === 'unavailable');
      if (notice.rows.length) tx.apply(notice);
    }
    return;
  }
  if (configured) {
    const id = JSON.stringify(['execution.accountMissing', scope.businessId ?? null, role.roleId]);
    const version = tx.readRow({ domain: 'owner-inbox.item', id })?.version;
    const rows = clearAgentMissing(tx, role, scope, version);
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
  const config = !unsent && restored && restored.runtime.accountRef === profile.accountRef && restored.runtime.accountConfigVersion === profile.accountConfigVersion
    ? { ...profile, driverVersion: restored.version.driverVersion } : profile;
  const model = account?.source === 'explicit' ? account.binding.selection.model ?? config.model : config.model;
  const appointed = config.account || account?.provenance === 'inherited' || unsent?.launchProfile;
  const input = unsent?.roleInput ?? appointedInput(settingsFor(tx, role, selected), account);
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
  const boundModel = bound.model;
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
  const finish = (intent: MailIntent) => {
    const ref = accountProfileSnapshotRef(config);
    if (!tx.readRow(ref)) tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1,
      value: { contents: canonicalOwnerJSON(config) } } }] });
    const first = claimHandoffInput(tx, round)?.input;
    const systemPrompt = reuse?.systemPrompt ?? (first ? handoffPrompt(first) : input.prompt);
    const recoveryTree = unsent?.resume && tx.readRow({ domain: 'execution.accountRecovery', id: round.attemptId })?.value.tree as OpenRound['tree'] | undefined;
    const retiringTree = pendingTree && !isDeepStrictEqual(pendingTree, intent.tree)
      ? { tree: pendingTree, occupancyGeneration: round.occupancyGeneration } : previous ?? (recoveryTree && !isDeepStrictEqual(recoveryTree, intent.tree)
      ? { tree: recoveryTree, occupancyGeneration: round.occupancyGeneration } : undefined);
    return { intent, scope, request, credentials, configuration, reuse, boundaryTree: selectedTree, previous: retiringTree, systemPrompt,
      config: { ...config, model: boundModel }, budget };
  };
  return { request, budget, accountRef: config.accountRef, finish };
}

export function preparePeerInput(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress, link: PeerLink, seat: Occupant,
  selected: RoleSelection & { workspace: WorkspaceRef }, unsent?: MailIntent) {
  const original = unsent && readOriginalAccountSnapshot(tx, unsent.round);
  if (unsent && (!original?.account || original.intent.intentId !== unsent.intentId || !isDeepStrictEqual(unsent.tree, original.intent.tree) ||
      !isDeepStrictEqual(selected.scope, original.scope) || !isDeepStrictEqual(selected.workspace, original.intent.workspace))) return;
  if (original) unsent = original.intent;
  const appointed = !unsent ? roleAgent(tx, role, selected.scope, undefined, true) : undefined;
  if (appointed && appointed.source !== 'missing' && appointed.source !== 'explicit') return;
  const account = original?.account ?? readRegisteredAccount(tx, seat.accountRef)?.account;
  const selection = appointed?.selection ?? { accountRef: seat.accountRef, model: seat.model };
  const registered = account && readRegisteredAccount(tx, account.accountRef);
  if (!account || !registered || registered.suspectedIdentitySourceRef || !isDeepStrictEqual(registered.account, account) ||
      selection.accountRef !== seat.accountRef || account.accountRef !== seat.accountRef) return;
  const profile = remoteProfile(db, tx, role, 'execution.prepare', seat.execution, selection, account, selected.workspace);
  if ('error' in profile) return;
  const estimate = link.estimate;
  if (!estimate || !Number.isSafeInteger(estimate.estimatedMicros) || estimate.estimatedMicros < 0) return;
  const windows = profile.accountWindowIds.map(id => estimate.windows?.find(w => w.windowId === id));
  if (windows.some(w => !w || !Number.isSafeInteger(w.reservedBps) || w.reservedBps < 0)) return;
  const input = unsent?.roleInput ?? appointedInput(settingsFor(tx, role, selected), appointed);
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
  return { account, profile, estimate, windows, input, round, tree };
}
