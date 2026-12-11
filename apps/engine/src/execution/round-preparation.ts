import { orderedUuid } from '@rawdesk/command-runtime/round-ports';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { OpenRoundV2 } from '@rawdesk/contracts/driver';
import { readRegisteredAccount, seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { currentRef, type Occupant } from '@rawdesk/occupancy/attempt';
import { dispatchStatus } from '@rawdesk/occupancy/close-worker';
import { claimHandoffInput, type SummaryHandoff } from '@rawdesk/occupancy/handoff';
import { scopeCarriesCredentials } from '@rawdesk/organization/world';
import { clearAgentMissing } from '@rawdesk/owner-inbox/system-messages';
import { grantRef } from '@rawdesk/privacy/grant';
import { explicitProfile, missingAccountNotice, windowsForAccount, windowsForIds, type LaunchProfile } from './account-config.js';
import { accountProfileSnapshotRef, latestVendorRound, observeDiscoveredLogin, readOriginalAccountSnapshot } from './account-recovery.js';
import { resumeRefusedRef } from './dispatch.js';
import { handoffPrompt } from './handoff-material.js';
import { remoteProfile, type PeerLink } from './peer-placement.js';
import { appointedInput, roleAgent } from './role-agent.js';
import { checkRoleReadiness } from './role-readiness.js';
import { launchToolServers, recordLaunchedToolServers } from './mcp-launch.js';
import { prepareRoleSession, settingsFor, type RoleSelection } from './role-input.js';
import type { LocalMail, LocalRoundDeps } from './round-admission.js';
import { budgetFor } from './round-config.js';
import { attemptRef, intentRef, put, settleSummary, type MailIntent, type WakeRequest } from './wake.js';

export interface RoleSkillEntry {
  name: string;
  packageId: string;
  installedPath: string;
}

export interface IdleRound {
  tree: OpenRoundV2['tree']; generation: number; proxyHeader: OpenRoundV2['header'];
  configuration: string; systemPrompt?: string; skills?: readonly RoleSkillEntry[]; through: number; cliSecret: string; occupancyGeneration: number;
}

// An open applies the occupant's model, effort and permission mode. The profile can already carry a newer selection.
function seated<T extends { reasoningEffort?: string; permissionMode?: string }>(config: T, model: string,
  seat: { reasoningEffort?: unknown; permissionMode?: unknown }) {
  const { reasoningEffort: _selected, permissionMode: _mode, ...rest } = config;
  const { reasoningEffort: effort, permissionMode: mode } = seat;
  return { ...rest, model, ...(typeof effort === 'string' && { reasoningEffort: effort }),
    ...(typeof mode === 'string' && { permissionMode: mode }) };
}

// The summary round continues the original session: on its live idle tree when that tree still matches,
// otherwise on a new tree that resumes the last verified vendor session. It never starts a blank session.
function prepareSummaryInput({ options, db, idle, now = Date.now }: Pick<LocalRoundDeps, 'options' | 'db' | 'idle' | 'now'>,
  tx: WriteTransaction, role: RoleAddress, { selected, summary }: LocalMail & { summary: SummaryHandoff }) {
  const { scope: _scope, workspace } = selected;
  const seatScope = seatExecutionScope(tx, role);
  const seat = tx.readRow(currentRef(role))?.value as Occupant | undefined;
  if (!seat || seat.sessionId !== summary.session.sessionId || seat.occupancyGeneration !== summary.record.generation) return;
  const account = roleAgent(tx, role, seatScope, true);
  const config = account.source === 'explicit' && isDeepStrictEqual(account.execution, options.instance)
    ? explicitProfile(options.endpoint.instanceRoot, account.account, account.binding.selection) : undefined;
  if (tx.readRow({ domain: 'occupancy.accountStatus', id: seat.accountRef })?.value.state === 'loginRequired') {
    settleSummary(tx, summary, { reason: 'accountOffline' });
    return;
  }
  if (!config || config.accountRef !== seat.accountRef || config.driverVersion !== seat.driverVersion) {
    settleSummary(tx, summary, { reason: 'sessionUnavailable' });
    return;
  }
  const round = { role, attemptId: orderedUuid(), roundId: orderedUuid(), sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration };
  const input = appointedInput(settingsFor(tx, role, selected), account);
  const canCarryCredentials = scopeCarriesCredentials(tx, seatScope);
  const tools = launchToolServers(tx, input.mcpServers ?? [], seatScope, options.instance, canCarryCredentials,
    canCarryCredentials ? config.credentials?.[seatScope.scope === 'world' ? 'world' : seatScope.scopeId] ?? {} : {});
  const { credentials, servers: toolServers } = tools;
  const grants = canCarryCredentials ? Object.keys(credentials).map(credentialRef =>
    tx.readRow(grantRef({ ...seatScope, execution: options.instance, credentialRef }))?.version ?? 0) : [];
  const configuration = JSON.stringify([round.sessionId, round.occupancyGeneration, seatScope, seat.settingsVersion,
    workspace, seat.model, seat.reasoningEffort, seat.permissionMode, config.executable, config.configDir, config.accountConfigVersion,
    config.accountRef, config.driverVersion, config.sharedRoot, config.officialDefaultModel, config.authMode, credentials, grants, toolServers]);
  const previous = idle.get(role.roleId);
  const reuse = previous?.configuration === configuration && previous.occupancyGeneration === seat.occupancyGeneration ? previous : undefined;
  const last = reuse ? undefined : latestVendorRound(db, role, seat.sessionId, seat.occupancyGeneration);
  if (!reuse && !last) {
    settleSummary(tx, summary, { reason: 'sessionNotEstablished' });
    return;
  }
  const lastSource = last && (tx.readRow(intentRef(last.round.attemptId))?.value as MailIntent | undefined);
  const resume = last && { vendorSessionId: last.vendorSessionId, generation: last.vendorConnectionGeneration + 1,
    ...(lastSource && { sourceTree: lastSource.tree }) };
  const refused = resume ? tx.readRow(resumeRefusedRef(round, resume.vendorSessionId)) : undefined;
  const refusedRecord = refused?.value as { generation: number; dispatchVersion: number } | undefined;
  if (last && refusedRecord && last.vendorConnectionGeneration < refusedRecord.generation) {
    settleSummary(tx, summary, { reason: 'sessionUnavailable' });
    return;
  }
  const summaryAuthMode = config.account?.registration.authMode ?? readRegisteredAccount(tx, seat.accountRef)?.account.registration.authMode;
  const summaryWindows = windowsForAccount(tx, db, seat.accountRef, windowsForIds(seat.accountWindowIds, config.windows), summaryAuthMode);
  const request: WakeRequest = {
    round, ...(resume && { resume }), summary: { handoffId: summary.handoffId, nowMs: now() },
    tree: reuse?.tree ?? { treeId: orderedUuid(), launchId: orderedUuid(), treeGeneration: 1 },
    workspace, ...(config.account && { launchProfile: config }), credentialRefs: Object.keys(credentials), credentialScope: seatScope, estimate: {
      intentId: orderedUuid(), currency: config.currency,
      estimatedMicros: config.estimatedMicros, ...(config.estimatedCredits && { estimatedCredits: config.estimatedCredits }),
      windows: summaryWindows, basis: {
        kind: 'estimated', observedAtMs: Date.now(), confidence: 'low',
        reason: '本机 Agent 的轮前用量预估', sourceRef: config.estimateSource,
      },
    },
  };
  const budget = budgetFor();
  const finish = (intent: MailIntent) => {
    const ref = accountProfileSnapshotRef(config);
    if (!tx.readRow(ref)) tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1,
      value: { contents: canonicalOwnerJSON(config) } } }] });
    tx.apply({ rows: recordLaunchedToolServers(tx, role, toolServers, tools.skipped) });
    // A different idle or cold-resumed tree of this session must exit before a new tree resumes the vendor session.
    const retiringTree = previous ?? (resume?.sourceTree && !isDeepStrictEqual(resume.sourceTree, intent.tree)
      ? { tree: resume.sourceTree, occupancyGeneration: round.occupancyGeneration } : undefined);
    const skills = input.skills.map(({ name, packageId, installedPath }) => ({ name, packageId, installedPath }));
    return { intent, scope: seatScope, request, credentials, toolServers, configuration, reuse, previous: retiringTree, systemPrompt: reuse?.systemPrompt ?? input.prompt,
      ...(skills.length && { skills }), config: seated(config, seat.model, seat), budget };
  };
  return { request, budget, accountRef: config.accountRef, finish };
}

