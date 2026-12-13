import { launchRef, seatChange, type ReleaseSeat } from './peer-placement.js';
import { readExecutionScope, type ErrorCode, type FailedReceipt, type WorkspaceRef } from '@rawdesk/contracts/base';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { InstanceAddress, Message, Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { PlacementReceipt, SendEvidence } from '@rawdesk/contracts/harness';
import type { RoundAttempt, RoundPermit, SummaryHandoffFailure, TreeRef } from '@rawdesk/contracts/round';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import { approvalIdFor } from '@rawdesk/approvals/decision';
import { releaseUnsentPermit } from '@rawdesk/budget/reserve';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { refreshManagedApproval } from '@rawdesk/command-runtime/managed-action';
import { occupancyHandlers, placementFailure, type OccupancyCommandPorts, type PlacementTarget } from '@rawdesk/command-runtime/occupancy-commands';
import type { AuthenticatedCaller, CommandKey, TransactionPort, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { revokeSessionTokens, sameInstance } from '@rawdesk/command-runtime/session-caller';
import { queuedDelivery, recordDelivery, returnUnsentDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { currentRef, releaseUnsentAttempt, type Occupant } from '@rawdesk/occupancy/attempt';
import { saveRoleRelations } from '@rawdesk/occupancy/applied-settings';
import { beginHandoff, endSummary, handoffRef, placementReceipt, publishHandoff, readSummary, summaryRef, summaryWaitMs,
  type PlacementHandoff, type SummaryHandoff } from '@rawdesk/occupancy/handoff';
import { measurementUnit, summaryHandoffInput, type CarryTarget, type HandoffEncoder } from '@rawdesk/occupancy/handoff-input';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { holder } from './broker.js';
import { prepareHandoffMaterial, summaryCapacity, summaryLimit, summaryPrompt } from './handoff-material.js';
import { batchRef } from './ingest.js';
import { mailNotSent } from './intervene.js';
import { releaseExitedResources } from './subagent-reports.js';
import { clearReminder } from '@rawdesk/owner-inbox/system-messages';
import { abandonedRequest, closeProviderRequests } from './provider-requests.js';
import { handOverRound, processStopFailedItemId } from './hand-over.js';
import { settingsFor } from './role-input.js';
import { attemptBatchesSql, attemptBatchKeys, attemptRef, clearRetiredWorkerWakes, deliveryRef, inputRef, intentRef, nextMailSelection, openInputRef, put, refreshWake, requeueUnsentMail, type FrozenLetterState, type MailIntent, type RoundBatch } from './wake.js';
import { fault } from '@rawdesk/diagnostics/log';

type CarryRequest = Parameters<typeof prepareHandoffMaterial>[2];
type Profile = {
  driverId: string; accountRef: string; execution: InstanceAddress; accountConfigVersion: string;
  driverVersion: string; accountWindowIds: string[]; model: string; workspace?: WorkspaceRef; carry?: CarryTarget; encoder?: HandoffEncoder;
};
interface PlacementServices extends Pick<OccupancyCommandPorts, 'closeWorker' | 'identityEvidence' | 'hasResumeRefusal' | 'resolvedModel'> {
  // Only return a profile accepted by this target combination. This resolves a null
  // model to that combination's default without copying flags from the source harness.
  resolveTarget(tx: TransactionReader, target: PlacementTarget): Profile | FailedReceipt | undefined;
  canReadArtifact(tx: TransactionReader, target: PlacementTarget, assignment: Parameters<CarryRequest['canReadArtifact']>[0]): boolean;
  // Wall clock for summary deadlines. They are stored as instants and survive a restart.
  now?(): number;
  // Runs the final check of a received summary against the target as it is now. A remote target's configuration
  // is observed once on its executor link for that check.
  withTarget?<T>(summary: SummaryHandoff, check: () => T): Promise<T>;
}

const summaryCodes: Record<SummaryHandoffFailure, ErrorCode> = {
  sessionNotEstablished: 'NOT_FOUND', sessionUnavailable: 'EXTERNAL_UNAVAILABLE', accountOffline: 'ACCOUNT_LOGIN_REQUIRED',
  waitTimeout: 'EXTERNAL_UNAVAILABLE', writingTimeout: 'EXTERNAL_UNAVAILABLE', interrupted: 'EXTERNAL_UNAVAILABLE',
  emptyReply: 'EXTERNAL_UNAVAILABLE', capacityUnknown: 'PROTOCOL_UNSUPPORTED', inputTooLarge: 'INVALID_ARGUMENT',
  roundFailed: 'EXTERNAL_UNAVAILABLE',
};

export function summaryFailure(record: Pick<PlacementHandoff, 'commandId' | 'handoffId'>, reason: SummaryHandoffFailure): FailedReceipt {
  return { commandId: record.commandId, status: 'failed', actionId: record.handoffId, error: { code: summaryCodes[reason],
    location: 'handoff.summary.' + reason, correlationId: record.commandId, retry: reason === 'accountOffline' ? 'loginAgain' : 'correctInput' } };
}

function commandKey(tx: TransactionReader, { operator, commandId }: PlacementHandoff): CommandKey {
  return { worldId: tx.world.worldId, sourceDeviceId: operator.source.deviceId, principal: operator.principal,
    subjectId: operator.subjectId, sourceGeneration: operator.sourceGeneration, commandId };
}

// The command that started a handoff keeps one receipt. Closing replaces it with the terminal under the same key and digest.
function closeReceipt(tx: WriteTransaction, record: PlacementHandoff, terminal: (stored: Receipt) => Receipt) {
  const key = commandKey(tx, record);
  const stored = tx.findReceipt(key);
  if (!stored) throw new Error('Missing handoff command receipt');
  tx.replaceReceipt(key, { requestDigest: stored.requestDigest, receipt: terminal(stored.receipt) });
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

// Trees and authority of the outgoing generation, collected when its release begins.
function outgoingSeat(db: DatabaseSync, tx: TransactionReader, current: Occupant, commandId: string, retiringWorker: boolean) {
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
}

export function placementCommands(db: DatabaseSync, services: PlacementServices, archiveClose = false) {
  const now = services.now ?? Date.now;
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
      const { accountRef, execution, accountConfigVersion, accountWindowIds, model, driverVersion } = profile, { reasoningEffort, permissionMode } = target.selection;
      const settings = { ...scope, execution, accountRef, accountConfigVersion, accountWindowIds, model, driverVersion, ...(reasoningEffort && { reasoningEffort }), ...(permissionMode && { permissionMode }),
        relationVersion: selected.relationVersion, settingsVersion: selected.settingsVersion, ruleVersion: 0, grantVersion: 0 };
      if (mode === 'summary') {
        // Capacity must be known and leave whole-unit room before accepting the handoff or pausing dispatch.
        if (!profile.carry) {
          return { commandId: target.commandId, status: 'failed', error: { code: summaryCodes.capacityUnknown,
            location: 'handoff.summary.capacityUnknown', correlationId: target.commandId, retry: 'correctInput' } };
        }
        const { mode: _clear, ...base } = prepareHandoffMaterial(db, tx, { role, selection, mode: 'clear' });
        const capacity = summaryCapacity(profile.carry, base, profile.encoder);
        if (summaryLimit(capacity) <= 0) {
          return { commandId: target.commandId, status: 'failed', error: { code: summaryCodes.inputTooLarge,
            location: 'handoff.summary.inputTooLarge', correlationId: target.commandId, retry: 'correctInput' } };
        }
        return { settings, changes, input: { base, waitUntil: now() + summaryWaitMs, capacity,
          prompt: summaryPrompt(handoffId, summaryLimit(capacity), capacity.unit, !!capacity.target.calibration) } };
      }
      if (profile.workspace) changes.rows.push(...seatChange(tx, role, target.generation, profile.execution, profile.workspace).rows);
      if (mode === 'clear') return { settings, changes, input: prepareHandoffMaterial(db, tx, { role, selection, mode }) };
      if (!profile.carry) return placementFailure(target.commandId, 'PROTOCOL_UNSUPPORTED', 'handoff.targetCapacity');
      const input = prepareHandoffMaterial(db, tx, { role, selection, mode, handoffId, sourceWatermark, target: profile.carry,
        ...(profile.encoder && { encoder: profile.encoder }),
        canReadArtifact: assignment => services.canReadArtifact(tx, target, assignment) });
      if (!input.ok) return placementFailure(target.commandId, 'INVALID_ARGUMENT', input.code);
      return { settings, changes, input };
    },
    outgoing: (tx, current, commandId, retiringWorker) => outgoingSeat(db, tx, current, commandId, retiringWorker),
  }, archiveClose);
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
  const [lo, hi] = attemptBatchKeys(round.attemptId);
  const promptIds = new Set<string>();
  for (const row of db.prepare(attemptBatchesSql).all(lo, hi)) {
    const [, prompt] = JSON.parse(String(row.id)) as [string, string];
    promptIds.add(prompt);
  }
  for (const prompt of promptIds) {
    const batch = tx.readRow(batchRef(prompt))?.value as RoundBatch | undefined;
    if (!batch || !isDeepStrictEqual(batch.target?.round, round)) continue;
    const evidence = batch.sendEvidence;
    if (evidence?.state === 'notSent') {
      mailNotSent(tx, prompt, evidence.sourceRef);
      continue;
    }
    const updatedLetters: Record<string, FrozenLetterState> = { ...batch.letters };
    let changed = false;
    for (const msgId of new Set(batch.messageIds)) {
      const mail = tx.readRow(roundDeliveryRef(msgId, round.role))?.value as MessageDelivery | undefined;
      if (mail && isDeepStrictEqual(mail.round, round) &&
          (mail.state === 'dispatching' || mail.state === 'vendorAccepted' || mail.state === 'needsReconciliation')) {
        // A single batch may have a vendor acknowledgement for only some letters.
        const evidenceRef = mail.evidenceRef ?? updatedLetters[msgId]?.evidenceRef ?? evidence?.sourceRef;
        tx.apply(recordDelivery(tx, { ...mail, state: 'needsReconciliation', ...(evidenceRef && { evidenceRef }) }));
      }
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
  const running = new Map<string, Promise<PlacementReceipt | undefined>>();
  const get = (tx: TransactionReader, id: string) => tx.readRow(handoffRef(id))?.value as PlacementHandoff | undefined;
  // A closed handoff has no step left. Its result is the terminal receipt of the command that started it.
  async function finish(id: string) {
    const snapshot = commit('occupancy.readHandoff', tx => {
      const record = get(tx, id);
      if (!record || record.state !== 'pendingHandoff') return { record };
      const abandoned = attemptsFor(db, record.role, record.generation).map(id => abandonedTree(tx, id)).filter(Boolean);
      return { record, trees: record.outgoing!.trees.filter(tree => !abandoned.some(original => isDeepStrictEqual(original, tree))) };
    });
    const { record, trees } = snapshot;
    if (!record) return;
    if (!trees) return placementReceipt(record);
    const { role, generation, outgoing } = record;
    if (trees.length || isDeepStrictEqual(outgoing!.execution, { deviceId: role.deviceId, instanceId: role.instanceId }))
      await release({ role, occupancyGeneration: generation, execution: outgoing!.execution, trees });
    return commit('occupancy.publishHandoff', tx => {
      const latest = get(tx, id);
      if (!latest) return;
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
        // The outgoing process is gone. A round it left unknown goes to the incoming session, not to the boss
        // (boss 2026-12-09: 待核对交给岗位 Agent). A closed seat takes no further rounds.
        const closed = latest.operation === 'close' || latest.operation === 'retireWorker';
        const handedOver = !closed && handOverRound(db, tx, attemptId);
        if (!handedOver) {
          tx.apply({ rows: closeProviderRequests(db, tx, attemptId, Date.now()) });
          if (closed) tx.apply({ rows: clearReminder(tx, processStopFailedItemId(attemptId), 'execution.processStopFailed') });
        }
      }
      tx.apply({ rows: revokeAuthority(db, tx, role, generation, true) });
      tx.apply(published.changes);
      const summary = readSummary(tx, role);
      if (summary?.summary.handoffId === id) tx.apply({ deletes: [{ ref: summaryRef(role), expectedVersion: summary.version }] });
      if (!latest.archive && latest.operation !== 'retireWorker') closeReceipt(tx, latest, stored => {
        if (!('result' in stored)) throw new Error('Handoff command did not commit');
        return { ...stored, status: 'applied', commitSequence: tx.commitSequence, result: published.result };
      });
      if (latest.archive || latest.operation === 'retireWorker') clearRetiredWorkerWakes(db, tx, role);
      else refreshWake(db, tx, role);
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

// Advance summary handoffs. The writing round itself opens through the ordinary wake path.
export function summaryWorker(db: DatabaseSync, commit: Commit, services: PlacementServices, resume: (id: string) => Promise<unknown>) {
  const pending = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.summary' ORDER BY commit_sequence, id");
  // A failed summary releases the seat it held and keeps the original appointment and pause choice.
  function fail(tx: WriteTransaction, summary: SummaryHandoff, reason: SummaryHandoffFailure) {
    tx.apply(endSummary(tx, summary.record.role));
    closeReceipt(tx, summary.record, () => summaryFailure(summary.record, reason));
  }
  // The successful reply of the original round, whole and within capacity, becomes the successor's first input.
  function ready(tx: WriteTransaction, summary: SummaryHandoff, reply: string): SummaryHandoffFailure | undefined {
    const { record, capacity, target } = summary;
    if (!capacity) return 'capacityUnknown';
    const successor = record.successor!;
    const resolved = services.resolveTarget(tx, { handoffId: record.handoffId, commandId: record.commandId, role: record.role,
      scope: readExecutionScope(record.role.worldId, successor.settings), mode: 'summary', ...target,
      generation: record.generation + 1, sourceWatermark: record.sourceWatermark });
    // The target's current configuration must be the one the reply was measured for.
    if (!resolved || 'error' in resolved || resolved.carry?.configurationDigest !== capacity.target.configurationDigest ||
        measurementUnit(resolved.carry, resolved.encoder) !== capacity.unit) return 'capacityUnknown';
    const first = summaryHandoffInput({ handoffId: record.handoffId, target: capacity.target, input: summary.base, reply }, resolved.encoder);
    if (!first.ok) return first.reason;
    const current = tx.readRow(currentRef(record.role))?.value as Occupant | undefined;
    if (!current || current.occupancyGeneration !== record.generation || current.sessionId !== summary.session.sessionId) return 'sessionUnavailable';
    const { trees, changes } = outgoingSeat(db, tx, current, record.commandId, false);
    tx.apply(changes);
    if (resolved.workspace) tx.apply(seatChange(tx, record.role, record.generation + 1, resolved.execution, resolved.workspace));
    tx.apply(beginHandoff(tx, { ...record, state: 'pendingHandoff', outgoing: { execution: current.execution, sessionId: current.sessionId,
      ...(current.attemptId && { attemptId: current.attemptId }), trees } }, first));
    put(tx, summaryRef(record.role), { ...summary, phase: 'ready' });
  }
  function step(summary: SummaryHandoff, nowMs: number) {
    return commit('occupancy.advanceSummary', tx => {
      const found = readSummary(tx, summary.record.role);
      if (!found || found.summary.handoffId !== summary.handoffId) return;
      const latest = found.summary;
      if (latest.phase === 'ready') return latest.handoffId;
      const { outcome, capacity, phase } = latest;
      const attempt = latest.attemptId ? tx.readRow(attemptRef(latest.attemptId))?.value as RoundAttempt | undefined : undefined;
      const reason = outcome ? ('reason' in outcome ? outcome.reason : ready(tx, latest, outcome.reply)) :
        !capacity ? 'capacityUnknown' : summaryLimit(capacity) <= 0 ? 'inputTooLarge' :
        // The summary round was returned unsent for a reason other than its session.
        attempt?.state === 'released' ? 'roundFailed' :
        phase === 'waiting' && nowMs >= latest.waitUntil ? 'waitTimeout' :
        phase !== 'waiting' && nowMs >= latest.writeUntil! ? 'writingTimeout' : undefined;
      if (reason) fail(tx, latest, reason);
      else if (outcome) return latest.handoffId;
    });
  }
  const released = db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.attempt' AND id=?
    AND value_json ->> '$.state'='released'`);
  const checking = new Set<string>();
  return {
    // Returns the earliest deadline still ahead.
    advance(nowMs: number) {
      let next: number | undefined;
      for (const row of pending.all()) {
        const summary = JSON.parse(String(row.value_json)) as SummaryHandoff;
        // A wake for another role cannot advance an unchanged summary. Keep its
        // deadline armed without opening another writer transaction.
        const deadline = summary.phase === 'waiting' ? summary.waitUntil : summary.writeUntil;
        if (!summary.outcome && summary.phase !== 'ready' && deadline !== undefined && deadline > nowMs &&
            summary.capacity && summaryLimit(summary.capacity) > 0 && !(summary.attemptId && released.get(summary.attemptId))) {
          next = Math.min(next ?? deadline, deadline);
          continue;
        }
        // A received reply is checked against the target once its current configuration is observed.
        if (services.withTarget && summary.phase !== 'ready' && summary.outcome && 'reply' in summary.outcome) {
          if (checking.has(summary.handoffId)) continue;
          checking.add(summary.handoffId);
          void services.withTarget(summary, () => step(summary, nowMs)).then(id => id && resume(id))
            .catch(error => fault(error, { segment: 'occupancy-handoff', callId: summary.handoffId })).finally(() => checking.delete(summary.handoffId));
          continue;
        }
        const id = step(summary, nowMs);
        if (id) void resume(id).catch(error => fault(error, { segment: 'occupancy-handoff', callId: id }));
        const at = summary.phase === 'waiting' ? summary.waitUntil : summary.writeUntil;
        if (!id && at !== undefined && at > nowMs) next = Math.min(next ?? at, at);
      }
      return next;
    },
  };
}

export type PlacementRunner = {
  closeHandler: CommandHandler;
  perform(handler: CommandHandler, command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt>;
};
const placementRunners = new WeakMap<object, PlacementRunner>();

export function placementRunner(handlers: object): PlacementRunner | undefined {
  return placementRunners.get(handlers);
}

// Register these commands on the world writer and resume its pending IDs on startup.
// Replaying a command with the same ID also drives the originally committed handoff.
export function placementExecution(db: DatabaseSync, writer: TransactionPort, commit: Commit, services: PlacementServices,
  release: (seat: ReleaseSeat) => Promise<void>) {
  const worker = placementWorker(db, commit, release);
  const summaries = summaryWorker(db, commit, services, worker.resume);
  const handlers = new Map<string, (command: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<Receipt>>();
  const open = db.prepare("SELECT 1 FROM current_rows WHERE domain='occupancy.handoff' AND id=?");
  const stored = db.prepare(`SELECT receipt_json FROM command_receipts WHERE world_id=? AND source_device_id=? AND principal=?
    AND subject_id=? AND source_generation=? AND command_id=?`);
  async function perform(handler: CommandHandler, command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt> {
    const receipt = execute(writer, command, caller, handler);
    if ('error' in receipt) return receipt;
    if ((command.method === 'organization.archive' || command.method === 'organization.update') && receipt.actionId) {
      const pending = db.prepare(`SELECT id FROM current_rows WHERE domain='occupancy.handoff'
        AND commit_sequence=? AND value_json ->> '$.commandId'=? ORDER BY id`).all(receipt.commitSequence, command.commandId);
      await Promise.all(pending.map(({ id }) => worker.resume(String(id)).catch(error => fault(error, { segment: 'occupancy-handoff', callId: String(id) }))));
      return receipt;
    }
    const id = receipt.actionId ?? receipt.result.handoffId;
    // A summary handoff answers with its ID at once. A closed handoff already has its terminal receipt.
    if (typeof id !== 'string' || command.method === 'occupancy.start' || !open.get(id)) return receipt;
    try { await worker.resume(id); }
    catch (error) {
      // The world commit is durable (carrying its handoff actionId); log the error and return the saved
      // receipt instead of reporting an already-committed command as failed. Callers check progress via
      // occupancy.status and retry with the original commandId or let startup recovery drive the remaining release.
      fault(error, { segment: 'occupancy-handoff', callId: id });
      return receipt;
    }
    const row = stored.get(command.target.worldId!, caller.source.deviceId, caller.principal, caller.subjectId, caller.sourceGeneration, command.commandId);
    return JSON.parse(String(row!.receipt_json)) as Receipt;
  }
  const commands = placementCommands(db, services);
  for (const [method, handler] of Object.entries(commands))
    handlers.set(method, (command, caller) => perform(handler, command, caller));
  placementRunners.set(handlers, { closeHandler: placementCommands(db, services, true)['occupancy.close'], perform });
  return { handlers, pending: worker.pending, resume: worker.resume, advance: summaries.advance };
}
