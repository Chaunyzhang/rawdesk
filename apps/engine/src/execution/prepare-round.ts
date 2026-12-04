import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { CompanyAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { OpenRound } from '@rawdesk/contracts/driver';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { assignOccupant, type OccupantSettings } from '@rawdesk/occupancy/attempt';
import { dispatchStatus } from '@rawdesk/occupancy/close-worker';
import type { PresetRole } from '@rawdesk/organization/preset';
import { record } from '@rawdesk/owner-inbox/item';
import { grantRef } from '@rawdesk/privacy/grant';
import { workPrompt } from '@rawdesk/privacy/injection';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { executionConfig, settingsFor, budgetFor } from './round-config.js';
import {
  attemptRef, lostRoundHost, type prepareMailWake, roleWorkspace, type MailIntent, type WakeRequest,
} from './wake.js';

export interface IdleRound {
  tree: OpenRound['tree']; generation: number; proxyHeader: OpenRound['header'];
  configuration: string; through: number; cliSecret: string; occupancyGeneration: number;
}

export function prepareRound(deps: {
  options: Start; company: CompanyAddress; db: DatabaseSync; commit: Commit;
  idle: Map<string, IdleRound>; prepareWake: typeof prepareMailWake;
}, role: RoleAddress, unsent?: MailIntent) {
  const { options, company, db, commit, idle, prepareWake } = deps;
  const config = executionConfig(options.endpoint.instanceRoot);
  if (!config) {
    commit('execution.accountMissing', tx => {
      const roleRow = tx.readRow({ domain: 'organization.role', id: role.roleId });
      const org = tx.readRow({ domain: 'organization.company', id: company.companyId });
      const businessId = String(roleRow?.value.businessId ?? org?.value.businessId);
      const itemId = JSON.stringify(['execution.accountMissing', businessId, role.roleId]);
      const item = record(tx, { itemId, sourceId: itemId, kind: 'execution.accountMissing',
        body: '未配置执行账号', businessId, sourceRole: role, conversationId: 'owner/' + role.roleId,
        status: 'open', visibility: 'business' });
      if (item.rows.length) tx.apply(item);
    });
    return;
  }
  const budget = budgetFor(config);
  const prepared = commit('execution.prepare', tx => {
    if (dispatchStatus(tx, role).paused || tx.readRow({ domain: 'organization.worker', id: role.roleId })?.value.archived) return;
    const definition = tx.readRow({ domain: 'organization.role', id: role.roleId })!;
    const org = tx.readRow({ domain: 'organization.company', id: company.companyId })!;
    const businessId = String(definition.value.businessId ?? org.value.businessId);
    const current = tx.readRow({ domain: 'occupancy.current', id: role.roleId });
    const settings: OccupantSettings = {
      ...settingsFor(options.instance, config, org.version, definition.version), businessId,
      sessionId: current ? String(current.value.sessionId) : randomUUID()
    };
    let generation = Number(current?.value.occupancyGeneration ?? 0);
    const { grantVersion, ruleVersion, ...desired } = settings;
    if (!current || Object.entries(desired).some(([name, value]) => !isDeepStrictEqual(current.value[name], value))) {
      const priorId = current?.value.attemptId;
      const prior = typeof priorId === 'string' ? tx.readRow(attemptRef(priorId))?.value as RoundAttempt : undefined;
      if (prior && !prior.terminalSourceId && prior.state !== 'released' && !lostRoundHost(tx, prior)) return;
      settings.sessionId = randomUUID();
      tx.apply(assignOccupant(tx, role, settings, generation));
      generation++;
    }
    const round = unsent?.round ?? {
      role, attemptId: randomUUID(), roundId: randomUUID(), sessionId: settings.sessionId,
      occupancyGeneration: generation
    };
    const credentials = config.credentials?.[businessId] ?? {};
    const grants = Object.keys(credentials).map(credentialRef => tx.readRow(grantRef({
      businessId, execution: options.instance, credentialRef
    }))?.version ?? 0);
    const workspace = unsent?.workspace ?? roleWorkspace(db, tx, role, businessId);
    const configuration = JSON.stringify([settings.sessionId, round.occupancyGeneration, businessId, settings.settingsVersion,
      workspace, config.model, config.executable, config.configDir, config.accountConfigVersion,
      config.accountRef, config.driverVersion, credentials, grants]);
    const previous = idle.get(role.roleId);
    const reuse = previous?.configuration === configuration ? previous : undefined;
    const request: WakeRequest = {
      round, tree: unsent?.tree ?? reuse?.tree ?? { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 },
      workspace, credentialRefs: Object.keys(credentials), estimate: {
        intentId: unsent?.intentId ?? randomUUID(), currency: config.currency,
        estimatedMicros: config.estimatedMicros, windows: config.windows, basis: {
          kind: 'estimated', observedAtMs: Date.now(),
          confidence: 'low', reason: '本机账号配置的轮前预估', sourceRef: config.estimateSource
        }
      }
    };
    const intent = prepareWake(db, tx, budget, request);
    if (intent) return { intent, businessId, request, credentials, configuration, reuse, previous, systemPrompt: workPrompt(definition.value as PresetRole) };
  });
  if (prepared) return { ...prepared, config, budget };
}