// Both phases run in the caller's writer transaction. Only an admitted intent freezes the profile and claims a handoff input.
export function prepareLocalInput({ options, db, idle, now }: Pick<LocalRoundDeps, 'options' | 'db' | 'idle' | 'now'>,
  tx: WriteTransaction, role: RoleAddress, source: LocalMail, unsent?: MailIntent) {
  if (source.summary) return prepareSummaryInput({ options, db, idle, ...(now && { now }) }, tx, role, { ...source, summary: source.summary });
  const { selected, mailWake, prior, currentId, wait, trigger } = source;
  const { scope: _scope, workspace } = selected;
  const seatScope = seatExecutionScope(tx, role);
  const original = unsent && readOriginalAccountSnapshot(tx, unsent.round);
  if (unsent && (!original || original.intent.intentId !== unsent.intentId || !isDeepStrictEqual(unsent.tree, original.intent.tree) ||
      !isDeepStrictEqual(selected.scope, original.scope) || !isDeepStrictEqual(selected.workspace, original.intent.workspace))) return;
  if (original) unsent = original.intent;
  const frozen = original?.profile;
  const readiness = !unsent ? checkRoleReadiness(tx, role, seatScope, {
    instance: options.instance,
    instanceRoot: options.endpoint.instanceRoot,
  }) : undefined;
  const account = readiness?.account;
  const localBinding = account?.source === 'explicit' && isDeepStrictEqual(account.execution, options.instance);
  const configured = localBinding ? readiness?.profile : undefined;
  const profile: LaunchProfile | undefined = unsent ? frozen : configured;
  if (!profile) {
    if (account?.source === 'missing' || account?.source === 'unavailable' || localBinding) {
      const notice = missingAccountNotice(tx, role, seatScope, !!localBinding || account?.source === 'unavailable');
      if (notice.rows.length) tx.apply(notice);
    }
    return;
  }
  if (configured) {
    const scopeId = seatScope.scope === 'node' ? seatScope.scopeId : null;
    const id = JSON.stringify(['execution.accountMissing', scopeId, role.roleId]);
    const version = tx.readRow({ domain: 'owner-inbox.item', id })?.version;
    const rows = clearAgentMissing(tx, role, seatScope, version);
    if (rows.length) tx.apply({ rows });
  }
  if (!unsent && profile.account) {
    const state = observeDiscoveredLogin(tx, options.endpoint.instanceRoot, profile.account, role, seatScope);
    if (state === 'identityChanged') return;
    const currentReadiness = checkRoleReadiness(tx, role, seatScope, {
      instance: options.instance,
      instanceRoot: options.endpoint.instanceRoot,
    });
    // A stopped vendor session reaches the original-session probe below. Before
    // the first round, discovery is the only source that can clear this stop.
    if (!tx.readRow({ domain: 'execution.accountStop', id: profile.account.accountRef }) &&
        !currentReadiness.ready && currentReadiness.hasDiscovery &&
        (currentReadiness.reasonCode === 'loginRequired' ||
          (currentReadiness.reasonCode === 'quotaExhausted' && currentReadiness.ordinaryUsageAllowed !== false))) return;
  }
  const currentSession = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.sessionId;
  const config = profile;
  const model = account?.source === 'explicit' ? account.binding.selection.model ?? config.model : config.model;
  const appointed = config.account || account?.provenance === 'inherited' || unsent?.launchProfile;
  const input = unsent?.roleInput ?? appointedInput(settingsFor(tx, role, selected), account);
  const accountAuthMode = config.account?.registration.authMode ?? readRegisteredAccount(tx, config.accountRef)?.account.registration.authMode;
  const seat = unsent ? tx.readRow(currentRef(role))?.value as Occupant | undefined : undefined;
  const resolvedWindows = unsent
    ? windowsForIds(seat?.accountWindowIds ?? config.windows.map(window => window.windowId), config.windows)
    : windowsForAccount(tx, db, config.accountRef, config.windows, accountAuthMode);
  const holder = unsent ? unsent.round : prepareRoleSession(db, tx, role, input, {
    execution: options.instance, accountRef: config.accountRef, accountConfigVersion: config.accountConfigVersion,
    accountWindowIds: resolvedWindows.map(window => window.windowId), model,
    ...(config.reasoningEffort && { reasoningEffort: config.reasoningEffort }),
    ...(config.permissionMode && { permissionMode: config.permissionMode }),
    driverVersion: config.driverVersion, grantVersion: 0, ruleVersion: 0,
  }, { hotReload: true, explicitSelection: true, ...(appointed && !config.officialDefaultModel && { selectedModel: model }) });
  if (!holder) return;
  const round = unsent?.round ?? { role, attemptId: orderedUuid(), roundId: orderedUuid(),
    sessionId: holder.sessionId, occupancyGeneration: holder.occupancyGeneration };
  const bound = prior?.binding ?? tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
  if (!bound || typeof bound.model !== 'string' || bound.accountRef !== config.accountRef || bound.accountConfigVersion !== config.accountConfigVersion ||
    bound.driverVersion !== config.driverVersion) return;
  const boundModel = bound.model;
  const canCarryCredentials = scopeCarriesCredentials(tx, seatScope);
  const scopeKey = seatScope.scope === 'world' ? 'world' : seatScope.scopeId;
  const tools = launchToolServers(tx, input.mcpServers ?? [], seatScope, options.instance, canCarryCredentials,
    canCarryCredentials ? config.credentials?.[scopeKey] ?? {} : {});
  const { credentials, servers: toolServers } = tools;
  const grants = canCarryCredentials ? Object.keys(credentials).map(credentialRef =>
    tx.readRow(grantRef({ ...seatScope, execution: options.instance, credentialRef }))?.version ?? 0) : [];
  const configuration = JSON.stringify([round.sessionId, round.occupancyGeneration, seatScope, bound.settingsVersion,
    workspace, bound.model, bound.reasoningEffort, bound.permissionMode, config.executable, config.configDir, config.accountConfigVersion,
    config.accountRef, config.driverVersion, config.sharedRoot, config.officialDefaultModel, config.authMode, credentials, grants, toolServers]);
  const previous = idle.get(role.roleId);
  const priorIntent = typeof currentId === 'string' ? tx.readRow(intentRef(currentId))?.value as MailIntent | undefined : undefined;
  const sameSession = priorIntent?.round.sessionId === round.sessionId &&
    priorIntent?.round.occupancyGeneration === round.occupancyGeneration;
  const releasedResume = sameSession && wait?.disposition === 'released' ? wait.resume as MailIntent['resume'] :
    sameSession && typeof currentId === 'string' && tx.readRow(attemptRef(currentId))?.value.state === 'released' ? priorIntent?.resume : undefined;
  const waitRetained = sameSession && wait?.disposition === 'retained' && !previous;
  const reuse = !unsent?.resume && !releasedResume && previous?.configuration === configuration ? previous : undefined;
  const last = unsent?.resume || releasedResume || reuse || waitRetained ? undefined : latestVendorRound(db, role, round.sessionId, round.occupancyGeneration);
  const lastSource = last && (tx.readRow(intentRef(last.round.attemptId))?.value as MailIntent | undefined);
  const resume = unsent?.resume ?? releasedResume ?? (last && {
    vendorSessionId: last.vendorSessionId,
    generation: last.vendorConnectionGeneration + 1,
    ...(lastSource && { sourceTree: lastSource.tree }),
  });
  const refusedRef = !unsent && resume ? resumeRefusedRef(round, resume.vendorSessionId) : undefined;
  const refused = refusedRef ? tx.readRow(refusedRef) : undefined;
  let verifyResume: (() => void) | undefined;
  if (refused) {
    const record = refused.value as { generation: number; dispatchVersion: number };
    const verified = last ?? latestVendorRound(db, role, round.sessionId, round.occupancyGeneration);
    if (verified && verified.vendorConnectionGeneration >= record.generation) {
      verifyResume = () => tx.apply({ deletes: [{ ref: refusedRef!, expectedVersion: refused.version }] });
    } else {
      const dispatch = dispatchStatus(tx, role).version;
      if (dispatch <= record.dispatchVersion) return;
      verifyResume = () => put(tx, refusedRef!, { ...record, dispatchVersion: dispatch });
    }
  }
  if (trigger && reuse) {
    const peer = tx.readRow({ domain: 'execution.hostCommands', id: reuse.tree.launchId })?.value;
    if (!isDeepStrictEqual(peer?.tree, reuse.tree)) return;
  }
  const request: WakeRequest = {
    round, ...(resume && { resume }), ...(trigger && { occurrence: trigger }), ...(mailWake && { mailSelection: mailWake }),
    tree: unsent?.tree ?? reuse?.tree ?? { treeId: orderedUuid(), launchId: orderedUuid(), treeGeneration: 1 },
    workspace, roleInput: input, ...(appointed && { launchProfile: config }), credentialRefs: Object.keys(credentials), credentialScope: seatScope, estimate: {
      intentId: unsent?.intentId ?? orderedUuid(), currency: config.currency,
      estimatedMicros: config.estimatedMicros, ...(config.estimatedCredits && { estimatedCredits: config.estimatedCredits }),
      windows: resolvedWindows, basis: {
        kind: 'estimated', observedAtMs: Date.now(), confidence: 'low',
        reason: '本机 Agent 的轮前用量预估', sourceRef: config.estimateSource,
      },
    },
  };
  const budget = budgetFor();
  const finish = (intent: MailIntent) => {
    verifyResume?.();
    const ref = accountProfileSnapshotRef(config);
    if (!tx.readRow(ref)) tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1,
      value: { contents: canonicalOwnerJSON(config) } } }] });
    tx.apply({ rows: recordLaunchedToolServers(tx, role, toolServers, tools.skipped) });
    const first = claimHandoffInput(tx, round)?.input;
    const systemPrompt = reuse?.systemPrompt ?? (first ? handoffPrompt(first) : input.prompt);
    const recoveryTree = unsent?.resume && tx.readRow({ domain: 'execution.accountRecovery', id: round.attemptId })?.value.tree as OpenRoundV2['tree'] | undefined;
    const fallbackTree = recoveryTree ?? resume?.sourceTree;
    const retiringTree = previous ?? (fallbackTree && !isDeepStrictEqual(fallbackTree, intent.tree)
      ? { tree: fallbackTree, occupancyGeneration: round.occupancyGeneration } : undefined);
    const skills = input.skills.map(({ name, packageId, installedPath }) => ({ name, packageId, installedPath }));
    return { intent, scope: seatScope, request, credentials, toolServers, configuration, reuse, previous: retiringTree, systemPrompt,
      ...(skills.length && { skills }), config: seated(config, boundModel, bound), budget };
  };
  return { request, budget, accountRef: config.accountRef, finish };
}

