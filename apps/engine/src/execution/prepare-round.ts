import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type { CompanyAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { OpenRound } from '@rawdesk/contracts/driver';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { dispatchStatus } from '@rawdesk/occupancy/close-worker';
import { grantRef } from '@rawdesk/privacy/grant';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { missingAccountNotice, resolveAccountConfig, type LegacyExecutionConfig } from './account-config.js';
import { prepareRoleSession, settingsFor } from './role-input.js';
import { executionConfig, budgetFor } from './round-config.js';
import { attemptRef, nextMailSelection, type prepareMailWake, type MailIntent, type WakeRequest } from './wake.js';

export interface IdleRound {
  tree: OpenRound['tree']; generation: number; proxyHeader: OpenRound['header'];
  configuration: string; through: number; cliSecret: string; occupancyGeneration: number;
}

type LaunchConfig = LegacyExecutionConfig & { authMode?: 'subscription' };
const accountSnapshot = (binding: Pick<LaunchConfig, 'accountRef' | 'accountConfigVersion'>) =>
  ({ domain: 'backups.configuration', id: JSON.stringify(['account', binding.accountRef, binding.accountConfigVersion, null]) });

export function prepareRound(deps: {
  options: Start; company: CompanyAddress; db: DatabaseSync; commit: Commit;
  idle: Map<string, IdleRound>; prepareWake: typeof prepareMailWake;
}, role: RoleAddress, unsent?: MailIntent) {
  const { options, db, commit, idle, prepareWake } = deps;
  const local = executionConfig(options.endpoint.instanceRoot);
  return commit('execution.prepare', tx => {
    if (dispatchStatus(tx, role).paused) return;
    const prior = unsent && tx.readRow(attemptRef(unsent.round.attemptId))?.value as RoundAttempt<'wire'> | undefined;
    const selected = unsent ? { scope: unsent.scope ?? workScope(tx, prior?.binding ?? {}, role), workspace: unsent.workspace }
      : nextMailSelection(db, tx, role);
    if (!selected) return;
    const { scope, workspace } = selected;
    const snapshot = prior && tx.readRow(accountSnapshot(prior.binding))?.value.contents;
    const frozen: LaunchConfig | undefined = typeof snapshot === 'string' ? JSON.parse(snapshot) : undefined;
    const account = resolveAccountConfig(tx, role, scope, local);
    if (!frozen && account.source === 'missing') {
      const notice = missingAccountNotice(tx, role, scope);
      if (notice.rows.length) tx.apply(notice);
      return;
    }
    // The Stage-1 profile describes exactly one local Claude installation. Never
    // use its executable, price, or credentials for a different registration.
    const config: LaunchConfig | undefined = frozen ?? (account.source === 'legacy' ? account.config : account.source === 'explicit' && local &&
      account.account.registration.driverId === 'claude' && account.account.registration.authMode === 'subscription' &&
      isDeepStrictEqual(account.account.registration.execution, options.instance) &&
      account.account.registration.configRef === local.configDir && typeof account.binding.selection.model === 'string'
      ? { ...local, accountRef: account.account.accountRef, accountConfigVersion: String(account.account.version),
        authMode: 'subscription' } : undefined);
    if (!config) return;
    const model = !frozen && account.source === 'explicit' ? account.binding.selection.model ?? config.model : config.model;
    const input = unsent?.roleInput ?? settingsFor(tx, role, selected);
    const holder = unsent ? unsent.round : prepareRoleSession(db, tx, role, input, {
      execution: options.instance, accountRef: config.accountRef, accountConfigVersion: config.accountConfigVersion,
      accountWindowIds: config.windows.map(window => window.windowId), model,
      driverVersion: config.driverVersion, grantVersion: 0, ruleVersion: 0,
    }, { hotReload: false });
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
      config.accountRef, config.driverVersion, credentials, grants]);
    const previous = idle.get(role.roleId);
    const reuse = previous?.configuration === configuration ? previous : undefined;
    const request: WakeRequest = {
      round, tree: unsent?.tree ?? reuse?.tree ?? { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 },
      workspace, roleInput: input, credentialRefs: Object.keys(credentials), estimate: {
        intentId: unsent?.intentId ?? randomUUID(), currency: config.currency,
        estimatedMicros: config.estimatedMicros, windows: config.windows, basis: {
          kind: 'estimated', observedAtMs: Date.now(), confidence: 'low',
          reason: '本机账号配置的轮前预估', sourceRef: config.estimateSource,
        },
      },
    };
    const budget = budgetFor(config);
    const intent = prepareWake(db, tx, budget, request);
    if (!intent) return;
    const ref = accountSnapshot(config);
    if (!tx.readRow(ref)) tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1,
      value: { contents: canonicalOwnerJSON(config) } } }] });
    return { intent, scope, request, credentials, configuration, reuse, previous, systemPrompt: input.prompt,
      config: { ...config, model: bound.model }, budget };
  });
}
