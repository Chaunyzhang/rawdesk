import { AsyncLocalStorage } from 'node:async_hooks';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { sameWorld } from '@rawdesk/contracts/devices';
import { checkPlacementWrite, placementFailure } from '@rawdesk/command-runtime/occupancy-commands';
import { remoteProfile, placementTrustError, authenticated, type PeerExecutionPort, type PeerLink } from './peer-placement.js';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { resolveProfileCapacity, validCapacitySpec, type RegisteredAccount } from '@rawdesk/contracts/harness';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { sameInstance } from '@rawdesk/command-runtime/session-caller';
import { canonicalJson, readExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import { readAccountBinding, readRegisteredAccount, registerAccount, sameAgent, seatExecutionScope, type AccountIdentityEvidence } from '@rawdesk/occupancy/accounts';
import { calibrationFor } from '@rawdesk/occupancy/handoff-input';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import type { LiveControl } from './round-control.js';
import type { IdleRound } from './prepare-round.js';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { explicitProfile, refreshExecutionConfig, registeredLogin, selectLocalLogin, windowsForAccount, type ExecutionConfig } from './account-config.js';
import { listedModelTable, loginModelFacts } from './agent-models.js';
import { placementExecution, supervisorPlacementRelease } from './handoff-worker.js';

export function worldPlacement({ db, writer, commit, options, peer, closeWorker, committed, schedule, toolDescriptions, liveControls, idle, profilesChanged, now }: {
  profilesChanged(): void; db: DatabaseSync; writer: TransactionPort; commit: Commit; options: Start; peer?: PeerExecutionPort; closeWorker: CommandHandler;
  // The scheduler's clock: summary waiting deadlines count from it, and recover() advances on its readings.
  now?(): number;
  liveControls: Map<string, LiveControl>; idle: Map<string, IdleRound>;
  committed: Pick<BroadcastChannel, 'postMessage'>; schedule(): void; toolDescriptions(role?: RoleAddress, tx?: TransactionReader): string;
}) {
  const root = options.endpoint.instanceRoot;
  const observed = new AsyncLocalStorage<PeerLink>();
  function carrySettings(profile: { accountRef: string; accountConfigVersion: string; driverVersion: string; model: string },
    driverId: string, capacity: ExecutionConfig['contextCapacity'], targetModel = profile.model, calibrationModel = targetModel,
    role?: RoleAddress, tx?: TransactionReader) {
    if (!capacity || capacity.model !== targetModel || !validCapacitySpec(capacity)) return {};
    const serializedTools = toolDescriptions(role, tx);
    const digestParts = targetModel === profile.model
      ? [profile.accountRef, profile.accountConfigVersion, driverId, profile.driverVersion, profile.model, capacity, serializedTools]
      : [profile.accountRef, profile.accountConfigVersion, driverId, profile.driverVersion, profile.model, targetModel, capacity, serializedTools];
    const configurationDigest = createHash('sha256').update(canonicalJson(digestParts)).digest('hex');
    // Calibrated estimates for this driver and model, when measured. Without an entry the handoff counts UTF-8 bytes.
    const calibration = calibrationFor(driverId, calibrationModel);
    return { carry: { ...capacity, configurationDigest, toolDescriptions: serializedTools, ...(calibration && { calibration }) } };
  }
  const release = supervisorPlacementRelease(options, async seat => {
    const target = commit('occupancy.releaseAccount', tx => {
      if (placementTrustError(tx, seat.execution)) return;
      const account = db.prepare(`SELECT value_json->>'$.permit.binding.accountRef' AS accountRef FROM current_rows
        WHERE domain='execution.remoteLaunch' AND value_json->>'$.permit.binding.execution.deviceId'=?
          AND value_json->>'$.permit.binding.execution.instanceId'=? AND value_json->>'$.tree.launchId'=?`)
        .get(seat.execution.deviceId, seat.execution.instanceId, seat.trees[0]!.launchId);
      if (typeof account?.accountRef === 'string') return { world: tx.world, accountRef: account.accountRef };
    });
    const link = target && await peer?.connect(target.world, seat.execution, target.accountRef);
    const valid = () => link && commit('occupancy.checkRelease', tx => authenticated(tx, seat.execution, link));
    if (!peer || !link || !valid()) throw Error('Execution peer unavailable');
    const receipt = await peer.release(link, seat);
    if (!valid() || !isDeepStrictEqual(receipt?.released, seat)) throw Error('Unconfirmed execution release');
  });
  const agentLogin: AccountCommandPorts['agentLogin'] = (tx, agent, previous, loginRef) => {
    if (sameInstance(agent.execution, options.instance)) return selectLocalLogin(root, tx, agent, previous, loginRef);
    if (loginRef !== undefined) {
      const account = registeredLogin(tx, agent, loginRef);
      return account && { registration: account.registration, accountRef: account.accountRef };
    }
    const current = previous && readRegisteredAccount(tx, previous.accountRef)?.account;
    if (current && sameAgent(current.registration, agent)) return { registration: current.registration };
    const matches = db.prepare(`SELECT value_json FROM current_rows WHERE domain='occupancy.account'
      AND value_json->>'$.registration.driverId'=? AND value_json->>'$.registration.execution.deviceId'=?
      AND value_json->>'$.registration.execution.instanceId'=? LIMIT 2`).all(agent.driverId, agent.execution.deviceId, agent.execution.instanceId);
    if (matches.length === 1) return { registration: (JSON.parse(String(matches[0]!.value_json)) as RegisteredAccount).registration };
  };
  const services: Parameters<typeof placementExecution>[3] & Pick<AccountCommandPorts, 'agentLogin' | 'modelFacts' | 'resolvedModel'> = {
    agentLogin, closeWorker, ...(now && { now }),
    modelFacts: (_tx, account) => loginModelFacts(root, options.instance, account),
    resolvedModel: (_tx, account, selection) => explicitProfile(root, account, selection)?.model,
    hasResumeRefusal: (_tx, occupied) => {
      const prefix = JSON.stringify([occupied.role.roleId, occupied.sessionId, occupied.occupancyGeneration]).slice(0, -1) + ',';
      return !!db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.resumeRefused' AND substr(id, 1, length(?)) = ? LIMIT 1")
        .get(prefix, prefix);
    },
    identityEvidence: (tx, id) => tx.readRow({ domain: 'execution.accountIdentityEvidence', id })?.value as AccountIdentityEvidence | undefined,
    resolveTarget(tx, target) {
      const { account, selection, deviceId, instanceId, workspace } = target;
      const execution = instanceId && deviceId ? { deviceId, instanceId } : account?.registration.execution ?? options.instance;
      if (deviceId && execution.deviceId !== deviceId) return placementFailure(target.commandId, 'PEER_IDENTITY_MISMATCH', 'params.deviceId');
      if (!sameInstance(execution, options.instance)) {
        const profile = remoteProfile(db, tx, target.role, target.commandId, execution, selection, account, workspace);
        const link = observed.getStore();
        if ('error' in profile || !link || link.accountRef !== profile.accountRef || !authenticated(tx, execution, link)) return profile;
        const resolved = { ...profile, driverVersion: link.driverVersion ?? profile.driverVersion };
        const officialDefault = selection.model === null || resolved.model === 'official-default';
        const targetModel = officialDefault ? link.contextCapacity?.model : resolved.model;
        return { ...resolved, ...carrySettings(resolved, profile.driverId, link.contextCapacity, targetModel, targetModel, target.role, tx) };
      }
      if (workspace && workspace.ownerDeviceId !== execution.deviceId) return placementFailure(target.commandId, 'PEER_IDENTITY_MISMATCH', 'params.workspace');
      if (account && !sameInstance(account.registration.execution, execution)) return placementFailure(target.commandId, 'PEER_IDENTITY_MISMATCH', 'params.selection.accountRef');
      const profile = account && explicitProfile(root, account, selection);
      if (!profile || selection.accountRef !== profile.accountRef) return;
      const { accountRef, accountConfigVersion, model, driverVersion } = profile;
      const driverId = account.registration.driverId;
      const table = listedModelTable(root, options.instance, account);
      const { targetModel, canonicalModel, capacity } = resolveProfileCapacity(profile, table);
      return { ...(workspace && { workspace }), accountRef, accountConfigVersion, driverId, driverVersion, model, execution: options.instance,
        accountWindowIds: windowsForAccount(tx, db, account.accountRef, profile.windows, account.registration.authMode).map(w => w.windowId),
        ...carrySettings(profile, driverId, capacity, targetModel, canonicalModel, target.role, tx) };
    },
    canReadArtifact: (tx, target, assignment) => target.role.worldId === tx.world.worldId &&
      (target.scope.scope === 'world' || (assignment.scope === 'node' && target.scope.scopeId === assignment.scopeId)),
    // A remote successor's configuration is fetched once over the existing executor link when the reply arrives.
    // Without that link the check finds no target capacity and the handoff fails as capacityUnknown.
    async withTarget(summary, check) {
      const { record: { role, successor }, target: { account, selection } } = summary;
      const execution = successor!.settings.execution;
      const link = peer && account && !sameInstance(execution, options.instance) ? await peer.connect(
        { deviceId: role.deviceId, instanceId: role.instanceId, worldId: role.worldId }, execution, account.accountRef,
        typeof selection.model === 'string' ? selection.model : 'official-default', account).catch(() => undefined) : undefined;
      const before = watermark(db);
      try { return link ? observed.run(link, check) : check(); }
      finally { if (watermark(db) !== before) changed(); }
    },
  };
  const placement = placementExecution(db, writer, commit, services, async seat => {
    await release(seat);
    const key = seat.role.roleId;
    const control = liveControls.get(key);
    if (control && db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.attempt' AND id=?
      AND value_json->>'$.binding.round.occupancyGeneration'=?`).get(control.attemptId, seat.occupancyGeneration)) liveControls.delete(key);
    if (idle.get(key)?.occupancyGeneration === seat.occupancyGeneration) idle.delete(key);
  });
  function changed() { committed.postMessage(watermark(db)); setImmediate(schedule); }
  for (const [method, run] of placement.handlers) placement.handlers.set(method, async (command, caller) => {
    const accountChange = method === 'occupancy.registerAccount' || method === 'occupancy.selectAgent';
    if (accountChange || method === 'occupancy.replace' || method === 'occupancy.start') refreshExecutionConfig(root);
    let link: PeerLink | undefined;
    // Both carryContext=true (carry) and carryContext=false (summary) measure against the remote target's capacity.
    const measured = typeof command.params.carryContext === 'boolean';
    if (peer && measured && (method === 'occupancy.replace' && getValidator('#')(command) ||
        method === 'occupancy.selectAgent' && harnessValidator('#')(command))) {
      const request = command as HarnessRequest<'occupancy.replace' | 'occupancy.selectAgent'>;
      const { params } = request;
      if (!checkHarnessCaller(request, caller)) {
        const target = commit('occupancy.inspectTarget', tx => {
          try { checkPlacementWrite(tx, command, caller); } catch { return; }
          const seat = tx.readRow({ domain: 'occupancy.current', id: request.target.roleId })?.value;
          if (!seat?.sessionId || seat.occupancyGeneration !== params.occupancyGeneration) return;
          const prior = readRegisteredAccount(tx, String(seat.accountRef));
          const login = 'agent' in params ? agentLogin(tx, params.agent, { accountRef: String(seat.accountRef) }, params.loginRef) : undefined;
          const account = 'selection' in params ? readRegisteredAccount(tx, params.selection.accountRef) :
            login ? readRegisteredAccount(tx, login.accountRef ?? registerAccount(tx, login.registration).result.accountRef) : undefined;
          if (!account || account.suspectedIdentitySourceRef || !sameWorld(tx.world, request.target)) return;
          const { execution, driverId } = account.account.registration;
          if (sameInstance(execution, options.instance) || placementTrustError(tx, execution) ||
              ('deviceId' in params && params.deviceId && params.deviceId !== execution.deviceId) || ('instanceId' in params && !sameInstance(params, execution)) ||
              ('selection' in params && params.selection.driverId && params.selection.driverId !== driverId)) return;
          const selectedModel = 'selection' in params ? params.selection.model : params.model;
          const seatScope = seatExecutionScope(request.target, readExecutionScope(request.target.worldId,
            'scope' in params ? params.scope : seat));
          const binding = selectedModel === undefined ? readAccountBinding(tx, request.target, seatScope)?.selection : undefined;
          const sameSeatBinding = binding && (!('selection' in params) || ('instanceId' in params && !sameInstance(params, tx.world)) ||
            binding.accountRef === String(seat.accountRef));
          const priorDriver = sameSeatBinding
            ? binding.driverId ?? readRegisteredAccount(tx, binding.accountRef)?.account.registration.driverId
            : prior?.account.registration.driverId;
          const model = selectedModel !== undefined ? selectedModel : priorDriver !== driverId ? undefined :
            sameSeatBinding ? binding.model : ('scope' in params ? undefined : seat.model);
          return { world: tx.world, execution, account: account.account,
            model: typeof model === 'string' ? model : 'official-default' };
        });
        if (target) link = await peer.connect(target.world, target.execution, target.account.accountRef, target.model, target.account).catch(() => undefined);
      }
    }
    const receipt = link ? await observed.run(link, run, command, caller) : await run(command, caller);
    if (!('error' in receipt)) {
      if (accountChange) profilesChanged();
      changed();
    }
    return receipt;
  });
  // Summary steps run first, so a summary that became ready is resumed with the others and its publication schedules the
  // successor. Returns the next summary deadline for the scheduler's timer.
  return { handlers: placement.handlers, recover(nowMs: number) {
    const before = watermark(db);
    const next = placement.advance(nowMs);
    if (watermark(db) !== before) committed.postMessage(watermark(db));
    for (const id of placement.pending()) void placement.resume(id).then(changed, error => console.error('Occupancy handoff', id, error));
    return next;
  } };
}
