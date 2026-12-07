import { AsyncLocalStorage } from 'node:async_hooks';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { sameCompany } from '@rawdesk/contracts/devices';
import { checkPlacementWrite, placementFailure } from '@rawdesk/command-runtime/occupancy-commands';
import { remoteProfile, placementTrustError, authenticated, type PeerExecutionPort, type PeerLink } from './peer-placement.js';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import { sameInstance } from '@rawdesk/command-runtime/session-caller';
import { canonicalJson } from '@rawdesk/contracts/base';
import { readRegisteredAccount, type AccountIdentityEvidence } from '@rawdesk/occupancy/accounts';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import type { LiveControl } from './round-control.js';
import type { IdleRound } from './prepare-round.js';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { explicitProfile, refreshExecutionConfig, readLegacyExecutionConfig, type LegacyExecutionConfig } from './account-config.js';
import { roleAgent } from './role-agent.js';
import { placementExecution, supervisorPlacementRelease } from './handoff-worker.js';

export function companyPlacement({ db, writer, commit, options, peer, closeWorker, committed, schedule, toolDescriptions, liveControls, idle, profilesChanged }: {
  profilesChanged(): void; db: DatabaseSync; writer: TransactionPort; commit: Commit; options: Start; peer?: PeerExecutionPort; closeWorker: CommandHandler;
  liveControls: Map<string, LiveControl>; idle: Map<string, IdleRound>;
  committed: Pick<BroadcastChannel, 'postMessage'>; schedule(): void; toolDescriptions(): string;
}) {
  const root = options.endpoint.instanceRoot;
  const observed = new AsyncLocalStorage<PeerLink>();
  function carrySettings(profile: { accountRef: string; accountConfigVersion: string; driverVersion: string; model: string },
    driverId: string, capacity: LegacyExecutionConfig['contextCapacity']) {
    if (!capacity || capacity.model !== profile.model || ![capacity.contextTokens, capacity.outputReserveTokens,
      capacity.estimateMarginTokens].every(n => Number.isSafeInteger(n) && n >= 0)) return {};
    const configurationDigest = createHash('sha256').update(canonicalJson([profile.accountRef, profile.accountConfigVersion,
      driverId, profile.driverVersion, profile.model, capacity])).digest('hex');
    return { carry: { ...capacity, configurationDigest, toolDescriptions: toolDescriptions() } };
  }
  const release = supervisorPlacementRelease(options, async seat => {
    const target = commit('occupancy.releaseAccount', tx => {
      if (placementTrustError(tx, seat.execution)) return;
      const account = db.prepare(`SELECT value_json->>'$.permit.binding.accountRef' AS accountRef FROM current_rows
        WHERE domain='execution.remoteLaunch' AND value_json->>'$.permit.binding.execution.deviceId'=?
          AND value_json->>'$.permit.binding.execution.instanceId'=? AND value_json->>'$.tree.launchId'=?`)
        .get(seat.execution.deviceId, seat.execution.instanceId, seat.trees[0]!.launchId);
      if (typeof account?.accountRef === 'string') return { company: tx.company, accountRef: account.accountRef };
    });
    const link = target && await peer?.connect(target.company, seat.execution, target.accountRef);
    const valid = () => link && commit('occupancy.checkRelease', tx => authenticated(tx, seat.execution, link));
    if (!peer || !link || !valid()) throw Error('Execution peer unavailable');
    const receipt = await peer.release(link, seat);
    if (!valid() || !isDeepStrictEqual(receipt?.released, seat)) throw Error('Unconfirmed execution release');
  });
  const placement = placementExecution(db, writer, commit, {
    closeWorker,
    identityEvidence: (tx, id) => tx.readRow({ domain: 'execution.accountIdentityEvidence', id })?.value as AccountIdentityEvidence | undefined,
    legacySelection(tx, role, scope) {
      const agent = roleAgent(tx, role, scope, readLegacyExecutionConfig(root), true);
      return agent.source === 'legacy' ? agent.selection : undefined;
    },
    resolveTarget(tx, target) {
      const { account, selection, deviceId, instanceId, workspace } = target;
      const execution = instanceId && deviceId ? { deviceId, instanceId } : account?.registration.execution ?? options.instance;
      if (deviceId && execution.deviceId !== deviceId) return placementFailure(target.commandId, 'PEER_IDENTITY_MISMATCH', 'params.deviceId');
      if (!sameInstance(execution, options.instance)) {
        const profile = remoteProfile(db, tx, target.role, target.commandId, execution, selection, account, workspace);
        const link = observed.getStore();
        if ('error' in profile || !link || link.accountRef !== profile.accountRef || !authenticated(tx, execution, link)) return profile;
        const resolved = { ...profile, driverVersion: link.driverVersion ?? profile.driverVersion };
        return { ...resolved, ...carrySettings(resolved, profile.driverId, link.contextCapacity) };
      }
      if (workspace && workspace.ownerDeviceId !== execution.deviceId) return placementFailure(target.commandId, 'PEER_IDENTITY_MISMATCH', 'params.workspace');
      if (account && !sameInstance(account.registration.execution, execution)) return placementFailure(target.commandId, 'PEER_IDENTITY_MISMATCH', 'params.selection.accountRef');
      const legacy = readLegacyExecutionConfig(root);
      const profile = account ? explicitProfile(root, account, selection, legacy) : legacy;
      if (!profile || selection.accountRef !== profile.accountRef) return;
      const { accountRef, accountConfigVersion, model, driverVersion, contextCapacity } = profile;
      // Before registered accounts, execution.json described the single Claude subscription.
      const driverId = account?.registration.driverId ?? 'claude';
      const capacity = 'officialDefaultModel' in profile && profile.officialDefaultModel ? undefined : contextCapacity;
      return { ...(workspace && { workspace }), accountRef, accountConfigVersion, driverId, driverVersion, model, execution: options.instance,
        accountWindowIds: profile.windows.map(w => w.windowId),
        ...carrySettings(profile, driverId, capacity) };
    },
    canReadArtifact: (tx, target, assignment) => target.role.companyId === tx.company.companyId &&
      target.scope.businessId === assignment.businessId,
  }, async seat => {
    await release(seat);
    const key = seat.role.roleId;
    const control = liveControls.get(key);
    if (control && db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.attempt' AND id=?
      AND value_json->>'$.binding.round.occupancyGeneration'=?`).get(control.attemptId, seat.occupancyGeneration)) liveControls.delete(key);
    if (idle.get(key)?.occupancyGeneration === seat.occupancyGeneration) idle.delete(key);
  });
  function changed() { committed.postMessage(watermark(db)); setImmediate(schedule); }
  for (const [method, run] of placement.handlers) placement.handlers.set(method, async (command, caller) => {
    const accountChange = method === 'occupancy.registerAccount' || method === 'occupancy.bindAccount';
    if (method === 'occupancy.bindAccount') refreshExecutionConfig(root);
    let link: PeerLink | undefined;
    if (peer && method === 'occupancy.replace' && command.params.mode === 'carry' &&
        getValidator('#')(command)) {
      const request = command as HarnessRequest<'occupancy.replace'>;
      const params = request.params;
      if (!checkHarnessCaller(request, caller)) {
        const target = commit('occupancy.inspectTarget', tx => {
          try { checkPlacementWrite(tx, command, caller); } catch { return; }
          const seat = tx.readRow({ domain: 'occupancy.current', id: request.target.roleId })?.value;
          if (!seat?.sessionId || seat.occupancyGeneration !== params.occupancyGeneration) return;
          const account = readRegisteredAccount(tx, params.selection.accountRef);
          if (!account || account.suspectedIdentitySourceRef || !sameCompany(tx.company, request.target)) return;
          const { execution, driverId } = account.account.registration;
          if (sameInstance(execution, options.instance) || placementTrustError(tx, execution) ||
              (params.deviceId && params.deviceId !== execution.deviceId) || ('instanceId' in params && !sameInstance(params, execution)) ||
              (params.selection.driverId && params.selection.driverId !== driverId)) return;
          const prior = readRegisteredAccount(tx, String(seat.accountRef));
          const model = params.selection.model === undefined && prior?.account.registration.driverId === driverId
            ? seat.model : params.selection.model;
          return { company: tx.company, execution, account: account.account, model: typeof model === 'string' ? model : undefined };
        });
        if (target) link = await peer.connect(target.company, target.execution, params.selection.accountRef, target.model, target.account).catch(() => undefined);
      }
    }
    const receipt = link ? await observed.run(link, run, command, caller) : await run(command, caller);
    if (!('error' in receipt)) {
      if (accountChange) profilesChanged();
      changed();
    }
    return receipt;
  });
  return { handlers: placement.handlers, recover() {
    for (const id of placement.pending()) void placement.resume(id).then(changed, error => console.error('Occupancy handoff', id, error));
  } };
}
