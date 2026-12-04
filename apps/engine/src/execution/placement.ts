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
import { explicitProfile, legacyAccountSelection, readLegacyExecutionConfig } from './account-config.js';
import { placementExecution, supervisorPlacementRelease } from './handoff-worker.js';

export function companyPlacement({ db, writer, commit, options, closeWorker, committed, schedule, toolDescriptions, liveControls, idle }: {
  db: DatabaseSync; writer: TransactionPort; commit: Commit; options: Start; closeWorker: CommandHandler;
  liveControls: Map<string, LiveControl>; idle: Map<string, IdleRound>;
  committed: Pick<BroadcastChannel, 'postMessage'>; schedule(): void; toolDescriptions(): string;
}) {
  const root = options.endpoint.instanceRoot;
  const release = supervisorPlacementRelease(options);
  const placement = placementExecution(db, writer, commit, {
    closeWorker,
    observedIdentity: (tx, account) => readRegisteredAccount(tx, account.accountRef)?.suspectedIdentitySourceRef ? undefined : tx.readRow({ domain: 'execution.accountAnchor', id: account.accountRef })?.value as AccountIdentityEvidence | undefined,
    identityEvidence: (tx, id) => tx.readRow({ domain: 'execution.accountIdentityEvidence', id })?.value as AccountIdentityEvidence | undefined,
    legacySelection: (tx, role, scope) => legacyAccountSelection(tx, role, scope, readLegacyExecutionConfig(root)),
    resolveTarget(_tx, { account, selection, deviceId }) {
      if (deviceId && deviceId !== options.instance.deviceId || account && !sameInstance(account.registration.execution, options.instance)) return;
      const legacy = readLegacyExecutionConfig(root);
      const profile = account ? explicitProfile(root, account, selection, legacy) : legacy;
      if (!profile || selection.accountRef !== profile.accountRef) return;
      const { accountRef, accountConfigVersion, model, driverVersion, contextCapacity } = profile;
      const driverId = account?.registration.driverId ?? 'claude';
      const capacity = contextCapacity?.model === model && [contextCapacity.contextTokens, contextCapacity.outputReserveTokens,
        contextCapacity.estimateMarginTokens].every(n => Number.isSafeInteger(n) && n >= 0) ? contextCapacity : undefined;
      const configurationDigest = createHash('sha256').update(canonicalJson([accountRef, accountConfigVersion, driverId, driverVersion, model, capacity ?? null])).digest('hex');
      return { accountRef, accountConfigVersion, driverId, driverVersion, model, execution: options.instance,
        accountWindowIds: profile.windows.map(w => w.windowId),
        ...(capacity && { carry: { ...capacity, configurationDigest, toolDescriptions: toolDescriptions() } }) };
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
    const receipt = await run(command, caller);
    if (!('error' in receipt)) changed();
    return receipt;
  });
  return { handlers: placement.handlers, recover() {
    for (const id of placement.pending()) void placement.resume(id).then(changed, error => console.error('Occupancy handoff', id, error));
  } };
}
