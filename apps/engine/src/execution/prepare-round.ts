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
  const local = executionConfig(options.endpoint.instanceRoot);
  return commit('execution.prepare', tx => {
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