export function preparePeerInput(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress, link: PeerLink, seat: Occupant,
  selected: RoleSelection & { workspace: WorkspaceRef }, unsent?: MailIntent, summary = false) {
  const original = unsent && readOriginalAccountSnapshot(tx, unsent.round);
  if (unsent && (!original?.account || original.intent.intentId !== unsent.intentId || !isDeepStrictEqual(unsent.tree, original.intent.tree) ||
      !isDeepStrictEqual(selected.scope, original.scope) || !isDeepStrictEqual(selected.workspace, original.intent.workspace))) return;
  if (original) unsent = original.intent;
  const seatScope = seatExecutionScope(tx, role);
  const appointed = !unsent ? roleAgent(tx, role, seatScope, true) : undefined;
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
  if (estimate.windows !== undefined && (!Array.isArray(estimate.windows) ||
      estimate.windows.some(w => !w || typeof w.windowId !== 'string' || !w.windowId || !Number.isSafeInteger(w.reservedBps) || w.reservedBps < 0))) return;
  const windows = windowsForIds(unsent ? seat.accountWindowIds : profile.accountWindowIds, estimate.windows ?? []);
  const input = unsent?.roleInput ?? appointedInput(settingsFor(tx, role, selected), appointed);
  const nextModel = typeof selection.model === 'string' ? selection.model : (selection.model === null ? 'official-default' : seat.model);
  const nextEffort = 'reasoningEffort' in selection ? (selection.reasoningEffort ?? undefined) : seat.reasoningEffort;
  const nextMode = 'permissionMode' in selection ? (selection.permissionMode ?? undefined) : seat.permissionMode;
  // A summary round writes in the original session as it stands. It applies no new settings.
  const holder = unsent?.round ?? (summary ? seat : prepareRoleSession(db, tx, role, input, {
    execution: profile.execution, accountRef: profile.accountRef, accountConfigVersion: profile.accountConfigVersion,
    driverVersion: link.driverVersion ?? profile.driverVersion, model: nextModel, accountWindowIds: profile.accountWindowIds,
    ...(nextEffort !== undefined && { reasoningEffort: nextEffort }),
    ...(nextMode !== undefined && { permissionMode: nextMode }),
    grantVersion: 0, ruleVersion: 0 }, { hotReload: true, explicitSelection: true, selectedModel: nextModel }));
  const bound = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
  if (!holder || holder.occupancyGeneration !== seat.occupancyGeneration ||
      bound?.accountConfigVersion !== (unsent ? seat.accountConfigVersion : profile.accountConfigVersion)) return;
  const round = unsent?.round ?? { role, sessionId: holder.sessionId, occupancyGeneration: holder.occupancyGeneration,
    roundId: orderedUuid(), attemptId: orderedUuid() };
  const tree = unsent?.tree ?? { launchId: orderedUuid(), treeId: orderedUuid(), treeGeneration: 1 };
  // MCP servers are not connected on another computer yet; mcp.roleStatus says so for each one the role chose.
  tx.apply({ rows: recordLaunchedToolServers(tx, role, [],
    (input.mcpServers ?? []).map(name => ({ name, reason: 'executor' as const }))) });
  return { account, profile, estimate, windows, input, round, tree };
}
