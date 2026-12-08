import { launchRef, seatChange, type ReleaseSeat } from './peer-placement.js';
import type { FailedReceipt, WorkspaceRef } from '@rawdesk/contracts/base';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { InstanceAddress, Message, Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { PlacementReceipt, SendEvidence } from '@rawdesk/contracts/harness';
import type { RoundAttempt, RoundPermit, TreeRef } from '@rawdesk/contracts/round';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import { approvalIdFor } from '@rawdesk/approvals/decision';
import { releaseUnsentPermit } from '@rawdesk/budget/reserve';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { refreshManagedApproval } from '@rawdesk/command-runtime/managed-action';
import { occupancyHandlers, placementFailure, type OccupancyCommandPorts, type PlacementTarget } from '@rawdesk/command-runtime/occupancy-commands';
import type { AuthenticatedCaller, TransactionPort, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { revokeSessionTokens, sameInstance } from '@rawdesk/command-runtime/session-caller';
import { queuedDelivery, recordDelivery, returnUnsentDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { releaseUnsentAttempt } from '@rawdesk/occupancy/attempt';
import { saveRoleRelations } from '@rawdesk/occupancy/applied-settings';
import { handoffRef, placementReceipt, publishHandoff, type PlacementHandoff } from '@rawdesk/occupancy/handoff';
import type { CarryTarget, HandoffEncoder } from '@rawdesk/occupancy/handoff-input';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { holder } from './broker.js';
import { prepareHandoffMaterial } from './handoff-material.js';
import { batchRef } from './ingest.js';
import { mailNotSent } from './intervene.js';
import { releaseExitedResources } from './subagent-reports.js';
import { abandonedRequest, closeProviderRequests } from './provider-requests.js';
import { settingsFor } from './role-input.js';
import { attemptRef, deliveryRef, inputRef, intentRef, nextMailSelection, openInputRef, put, refreshWake, requeueUnsentMail, type FrozenLetterState, type MailIntent, type RoundBatch } from './wake.js';

type CarryRequest = Parameters<typeof prepareHandoffMaterial>[2];
type Profile = {
  driverId: string; accountRef: string; execution: InstanceAddress; accountConfigVersion: string;
  driverVersion: string; accountWindowIds: string[]; model: string; workspace?: WorkspaceRef; carry?: CarryTarget; encoder?: HandoffEncoder;
};
interface PlacementServices extends Pick<OccupancyCommandPorts, 'closeWorker' | 'identityEvidence'> {
  // Only return a profile accepted by this target combination. This resolves a null
  // model to that combination's default without copying flags from the source harness.
  resolveTarget(tx: TransactionReader, target: PlacementTarget): Profile | FailedReceipt | undefined;
  canReadArtifact(tx: TransactionReader, target: PlacementTarget, assignment: Parameters<CarryRequest['canReadArtifact']>[0]): boolean;
}

function attemptsFor(db: DatabaseSync, role: RoleAddress, generation: number) {
  return db.prepare(`SELECT id FROM current_rows WHERE domain='occupancy.attempt'
    AND value_json ->> '$.binding.round.role.roleId'=? AND value_json ->> '$.binding.round.occupancyGeneration'=?`)
    .all(role.roleId, generation).map(row => String(row.id));
}

// takeOpen can hand the frame to the host before the host redeems its permit. In
// that window the writer can still withdraw the original reservation before any SDK write.
function withdrawUnused(tx: TransactionReader, attempt: RoundAttempt, commandId: string) {
  if ((attempt.state !== 'starting' && attempt.state !== 'needsReconciliation') || attempt.terminalSourceId ||
      attempt.inputState === 'consumed' || attempt.inputState === 'vendorAccepted') return;
  const { round } = attempt.binding;
  if (tx.readRow(launchRef(round.attemptId)) ||
      (!sameInstance(attempt.binding.execution, tx.world) && attempt.inputState === 'possiblySent')) return;
  const intentId = tx.readRow({ domain: 'budget.consumption', id: 'round/' + round.attemptId })?.value.intentId;
  if (typeof intentId !== 'string') return;
  const reservation = tx.readRow({ domain: 'budget.reservation', id: intentId })?.value;
  const permit = reservation?.permit as RoundPermit | undefined;
  if (!permit || reservation?.state !== 'reserved' || tx.readRow({ domain: 'budget.permitUse', id: permit.permitId })) return;
  const budget = releaseUnsentPermit(tx, permit, { interruptCommandId: commandId });
  return { rows: [...budget.rows, ...releaseUnsentAttempt(tx, round).rows], events: budget.events };
}

function abandonedTree(tx: TransactionReader, id: string) {
  const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
  if (intent && !sameInstance(intent.execution, tx.world) && abandonedRequest(tx, intent.round, intent.intentId)) return intent.tree;
}

function revokeAuthority(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, generation: number, tokens: boolean) {
  const rows = [];
  if (tokens) {
    const digests = db.prepare(`SELECT id FROM current_rows WHERE domain='session.token'
      AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.occupancyGeneration'=? AND value_json ->> '$.revoked'=0`)
      .all(role.roleId, generation);
    rows.push(...revokeSessionTokens(tx, digests.map(row => String(row.id))).rows ?? []);
  }
  const actions = db.prepare(`SELECT a.id FROM current_rows a JOIN current_rows p ON p.domain='approvals.approval'
    AND p.value_json ->> '$.actionId'=a.id AND p.value_json ->> '$.state' IN ('approved','pending')
    WHERE a.domain='approvals.action' AND a.value_json ->> '$.binding.originalAction.round.role.roleId'=?
    AND a.value_json ->> '$.binding.originalAction.round.occupancyGeneration'=?`).all(role.roleId, generation);
  for (const action of actions) rows.push(...refreshManagedApproval(tx, approvalIdFor(String(action.id)), () => undefined).rows ?? []);
  return rows;
}

export function placementCommands(db: DatabaseSync, services: PlacementServices) {
  return occupancyHandlers({ ...services,
    prepare(tx, target) {
      const profile = services.resolveTarget(tx, target);
      if (profile && 'error' in profile) return profile;
      if (!profile || (target.selection.driverId !== undefined && profile.driverId !== target.selection.driverId))
        return placementFailure(target.commandId, 'INVALID_ARGUMENT', 'params.selection');
      const { role, scope, mode, handoffId, sourceWatermark } = target;
      const pending = nextMailSelection(db, tx, role);
      const active = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.attemptId;
      const prior = typeof active === 'string' ? (tx.readRow(intentRef(active))?.value as MailIntent | undefined) : undefined;
      const source: Parameters<typeof settingsFor>[2] = pending && isDeepStrictEqual(pending.scope, scope) ? pending :
        prior && isDeepStrictEqual(prior.scope, scope) ? { scope, workspace: prior.workspace,
          ...(prior.roleInput?.groupId && { groupId: prior.roleInput.groupId }),
          ...(prior.roleInput?.relationId && { relationId: prior.roleInput.relationId }) } : { scope };
      const { workspace: previousWorkspace, ...context } = source;
      const workspace = profile.workspace ?? (previousWorkspace?.ownerDeviceId === profile.execution.deviceId ? previousWorkspace : undefined);
      const selection = { ...context, ...(workspace && { workspace }) };
      const selected = settingsFor(tx, role, selection);
      const changes = saveRoleRelations(tx, selected);
      if (profile.workspace) changes.rows.push(...seatChange(tx, role, target.generation, profile.execution, profile.workspace).rows);
      const { accountRef, execution, accountConfigVersion, accountWindowIds, model, driverVersion } = profile;
      const settings = { ...scope, execution, accountRef, accountConfigVersion, accountWindowIds, model, driverVersion,
        relationVersion: selected.relationVersion, settingsVersion: selected.settingsVersion, ruleVersion: 0, grantVersion: 0 };
      if (mode === 'clear') return { settings, changes, input: prepareHandoffMaterial(db, tx, { role, selection, mode }) };
      if (!profile.carry) return placementFailure(target.commandId, 'PROTOCOL_UNSUPPORTED', 'handoff.targetCapacity');
      const input = prepareHandoffMaterial(db, tx, { role, selection, mode, handoffId, sourceWatermark, target: profile.carry,
        ...(profile.encoder && { encoder: profile.encoder }),
        canReadArtifact: assignment => services.canReadArtifact(tx, target, assignment) });
      if (!input.ok) return placementFailure(target.commandId, 'INVALID_ARGUMENT', input.code);
      return { settings, changes, input };
    },
    outgoing(tx, current, commandId, retiringWorker) {
      const { role, occupancyGeneration, attemptId } = current;
      const trees = new Map<string, TreeRef>();
      for (const id of attemptsFor(db, role, occupancyGeneration)) {
        if (!sameInstance(current.execution, tx.world)) {
          const attempt = tx.readRow(attemptRef(id))?.value;
          if (abandonedTree(tx, id) || attempt?.state === 'released' || (!tx.readRow(launchRef(id)) && attempt?.inputState === 'intentRecorded')) continue;
        }
        for (const ref of [intentRef(id), attemptRef(id)]) {
          const tree = tx.readRow(ref)?.value.tree as TreeRef | undefined;
          if (tree) trees.set(JSON.stringify([tree.treeId, tree.launchId, tree.treeGeneration]), tree);
        }
      }
      const attempt = attemptId ? tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined : undefined;
      const unsent = attempt && withdrawUnused(tx, attempt, commandId);
      return { trees: [...trees.values()], changes: { ...unsent,
        rows: [...unsent?.rows ?? [], ...revokeAuthority(db, tx, role, occupancyGeneration, !retiringWorker)] } };
    },
  });
}

function retireInputs(db: DatabaseSync, tx: WriteTransaction, attempt: RoundAttempt, intent: MailIntent) {
  const { round } = attempt.binding;
  const released = attempt.state === 'released';
  const open = tx.readRow(openInputRef(round.attemptId))?.value as RoundBatch | undefined;
  if (released) {
    const messageIds = intent.messageIds.filter(id => {
      const delivery = deliveryRef(id, round.role.roleId);
      const binding = tx.readRow(inputRef(delivery))?.value;
      const status = tx.readRow(delivery)?.value.status;
      const frozen = open?.letters?.[id]?.state;
      return binding?.attemptId === round.attemptId && !binding.promptId &&
        status !== 'consumed' && status !== 'received' && frozen !== 'consumed' && frozen !== 'vendorAccepted';
    });
    requeueUnsentMail(tx, { ...intent, messageIds });
  }
  const openLetters: Record<string, FrozenLetterState> = { ...open?.letters };
  let openChanged = false;
  for (const id of intent.messageIds) {
    const delivery = deliveryRef(id, round.role.roleId);
    const binding = tx.readRow(inputRef(delivery))?.value;
    const status = tx.readRow(delivery)?.value.status;
    const frozen = openLetters[id];
    if (!binding || binding.attemptId !== (released ? null : round.attemptId) || binding.promptId ||
        status === 'consumed' || frozen?.state === 'consumed') continue;
    if (released && (status === 'received' || frozen?.state === 'vendorAccepted')) continue;
    const prior = tx.readRow(roundDeliveryRef(id, round.role))?.value as MessageDelivery | undefined;
    if (released && prior?.round) {
      const returned = returnUnsentDelivery(tx, id, round);
      if (returned) tx.apply(returned);
    } else {
      const mail = tx.readRow({ domain: 'conversations.message', id })?.value as Message | undefined;
      if (!mail && !prior) continue;
      tx.apply(recordDelivery(tx, { ...prior ?? queuedDelivery(mail!, round.role),
        ...(released ? { state: 'nextRound' as const } : { state: 'needsReconciliation' as const, round }) }));
      if (!released && open) {
        openLetters[id] = { state: 'needsReconciliation', ...(frozen?.evidenceRef && { evidenceRef: frozen.evidenceRef }) };
        openChanged = true;
      }
    }
  }
  if (!released && open && openChanged) put(tx, openInputRef(round.attemptId), { ...open, letters: openLetters });
  const letters = db.prepare(`SELECT id, value_json ->> '$.promptId' AS prompt FROM current_rows
    WHERE domain='execution.mailInput' AND value_json ->> '$.attemptId'=? AND value_json ->> '$.promptId' IS NOT NULL`).all(round.attemptId);
  const seenPrompts = new Set<string>();
  const promptRows = [
    ...letters.map(row => ({ rowId: String(row.id), prompt: String(row.prompt) })),
    ...db.prepare(`SELECT id FROM current_rows WHERE domain='execution.mailBatch'
      AND (value_json ->> '$.attemptId'=? OR value_json ->> '$.target.round.attemptId'=?)`).all(round.attemptId, round.attemptId)
      .flatMap(row => {
        const prompt = String(row.id);
        const stored = tx.readRow(batchRef(prompt))?.value as RoundBatch | undefined;
        return (stored?.messageIds ?? []).map(id => ({ rowId: JSON.stringify([id, round.role.roleId]), prompt }));
      }),
  ];
  for (const { rowId, prompt } of promptRows) {
    const batch = tx.readRow(batchRef(prompt))?.value as RoundBatch | undefined;
    const evidence = batch?.sendEvidence;
    if (evidence?.state === 'notSent') {
      if (!seenPrompts.has(prompt)) mailNotSent(tx, prompt, evidence.sourceRef);
      seenPrompts.add(prompt);
      continue;
    }
    const mail = tx.readRow({ domain: 'conversations.roundDelivery', id: rowId })?.value as MessageDelivery | undefined;
    if (mail && (mail.state === 'dispatching' || mail.state === 'vendorAccepted' || mail.state === 'needsReconciliation')) {
      // A single batch may have a vendor acknowledgement for only some letters.
      const evidenceRef = mail.evidenceRef ?? evidence?.sourceRef;
      tx.apply(recordDelivery(tx, { ...mail, state: 'needsReconciliation', ...(evidenceRef && { evidenceRef }) }));
    }
    if (!seenPrompts.has(prompt) && batch) {
      seenPrompts.add(prompt);
      const updatedLetters: Record<string, FrozenLetterState> = { ...batch.letters };
      let changed = false;
      for (const msgId of batch.messageIds) {
        const prev = updatedLetters[msgId];
        if (prev?.state === 'consumed' || prev?.state === 'nextRound') continue;
        const ref = prev?.evidenceRef ?? evidence?.sourceRef;
        const nextState: FrozenLetterState = { state: 'needsReconciliation', ...(ref && { evidenceRef: ref }) };
        if (!isDeepStrictEqual(prev, nextState)) {
          updatedLetters[msgId] = nextState;
          changed = true;
        }
      }
      if (changed) put(tx, batchRef(prompt), { ...batch, letters: updatedLetters });
    }
  }
}

export const supervisorPlacementRelease = (options: Start, remote?: (seat: ReleaseSeat) => Promise<void>) => async ({ execution, ...seat }: ReleaseSeat) => {
  if (!sameInstance(execution, options.instance)) {
    if (!seat.trees.length) return;
    if (!remote) throw Error('Execution peer unavailable');
    return remote({ ...seat, execution });
  }
  await holder(options, 'closeWorker', seat);
};

// The release call is generation-scoped and repeatable, including after a lost reply.
// No SQLite transaction spans I/O. A crash on either side of COMMIT leaves a known step.
export function placementWorker(db: DatabaseSync, commit: Commit, release: (seat: ReleaseSeat) => Promise<void>) {
  const running = new Map<string, Promise<PlacementReceipt>>();
  function get(tx: TransactionReader, id: string) {
    const record = tx.readRow(handoffRef(id))?.value as PlacementHandoff | undefined;
    if (!record) throw new Error('Unknown occupancy handoff');
    return record;
  }
  async function finish(id: string) {
    const record = commit('occupancy.readHandoff', tx => get(tx, id));
    if (record.state !== 'pendingHandoff') return placementReceipt(record);
    const { role, generation, outgoing } = record;
    const trees = commit('occupancy.releaseTrees', tx => {
      const abandoned = attemptsFor(db, role, generation).map(id => abandonedTree(tx, id)).filter(Boolean);
      return outgoing!.trees.filter(tree => !abandoned.some(original => isDeepStrictEqual(original, tree)));
    });
    if (trees.length || isDeepStrictEqual(outgoing!.execution, { deviceId: role.deviceId, instanceId: role.instanceId }))
      await release({ role, occupancyGeneration: generation, execution: outgoing!.execution, trees });
    return commit('occupancy.publishHandoff', tx => {
      const latest = get(tx, id);
      if (latest.state !== 'pendingHandoff') return placementReceipt(latest);
      const released = new Set<string>();
      const published = publishHandoff(tx, id);
      for (const attemptId of attemptsFor(db, role, generation)) {
        const ref = attemptRef(attemptId);
        let attempt = tx.readRow(ref)!.value as RoundAttempt;
        const withdrawn = withdrawUnused(tx, attempt, latest.commandId);
        if (withdrawn) {
          tx.apply(withdrawn);
          attempt = tx.readRow(ref)!.value as RoundAttempt;
        } else if (!attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'terminated' && attempt.state !== 'needsReconciliation') {
          put(tx, ref, { ...attempt, state: 'needsReconciliation' });
        }
        const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
        for (const tree of [attempt.tree, intent?.tree]) {
          if (!tree || abandonedTree(tx, attemptId) || !trees.some(original => isDeepStrictEqual(original, tree))) continue;
          const sessionId = attempt.binding.round.sessionId;
          const key = JSON.stringify([sessionId, tree.treeId, tree.launchId, tree.treeGeneration]);
          if (!released.has(key)) {
            releaseExitedResources(db, tx, sessionId, tree, id);
            released.add(key);
          }
        }
        if (intent) retireInputs(db, tx, attempt, intent);
        tx.apply({ rows: closeProviderRequests(db, tx, attemptId, Date.now()) });
      }
      tx.apply({ rows: revokeAuthority(db, tx, role, generation, true) });
      tx.apply(published.changes);
      refreshWake(db, tx, role);
      return published.result;
    });
  }
  return {
    pending() {
      return db.prepare(`SELECT id FROM current_rows WHERE domain='occupancy.handoff' AND value_json ->> '$.state'='pendingHandoff'
        ORDER BY commit_sequence, id`).all().map(row => String(row.id));
    },
    resume(id: string) {
      const prior = running.get(id);
      if (prior) return prior;
      const result = finish(id).finally(() => running.delete(id));
      running.set(id, result);
      return result;
    },
  };
}

// Register these commands on the world writer and resume its pending IDs on startup.
// Replaying a command with the same ID also drives the originally committed handoff.
export function placementExecution(db: DatabaseSync, writer: TransactionPort, commit: Commit, services: PlacementServices,
  release: (seat: ReleaseSeat) => Promise<void>) {
  const worker = placementWorker(db, commit, release);
  const handlers = new Map<string, (command: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<Receipt>>();
  async function perform(handler: CommandHandler, command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt> {
    const receipt = execute(writer, command, caller, handler);
    if ('error' in receipt) return receipt;
    const id = receipt.actionId ?? receipt.result.handoffId;
    if (typeof id !== 'string' || command.method === 'occupancy.start') return receipt;
    let placement: PlacementReceipt;
    try { placement = await worker.resume(id); }
    catch (reason) {
      // The old Worker receipt confirms its archive. Surface a holder error until
      // its original close completes. Other placement commands can report the pending ID.
      if (receipt.status === 'received') return receipt;
      throw reason;
    }
    const row = db.prepare("SELECT commit_sequence FROM current_rows WHERE domain='occupancy.handoff' AND id=?").get(id)!;
    const result = command.method === 'occupancy.bindAccount' ? { ...receipt.result, occupancyGeneration: placement.occupancyGeneration } :
      command.method === 'occupancy.close' && command.params.kind === undefined ? receipt.result : placement;
    return { ...receipt, status: 'applied', commitSequence: Number(row.commit_sequence), result };
  }
  for (const [method, handler] of Object.entries(placementCommands(db, services)))
    handlers.set(method, (command, caller) => perform(handler, command, caller));
  return { handlers, pending: worker.pending, resume: worker.resume };
}
