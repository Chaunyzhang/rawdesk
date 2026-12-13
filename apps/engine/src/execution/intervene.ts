import { finishDispatches } from './dispatch-retry.js';
import { issuedSubagentStop } from './subagent-reports.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type CommandError, type Message, type RoleAddress, type SentMessage } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { executionDigest, operations as harnessOperations, type ExecutionFrame, type InterruptStatusLookup, type SendEvidence } from '@rawdesk/contracts/harness';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import type { InterruptReceipt, MessageDelivery, TreeControlEvidence } from '@rawdesk/contracts/intervention';
import { operations } from '@rawdesk/contracts/intervention/operations';
import { getValidator } from '@rawdesk/contracts/intervention/validate';
import type { OriginalSource, RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import { rowChange, type BudgetChanges } from '@rawdesk/budget/limits';
import { releaseUnsentPermit } from '@rawdesk/budget/reserve';
import { ensureFreshMailDelivery } from '@rawdesk/command-runtime/collaboration-ports';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { InterventionPort, WorkRequest } from '@rawdesk/command-runtime/work-ports';
import { originalId } from '@rawdesk/memory/originals';
import { correct, correctionSource, queuedDelivery, recordDelivery, returnUnsentDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { interrupt, interruptCommandRef, interruptRef, recordInterrupt } from '@rawdesk/occupancy/interrupt';
import { localFailure } from '@rawdesk/device-transport/local';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import type { EngineAssembly } from '../server.js';
import { markUnconfirmed } from './dispatch.js';
import { ingestReport, InvalidDriverReport, sameVendorRound } from './ingest.js';
import { currentProviderSession, currentRoundLink, issuedPermission, resolveIssuedForm } from './provider-requests.js';
import { attemptBatchesSql, attemptBatchKeys, attemptBatchRef, attemptRef, batchRef, deliveryRef, dispatchWorkspace, matchesMailGroup, inputRef, intentRef, openInputRef, put, requeueUnsentMail, returnUnsentOccurrence, type FrozenLetterState, type MailIntent, type RoundBatch } from './wake.js';

const vendorRef = (id: string) => ({ domain: 'execution.vendorRound', id });
const readyRef = (id: string) => ({ domain: 'execution.cancelReady', id });
const cancelSendRef = (id: string) => ({ domain: 'execution.cancelSend', id });
type Batch = RoundBatch & { target: D.VendorRoundRef; promptId: string };

// Decorate the ordinary mailbox handler; assignment and owner letters still have one source of text.
export function interventionMailHandler(send: CommandHandler): CommandHandler {
  return { ...send, decide(tx, request, caller) {
    const decision = send.decide(tx, request, caller);
    if (!('changes' in decision)) return decision;
    const { deliveries, messageId } = decision.result as SentMessage;
    const mail = decision.changes.rows?.find(r => r.ref.domain === 'conversations.message' && r.ref.id === messageId)?.next.value as Message;
    const rows = [...decision.changes.rows ?? []];
    const events = [...decision.changes.events ?? []];
    // Only the mailbox's direct/mentioned recipients get an active push. The others
    // keep the ordinary readable delivery, including its correction reference.
    const wakeRoles = new Set(rows.filter(r => r.ref.domain === 'wakeups.mail' && r.next.value.messageId === messageId)
      .map(r => r.ref.id));
    const wakeRecipients = deliveries.map(delivery => delivery.recipient).filter(role => wakeRoles.has(role.roleId));
    try {
      ensureFreshMailDelivery(tx, mail, request.commandId, wakeRecipients);
    } catch (error) {
      const conflict = error as Partial<CommandError> | null;
      if (conflict?.code !== 'WRITE_CONFLICT' || !conflict.location || !conflict.retry) throw error;
      return {
        commandId: request.commandId,
        status: 'failed',
        error: { code: conflict.code, location: conflict.location, retry: conflict.retry, correlationId: request.commandId },
      };
    }
    const recordId = mail.causeId && originalId({ holder: tx.world, sourceId: mail.causeId });
    const source = mail.sender.kind === 'owner' && mail.causeId && (mail.causeKind === 'correction' ||
      (mail.causeKind === undefined && tx.readRow({ domain: 'execution.finalEvidence', id: mail.causeId })?.value.kind === 'action'))
      ? correctionSource(tx, mail.causeId, recordId) : undefined;
    for (const delivery of deliveries) {
      if (wakeRoles.has(delivery.recipient.roleId)) {
        const queued = recordDelivery(tx, queuedDelivery(mail, delivery.recipient));
        rows.push(...queued.rows);
        events.push(...queued.events);
      }
      if (source && isDeepStrictEqual(source.round.role, delivery.recipient)) {
        rows.push(...correct(tx, mail, delivery, source, recordId).changes.rows);
        mail.causeKind = 'correction';
      }
    }
    return { ...decision, changes: { ...decision.changes, rows, events } };
  } };
}

// Here the world writer itself proves that takeOpen has never registered a send.
// Release precisely the original holds without fabricating a driver.openRejected report.
function withdrawReservation(tx: TransactionReader, receipt: InterruptReceipt): BudgetChanges {
  const intent = tx.readRow(intentRef(receipt.round.attemptId))?.value as MailIntent;
  const reservation = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value;
  const permit = reservation?.permit as D.RoundPermit | undefined;
  if (!permit || !isDeepStrictEqual(permit.binding.round, receipt.round)) throw new Error('Invalid unsent reservation');
  return releaseUnsentPermit(tx, permit, { interruptCommandId: receipt.commandId });
}

export const intervention: InterventionPort = { correct, recordDelivery, recordInterrupt, interrupt(tx, request) {
  const decision = interrupt(tx, request);
  if (decision.result.cancelState !== 'withdrawnBeforeSend' || tx.readRow(interruptRef(request.params.round.attemptId)))
    return decision;
  const release = withdrawReservation(tx, decision.result);
  const { round } = request.params;
  const intent = tx.readRow(intentRef(round.attemptId))!.value as MailIntent;
  const rows = [...decision.changes.rows, ...release.rows];
  const events = [...decision.changes.events, ...release.events];
  // The released attempt can never open. Its unread letters become eligible for a
  // fresh, budgeted wake in the same commit; preserve the latest mailbox watermark.
  for (const messageId of intent.messageIds) {
    const receiptRef = deliveryRef(messageId, round.role.roleId);
    const receiptStatus = tx.readRow(receiptRef)?.value.status;
    if (receiptStatus === 'consumed' || receiptStatus === 'received') continue;
    const ref = inputRef(receiptRef);
    const binding = tx.readRow(ref);
    if (binding?.value.attemptId !== round.attemptId) continue;
    rows.push(rowChange(ref.domain, ref.id, binding.version, { attemptId: null }));
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
    if (!mail) continue;
    const delivery = recordDelivery(tx, { ...queuedDelivery(mail, round.role), state: 'nextRound' });
    rows.push(...delivery.rows);
    events.push(...delivery.events);
  }
  const wake = mailWakeupRef(round.role);
  const occurrence = returnUnsentOccurrence(tx, intent);
  if (occurrence) rows.push(occurrence);
  const marker = tx.readRow(wake);
  if (intent.messageIds.length && marker?.value.status === 'inRound') rows.push(rowChange(wake.domain, wake.id, marker.version, { ...marker.value, status: 'pending' }));
  return { ...decision, changes: { rows, events } };
} };

export const interruptHandler: CommandHandler = { decide(tx, wire) {
  const request = wire as WorkRequest<'occupancy.interrupt'>;
  try {
    return { status: 'applied', ...intervention.interrupt(tx, request) };
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'WRITE_CONFLICT')) throw error;
    return { commandId: request.commandId, status: 'failed', error: { code: 'WRITE_CONFLICT',
      correlationId: request.commandId, location: 'params.round', retry: 'reconcileFirst' } };
  }
} };

function currentAttempt(tx: TransactionReader, round: RoundRef) {
  const current = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt | undefined;
  return current?.attemptId === round.attemptId && current.occupancyGeneration === round.occupancyGeneration &&
    current.sessionId === round.sessionId && isDeepStrictEqual(attempt?.binding.round, round) && !attempt?.terminalSourceId &&
    attempt?.state !== 'released' && attempt?.state !== 'terminated'
    ? attempt : undefined;
}

export const interventionMailSql = `SELECT m.value_json AS mail, d.value_json AS delivery, a.value_json AS assignment
  FROM current_rows d
  JOIN current_rows m ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
  LEFT JOIN current_rows a ON a.domain='assignments.assignment' AND a.id=m.value_json ->> '$.causeId'
    AND a.value_json ->> '$.origin.messageId'=m.id
  LEFT JOIN current_rows ms ON ms.domain='execution.mailSource' AND ms.id=m.id
  LEFT JOIN current_rows i ON i.domain='execution.mailInput' AND i.id=d.id
  JOIN current_rows e ON e.domain='conversations.roundDelivery' AND e.id=d.id
  WHERE d.domain='conversations.delivery'
    AND d.value_json ->> '$.recipient.roleId'=?
    AND d.value_json ->> '$.recipient.worldId'=?
    AND d.value_json ->> '$.recipient.deviceId'=?
    AND d.value_json ->> '$.recipient.instanceId'=?
    AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
    AND d.value_json ->> '$.status'='pending'
    AND ms.id IS NULL
    AND (a.id IS NULL OR (
      a.value_json ->> '$.offeredTo.roleId'=d.value_json ->> '$.recipient.roleId'
      AND a.value_json ->> '$.offeredTo.worldId'=d.value_json ->> '$.recipient.worldId'
      AND a.value_json ->> '$.offeredTo.deviceId'=d.value_json ->> '$.recipient.deviceId'
      AND a.value_json ->> '$.offeredTo.instanceId'=d.value_json ->> '$.recipient.instanceId'
    ))
    AND i.value_json ->> '$.attemptId' IS NULL AND e.value_json ->> '$.state'='queued'
  ORDER BY m.commit_sequence, m.id`;

// Called in the world writer. Hand the returned batch to the original live handle only after commit.
export function takeInterventionMail(db: DatabaseSync, tx: WriteTransaction, round: RoundRef, mode: 'inRound' | 'nextRound') {
  const attempt = currentAttempt(tx, round);
  if (!attempt || !['inRound', 'waitingOwner'].includes(attempt.state) || tx.readRow(interruptRef(round.attemptId))) return;
  const target = tx.readRow(vendorRef(round.attemptId))?.value as D.VendorRoundRef | undefined;
  if (mode === 'inRound' && !isDeepStrictEqual(target?.round, round)) return;
  const rows = db.prepare(interventionMailSql).all(
    round.role.roleId, round.role.worldId, round.role.deviceId, round.role.instanceId);
  const inputs: Pick<Message, 'messageId' | 'body' | 'sender' | 'conversationId' | 'attachments'>[] = [];
  const promptId = randomUUID();
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const owner = readExecutionScope(tx.world.worldId, attempt.binding);
  for (const row of rows) {
    const mail = JSON.parse(String(row.mail)) as Message;
    const delivery = JSON.parse(String(row.delivery)) as { messageId: string; memberVersion: number; recipient: RoleAddress };
    const assignment = typeof row.assignment === 'string' ? JSON.parse(row.assignment) : undefined;
    if (delivery.messageId !== mail.messageId || delivery.memberVersion !== mail.memberVersion ||
        !isDeepStrictEqual(delivery.recipient, round.role) || (assignment && !isDeepStrictEqual(assignment.offeredTo, round.role))) continue;
    const queued = queuedDelivery(mail, round.role);
    const selected = dispatchWorkspace(tx, round.role, mail, db, assignment);
    if (mode === 'nextRound' || (selected && !isDeepStrictEqual(selected, intent?.workspace)) ||
        !matchesMailGroup(tx, round.role, owner, mail, intent?.roleInput)) {
      tx.apply(recordDelivery(tx, { ...queued, state: 'nextRound' }));
    } else {
      tx.apply(recordDelivery(tx, { ...queued, round, state: 'dispatching' }));
      put(tx, inputRef(deliveryRef(mail.messageId, round.role.roleId)), { attemptId: round.attemptId, promptId });
      inputs.push({ messageId: mail.messageId, body: mail.body, sender: mail.sender, conversationId: mail.conversationId,
        ...(mail.attachments?.length && { attachments: mail.attachments }) });
    }
  }
  if (!inputs.length || !target) return;
  const messageIds: [string, ...string[]] = [inputs[0]!.messageId, ...inputs.slice(1).map(i => i.messageId)];
  const letters = Object.fromEntries(messageIds.map(id => [id, { state: 'dispatching' as const }]));
  const batch: Batch = {
    target, promptId, vendorRequestId: promptId,
    messageIds, letters,
  };
  put(tx, batchRef(promptId), batch);
  put(tx, attemptBatchRef(round.attemptId, promptId), { promptId });
  return { target, promptId, messageIds, inputs };
}

function boundBatchMessages(tx: TransactionReader, promptId: string) {
  const batch = tx.readRow(batchRef(promptId))?.value as Batch | undefined;
  if (!batch) throw new Error('Unknown input batch');
  const { round } = batch.target;
  const messageIds = batch.messageIds.filter(id => {
    const binding = tx.readRow(inputRef(deliveryRef(id, round.role.roleId)))?.value;
    return binding?.attemptId === round.attemptId && binding.promptId === promptId;
  });
  return { batch, round, messageIds };
}

export function mailNotSent(tx: WriteTransaction, promptId: string, sourceRef = promptId) {
  const { batch, round, messageIds } = boundBatchMessages(tx, promptId);
  if (batch.sendEvidence && batch.sendEvidence.state !== 'notSent') throw new Error('Conflicting mail send receipt');
  if (batch.vendorReply) return;
  const hasConfirmed = (batch.letters && Object.values(batch.letters).some(l => l.state === 'vendorAccepted' || l.state === 'consumed')) ||
    batch.messageIds.some(id => {
      const receiptStatus = tx.readRow(deliveryRef(id, round.role.roleId))?.value.status;
      const rd = tx.readRow(roundDeliveryRef(id, round.role))?.value as MessageDelivery | undefined;
      return receiptStatus === 'received' || receiptStatus === 'consumed' ||
        rd?.state === 'vendorAccepted' || rd?.state === 'consumed' || rd?.evidenceRef !== undefined;
    });
  if (hasConfirmed) throw new Error('Conflicting mail send receipt');
  const returned: string[] = [];
  for (const id of messageIds) {
    const delivery = returnUnsentDelivery(tx, id, round);
    if (!delivery) continue;
    tx.apply(delivery);
    returned.push(id);
  }
  if (returned.length) {
    const intent = tx.readRow(intentRef(round.attemptId))!.value as MailIntent;
    requeueUnsentMail(tx, { ...intent, messageIds: returned });
    if (returned.length === batch.messageIds.length) {
      const letters = Object.fromEntries(batch.messageIds.map(id => [id, { state: 'nextRound' as const }]));
      put(tx, batchRef(promptId), { ...batch, letters, sendEvidence: { state: 'notSent', sourceRef } });
    }
  }
}

export function mailUnconfirmed(tx: WriteTransaction, promptId: string, sourceRef?: string) {
  const { batch, round, messageIds } = boundBatchMessages(tx, promptId);
  const letters: Record<string, FrozenLetterState> = { ...batch.letters };
  for (const id of messageIds) {
    const mail = tx.readRow(roundDeliveryRef(id, round.role))?.value as MessageDelivery | undefined;
    if (!mail) continue;
    if (mail.state === 'dispatching' || mail.state === 'vendorAccepted' ||
        (mail.state === 'needsReconciliation' && sourceRef && !mail.evidenceRef)) {
      tx.apply(recordDelivery(tx, { ...mail, state: 'needsReconciliation', ...(sourceRef && { evidenceRef: sourceRef }) }));
    }
  }
  let changed = false;
  for (const id of batch.messageIds) {
    const prev = letters[id];
    if (prev?.state === 'consumed' || prev?.state === 'nextRound') continue;
    const nextRef = prev?.evidenceRef ?? sourceRef;
    const updated: FrozenLetterState = { state: 'needsReconciliation', ...(nextRef && { evidenceRef: nextRef }) };
    if (!isDeepStrictEqual(prev, updated)) {
      letters[id] = updated;
      changed = true;
    }
  }
  if (changed) put(tx, batchRef(promptId), { ...batch, letters });
}

function finishMailDelivery(db: DatabaseSync, tx: WriteTransaction, intent: MailIntent, released: boolean, terminal?: D.RoundTerminal) {
  const messages = new Set(intent.messageIds);
  const { round } = intent;
  const open = tx.readRow(openInputRef(round.attemptId))?.value as RoundBatch | undefined;
  const openLetters: Record<string, FrozenLetterState> = { ...open?.letters };
  let openChanged = false;
  for (const messageId of intent.messageIds) {
    const ref = deliveryRef(messageId, round.role.roleId);
    const binding = tx.readRow(inputRef(ref))?.value;
    const deliveryStatus = tx.readRow(ref)?.value.status;
    const frozen = openLetters[messageId];
    if (binding?.attemptId !== (released ? null : round.attemptId) ||
        deliveryStatus === 'consumed' || frozen?.state === 'consumed') continue;
    if (released && (deliveryStatus === 'received' || frozen?.state === 'vendorAccepted')) continue;
    const prior = tx.readRow(roundDeliveryRef(messageId, round.role))?.value as MessageDelivery | undefined;
    // markUnconfirmed already requeued this letter with its startup failure and retry deadline.
    if (released && prior?.state === 'queued' && prior.reasonCode) continue;
    if (released && prior?.round) {
      const change = returnUnsentDelivery(tx, messageId, round);
      if (change) tx.apply(change);
      continue;
    }
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
    if (!mail && !prior) continue;
    const delivery = prior ?? queuedDelivery(mail!, round.role);
    tx.apply(recordDelivery(tx, released ? { ...delivery, state: 'nextRound' } : { ...delivery, round, state: 'needsReconciliation' }));
    if (!released && open) {
      openLetters[messageId] = { state: 'needsReconciliation', ...(frozen?.evidenceRef && { evidenceRef: frozen.evidenceRef }) };
      openChanged = true;
    }
  }
  if (!released && open && openChanged) put(tx, openInputRef(round.attemptId), { ...open, letters: openLetters });
  if (released) return;
  const [lo, hi] = attemptBatchKeys(round.attemptId);
  for (const row of db.prepare(attemptBatchesSql).all(lo, hi)) {
    const [, promptId] = JSON.parse(String(row.id)) as [string, string];
    const batch = tx.readRow(batchRef(promptId))?.value as RoundBatch | undefined;
    if (batch && isDeepStrictEqual(batch.target?.round, round) && batch.sendEvidence?.state !== 'notSent') {
      mailUnconfirmed(tx, promptId);
      for (const id of batch.messageIds) messages.add(id);
    }
  }
  if (terminal) {
    const recorded = tx.readRow({ domain: 'execution.report', id: JSON.stringify([round.attemptId, terminal.header.requestId]) });
    finishDispatches(tx, terminal, messages, Number(recorded!.value.occurredAtMs));
  }
}

// The transport supplies its authenticated attempt even when the payload cannot be parsed.
export function recordRoundFailure(db: DatabaseSync, tx: WriteTransaction, send: Parameters<typeof markUnconfirmed>[1]) {
  const ref = attemptRef(send.attemptId);
  const prior = tx.readRow(ref)?.value;
  if (!prior || prior.terminalSourceId || prior.state === 'released' || prior.state === 'terminated') return;
  markUnconfirmed(tx, send);
  const intent = tx.readRow(intentRef(send.attemptId))!.value as MailIntent;
  finishMailDelivery(db, tx, intent, tx.readRow(ref)!.value.state === 'released');
}

// Use the capability selected by the caller. Keep the mailbox order in storage
// and put the owner's letters first in the frame actually handed to the host.
export function takeHarnessMail(db: DatabaseSync, tx: WriteTransaction, round: RoundRef,
  link: AuthenticatedRoundLink, mode: 'inRound' | 'nextRound'): ExecutionFrame | undefined {
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const session = currentProviderSession(tx, round.attemptId);
  if (!intent || !session || !currentRoundLink(tx, round.attemptId, link) ||
      !isDeepStrictEqual(session.tree, intent.tree) || !isDeepStrictEqual(link.peer, intent.execution) ||
      link.local.deviceId !== tx.world.deviceId || link.local.instanceId !== tx.world.instanceId) return;
  // Codex reports the session before turn/start supplies expectedTurnId. Taking
  // the letters now would freeze an unusable target and defer them to another round.
  if (mode === 'inRound' && intent.launchProfile?.account?.registration.driverId === 'codex' &&
      !tx.readRow(vendorRef(round.attemptId))?.value.vendorRoundId) return;
  const batch = takeInterventionMail(db, tx, round, mode);
  if (!batch) return;
  const stored = tx.readRow(batchRef(batch.promptId))!.value as Batch;
  const command = interventionInput(tx, intent, session, stored);
  const header = { protocolMajor: 1, requestId: batch.promptId, sender: link.local, receiver: link.peer,
    engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration };
  const parameterDigest = executionDigest(command);
  put(tx, batchRef(batch.promptId), { ...stored, issued: { session, header, parameterDigest } });
  return { kind: 'harness.execute', header, ...command, parameterDigest };
}

function interventionInput(tx: TransactionReader, intent: MailIntent, session: D.HostSession, batch: RoundBatch) {
  const inputs = batch.messageIds.map(id => {
    const mail = tx.readRow({ domain: 'conversations.message', id })?.value as Message | undefined;
    if (!mail) throw new InvalidDriverReport('Missing intervention mail input ' + id);
    const { messageId, body, conversationId, recipients, sender, causeId, causeKind, attachments } = mail;
    return { messageId, body, conversationId, recipients, sender, workspace: mail.workspace ?? intent.workspace,
      ...(causeId && { causeId }), ...(causeKind && { causeKind }), ...(attachments?.length && { attachments }) };
  }).sort((a, b) => Number(b.sender.kind === 'owner') - Number(a.sender.kind === 'owner'));
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value.permit as D.RoundPermit;
  return { session, target: batch.target!, permit, originalRequestId: batch.promptId!,
    intent: { kind: 'intervene', inputs: [inputs[0]!, ...inputs.slice(1)] } } satisfies Pick<ExecutionFrame, 'session' | 'target' | 'permit' | 'originalRequestId' | 'intent'>;
}

export function lookupIssuedIntervention(tx: TransactionReader, query: string | { requestId: string; resolveFormCredentials: true; credentialRef?: string },
  round: RoundRef, link: AuthenticatedRoundLink) {
  if (typeof query === 'string') return issuedIntervention(tx, query, round, link);
  if (query?.resolveFormCredentials !== true || typeof query.requestId !== 'string' ||
      (query.credentialRef !== undefined && typeof query.credentialRef !== 'string')) throw new InvalidDriverReport('Invalid form lookup');
  return resolveIssuedForm(tx, query.requestId, round, link, query.credentialRef);
}

// The encoder looks up its authority by ID on the authenticated writer.
export function issuedIntervention(tx: TransactionReader, id: string, round: RoundRef, link: AuthenticatedRoundLink) {
  const stop = issuedSubagentStop(tx, id, round, link);
  if (stop) return stop;
  const batch = tx.readRow(batchRef(id))?.value as Batch | undefined;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  if (!batch && intent && currentRoundLink(tx, round.attemptId, link)) {
    const permission = issuedPermission(tx, id, round, link);
    if (permission) return permission;
    if (!currentAttempt(tx, round)) return;
    const cancel = tx.readRow(cancelSendRef(round.attemptId))?.value as D.InterruptRound | undefined;
    const session = currentProviderSession(tx, round.attemptId);
    if (session && cancel?.header.requestId === id && cancel.header.connectionGeneration === link.connectionGeneration &&
        cancel.header.engineLaunchId === link.engineLaunchId) return interruptFrame(tx, intent, session, cancel);
  }
  if (!batch?.issued || !intent || !isDeepStrictEqual(batch.target.round, round) || !currentRoundLink(tx, round.attemptId, link) ||
      !isDeepStrictEqual(batch.issued.session, currentProviderSession(tx, round.attemptId)) ||
      batch.issued.header.connectionGeneration !== link.connectionGeneration || batch.issued.header.engineLaunchId !== link.engineLaunchId ||
      batch.sendEvidence || batch.vendorReply ||
      Object.values(batch.letters ?? {}).some(letter => letter.state !== 'dispatching'))
    throw new InvalidDriverReport('No issued intervention on this connection');
  return { ...interventionInput(tx, intent, batch.issued.session, batch), ...batch.issued };
}

function needsMailReconciliation(tx: TransactionReader, attemptId: string) {
  const attempt = tx.readRow(attemptRef(attemptId))?.value;
  return Boolean(attempt?.terminalSourceId) || attempt?.state === 'terminated' || attempt?.state === 'needsReconciliation';
}

export function recordMailSend(tx: WriteTransaction, frame: ExecutionFrame, evidence: SendEvidence) {
  const { batch, round, messageIds } = boundBatchMessages(tx, frame.header.requestId);
  if (frame.intent.kind !== 'intervene' || frame.originalRequestId !== batch.promptId ||
      !isDeepStrictEqual(batch.issued?.header, frame.header) || !isDeepStrictEqual(batch.issued?.session, frame.session) ||
      batch.issued?.parameterDigest !== frame.parameterDigest || frame.parameterDigest !== executionDigest({ ...frame, intent: frame.intent }) ||
      !isDeepStrictEqual(batch.target, frame.target) || !isDeepStrictEqual(round, frame.permit.binding.round))
    throw new Error('Wrong mail send receipt');
  if (evidence.state === 'notSent') return mailNotSent(tx, batch.promptId, evidence.sourceRef);
  if (batch.sendEvidence?.state === 'notSent') throw new Error('Conflicting mail send receipt');
  const letters: Record<string, FrozenLetterState> = { ...batch.letters };
  if (evidence.state === 'vendorAccepted') {
    const ended = needsMailReconciliation(tx, round.attemptId) || Boolean(batch.vendorReply);
    const nextState = ended ? 'needsReconciliation' : 'vendorAccepted';
    for (const id of messageIds) {
      const ref = deliveryRef(id, round.role.roleId);
      const receipt = tx.readRow(ref)?.value;
      if (receipt?.status === 'pending') put(tx, ref, { ...receipt, status: 'received', commitSequence: tx.commitSequence });
      const mail = tx.readRow(roundDeliveryRef(id, round.role))?.value as MessageDelivery | undefined;
      if (mail && mail.state !== 'consumed') {
        tx.apply(recordDelivery(tx, { ...mail, state: nextState, evidenceRef: mail.evidenceRef ?? letters[id]?.evidenceRef ?? evidence.sourceRef }));
      }
      if (letters[id]?.state !== 'consumed') {
        letters[id] = { state: nextState, evidenceRef: letters[id]?.evidenceRef ?? evidence.sourceRef };
      }
    }
    for (const id of batch.messageIds) {
      if (letters[id]?.state === 'consumed') continue;
      if (!letters[id] || letters[id].state === 'dispatching' || letters[id].state === 'vendorAccepted' || letters[id].state === 'needsReconciliation') {
        letters[id] = { state: nextState, evidenceRef: letters[id]?.evidenceRef ?? evidence.sourceRef };
      }
    }
  }
  const updatedSendEvidence = batch.sendEvidence?.state !== 'vendorAccepted' && !isDeepStrictEqual(batch.sendEvidence, evidence);
  const updatedLetters = evidence.state === 'vendorAccepted' && !isDeepStrictEqual(batch.letters, letters);
  if (updatedSendEvidence || updatedLetters) {
    put(tx, batchRef(batch.promptId), {
      ...batch,
      ...(Object.keys(letters).length && { letters }),
      ...(updatedSendEvidence && {
        sendEvidence: evidence,
        ...(batch.sendEvidence?.state === 'possiblySent' && evidence.state === 'vendorAccepted' && { hostReceipt: batch.sendEvidence }),
      }),
    });
  }
}

export function takeInterrupt(tx: WriteTransaction, round: RoundRef, link: AuthenticatedRoundLink): D.InterruptRound | undefined {
  const attempt = currentAttempt(tx, round);
  const receipt = tx.readRow(interruptRef(round.attemptId))?.value as InterruptReceipt | undefined;
  const ready = tx.readRow(readyRef(round.attemptId))?.value.target as D.VendorRoundRef | undefined;
  const target = tx.readRow(vendorRef(round.attemptId))?.value as D.VendorRoundRef | undefined;
  if (!attempt || receipt?.cancelState !== 'awaitingReady' || receipt.terminal || !ready || !target || !sameVendorRound(ready, target)) return;
  if (!isDeepStrictEqual(attempt.binding.execution, link.peer) || link.local.deviceId !== tx.world.deviceId ||
      link.local.instanceId !== tx.world.instanceId) throw new Error('Wrong interrupt connection');
  const command: D.InterruptRound = { kind: 'driver.interrupt', target, header: { protocolMajor: 1, sender: link.local,
    receiver: link.peer, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration, requestId: receipt.commandId } };
  put(tx, cancelSendRef(round.attemptId), command);
  tx.apply(recordInterrupt(tx, { ...receipt, cancelState: 'sent' }));
  return command;
}

export function takeHarnessInterrupt(tx: WriteTransaction, round: RoundRef, link: AuthenticatedRoundLink): ExecutionFrame | undefined {
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const session = currentProviderSession(tx, round.attemptId);
  if (!intent || !session || !currentRoundLink(tx, round.attemptId, link) || !isDeepStrictEqual(session.tree, intent.tree)) return;
  const cancel = takeInterrupt(tx, round, link);
  if (!cancel) return;
  return interruptFrame(tx, intent, session, cancel);
}

function interruptFrame(tx: TransactionReader, intent: MailIntent, session: D.HostSession, cancel: D.InterruptRound): ExecutionFrame {
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value.permit as D.RoundPermit;
  const command = { session, target: cancel.target, permit, originalRequestId: intent.intentId, intent: { kind: 'interrupt' as const } };
  return { kind: 'harness.execute', header: cancel.header, ...command, parameterDigest: executionDigest(command) };
}

export function interruptUnconfirmed(tx: WriteTransaction, command: D.InterruptRound | ExecutionFrame) {
  const id = command.target.round.attemptId;
  const sent = tx.readRow(cancelSendRef(id))?.value;
  const original = command.kind === 'harness.execute' && command.intent.kind === 'interrupt'
    ? { kind: 'driver.interrupt', header: command.header, target: command.target } : command;
  if (!isDeepStrictEqual(sent, original)) throw new Error('Unknown interrupt request');
  const receipt = tx.readRow(interruptRef(id))!.value as InterruptReceipt;
  if (receipt.cancelState === 'sent' && !receipt.treeControl) tx.apply(recordInterrupt(tx, { ...receipt, cancelState: 'unconfirmed' }));
}

const validTreeControl = getValidator('#/definitions/TreeControlEvidence');

export function recordTreeControl(tx: WriteTransaction, evidence: TreeControlEvidence) {
  if (!validTreeControl(evidence)) throw new Error('Invalid tree control evidence');
  const { round, tree, header } = evidence.receipt;
  const prior = tx.readRow(interruptRef(round.attemptId))?.value as InterruptReceipt | undefined;
  const sent = tx.readRow(cancelSendRef(round.attemptId))?.value as D.InterruptRound | undefined;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt | undefined;
  if (!prior || !sent || prior.commandId !== header.requestId || sent.header.requestId !== header.requestId ||
      !isDeepStrictEqual(prior.round, round) || !isDeepStrictEqual(sent.target.round, round) ||
      !isDeepStrictEqual(attempt?.tree, tree) || !isDeepStrictEqual(evidence.awaitingVendor.round, round) ||
      !isDeepStrictEqual(header.sender, sent.header.receiver) || !isDeepStrictEqual(header.receiver, sent.header.sender))
    throw new Error('Tree control receipt differs from the original interrupt');
  const treeControl = { ...evidence, receipt: { ...evidence.receipt, persisted: true } };
  if (prior.treeControl && !isDeepStrictEqual({ ...prior.treeControl, commitMs: undefined }, { ...treeControl, commitMs: undefined }))
    throw new Error('Conflicting tree control evidence');
  tx.apply(recordInterrupt(tx, { ...prior, treeControl: { ...prior.treeControl, ...treeControl },
    cancelState: treeControl.receipt.outcome === 'unconfirmed' && prior.cancelState === 'sent' ? 'unconfirmed' : prior.cancelState }));
}

// The supervisor usually measures the writer's commit. If it lost that acknowledgement,
// this writer already has the OS evidence and can commit it without repeating the interrupt.
export function finishTreeControl(evidence: TreeControlEvidence, persist: (entry: TreeControlEvidence) => void) {
  if (evidence.commitMs === undefined) {
    const started = performance.now();
    persist(evidence);
    evidence = { ...evidence, receipt: { ...evidence.receipt, persisted: true }, commitMs: performance.now() - started };
  }
  persist(evidence);
  return evidence;
}

// take resolves after the one-use writer claim commits. A lost transport reply
// leaves that same claim available for reconciliation, never for another send.
export async function dispatchIntervention<T extends D.InterruptRound | ExecutionFrame | NonNullable<ReturnType<typeof takeInterventionMail>>>(
  take: () => Promise<T | undefined>, send: (command: T) => Promise<void>, unconfirmed: (command: T) => Promise<void>,
) {
  const command = await take();
  if (!command) return;
  try { await send(command); }
  catch (error) { await unconfirmed(command); throw error; }
}

const validDriver = driverValidator();

// The CLI echoes its request ID without a round. Resolve the one-use world send,
// even when the host is already reading output for a later round on this tree.
export function ingestControlResponse(db: DatabaseSync, tx: WriteTransaction, budget: Parameters<typeof ingestReport>[2],
  link: AuthenticatedRoundLink, tree: D.TreeRef, dispatchId: string, response: D.ControlResponse): D.ReportACK {
  const intent = tx.readRow(intentRef(dispatchId))?.value as MailIntent | undefined;
  const { header, vendorRequestId, sourceSequence } = response;
  if (!validDriver(response) || checkInboundHeader(link, header) || !intent ||
      !isDeepStrictEqual(intent.tree, tree) || !isDeepStrictEqual(intent.execution, link.peer))
    throw new Error('Control response outside the authenticated tree');
  const id = tx.readRow(interruptCommandRef(intent.round.role, vendorRequestId))?.value.attemptId;
  const sent = typeof id === 'string' ? tx.readRow(cancelSendRef(id))?.value as D.InterruptRound | undefined : undefined;
  if (sent?.header.requestId === vendorRequestId && sent.target.vendorSessionId === response.vendorSessionId &&
      sent.target.vendorConnectionGeneration === response.vendorConnectionGeneration &&
      isDeepStrictEqual(tx.readRow(attemptRef(sent.target.round.attemptId))?.value.tree, tree)) {
    return ingestInterventionReport(db, tx, budget, link, tree, {
      kind: 'driver.vendorReply', header, target: sent.target, vendorRequestId, outcome: response.subtype === 'success' ? 'acknowledged' : 'rejected',
      sourceRef: JSON.stringify([tree.launchId, 'rawOutput', sourceSequence, vendorRequestId]),
    });
  }
  // SDK initialization and MCP configuration also have ordinary control responses.
  return { kind: 'driver.reportAck', header: { ...header, sender: link.local, receiver: link.peer }, commitSequence: tx.commitSequence };
}

// Extends Task-12's ingest on the same world transaction. Its open inputs keep their
// original intent; later inputs have a separately committed prompt UUID and message set.
export function ingestInterventionReport(...args: Parameters<typeof ingestReport>): D.ReportACK {
  const [db, tx, , , , report] = args;
  // Validate the frame before reading its target; the transport attributes a malformed
  // report to its authenticated dispatch, never to an ID inside the malformed payload.
  if (!validDriver(report)) throw new InvalidDriverReport('Invalid driver report');
  const input = report.kind === 'driver.accepted' || report.kind === 'driver.consumed' ? report : undefined;
  const id = 'target' in report ? report.target.round.attemptId : report.attemptId;
  const reportRef = { domain: 'execution.report', id: JSON.stringify([id, report.header.requestId]) };
  const previous = tx.readRow(reportRef);
  const ack = ingestReport(...args);
  if (previous) return ack;
  if (input) {
    const ended = needsMailReconciliation(tx, id);
    const batch = tx.readRow(batchRef(input.vendorRequestId))?.value as RoundBatch | undefined;
    const open = !batch ? tx.readRow(openInputRef(id))?.value as RoundBatch | undefined : undefined;
    const record = batch ?? open;
    const reconcile = ended || Boolean(record?.vendorReply);
    const state = input.kind === 'driver.consumed' ? 'consumed' : reconcile ? 'needsReconciliation' : 'vendorAccepted';
    for (const messageId of new Set(input.messageIds)) {
      const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
      const delivery = tx.readRow(deliveryRef(messageId, input.target.round.role.roleId));
      if (!mail || !delivery) continue;
      const live = tx.readRow(roundDeliveryRef(messageId, input.target.round.role))?.value as MessageDelivery | undefined;
      const frozen = record?.letters?.[messageId];
      tx.apply(recordDelivery(tx, { ...queuedDelivery(mail, input.target.round.role), round: input.target.round,
        state, evidenceRef: input.kind === 'driver.consumed' ? input.evidenceRef : live?.evidenceRef ?? frozen?.evidenceRef ?? input.evidenceRef }));
    }
  }
  const receipt = tx.readRow(interruptRef(id))?.value as InterruptReceipt | undefined;
  if (report.kind === 'driver.openRejected' && receipt?.cancelState === 'awaitingReady') {
    tx.apply(recordInterrupt(tx, { ...receipt, cancelState: 'withdrawnBeforeSend', replyRef: reportRef.id }));
  }
  if (report.kind === 'driver.cancelReady') put(tx, readyRef(id), { target: report.target, evidenceRef: report.evidenceRef });
  if (report.kind === 'driver.vendorReply' && receipt) {
    const sent = tx.readRow(cancelSendRef(id))?.value as D.InterruptRound | undefined;
    if (sent?.header.requestId === report.vendorRequestId && sameVendorRound(sent.target, report.target) &&
        receipt.cancelState !== 'vendorAcknowledged') {
      tx.apply(recordInterrupt(tx, { ...receipt, cancelState: report.outcome === 'acknowledged' ? 'vendorAcknowledged' : 'unconfirmed',
        replyRef: report.outcome === 'acknowledged' ? report.sourceRef : receipt.replyRef ?? report.sourceRef }));
    }
  }
  if (report.kind === 'driver.vendorReply' && report.outcome !== 'acknowledged') {
    const batch = tx.readRow(batchRef(report.vendorRequestId))?.value as Batch | undefined;
    if (batch && sameVendorRound(batch.target, report.target)) {
      put(tx, batchRef(batch.promptId), { ...batch, vendorReply: { outcome: report.outcome, sourceRef: report.sourceRef } });
      mailUnconfirmed(tx, batch.promptId, report.sourceRef);
    }
  }
  if (report.kind === 'driver.terminal' || report.kind === 'driver.openRejected') {
    if (receipt && report.kind === 'driver.terminal') tx.apply(recordInterrupt(tx, { ...receipt, terminal: { state: report.state, sourceRef: report.sourceRef,
      ...(report.error && { error: report.error }) } }));
    const intent = tx.readRow(intentRef(id))!.value as MailIntent;
    finishMailDelivery(db, tx, intent, report.kind === 'driver.openRejected', report.kind === 'driver.terminal' ? report : undefined);
  }
  return ack;
}

export const interventionAssembly: EngineAssembly = {
  groups: [{ operations: { ...operations, 'occupancy.interruptStatus': harnessOperations['occupancy.interruptStatus'],
      'actions.reconcile': harnessOperations['actions.reconcile'] },
    validate: request => getValidator()(request) || harnessValidator()(request) }],
  readers: {
    async *'occupancy.interruptStatus'(wire, context) {
      const request = wire as WorkRequest<'occupancy.interruptStatus'>;
      const lookup = request.params as InterruptStatusLookup;
      const key = lookup.commandId !== undefined && interruptCommandRef(request.target, lookup.commandId);
      const snapshot = await context.world(request.target.worldId).read({ domains: key ? [key.domain, 'occupancy.interrupt'] : ['occupancy.interrupt'] });
      const id = key ? snapshot.rows.find(r => r.ref.domain === key.domain && r.ref.id === key.id)?.row.value.attemptId : lookup.attemptId;
      const receipt = snapshot.rows.find(r => r.ref.domain === 'occupancy.interrupt' && r.ref.id === id)?.row.value as InterruptReceipt | undefined;
      if (!receipt || !isDeepStrictEqual(receipt.round.role, request.target)) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      yield receipt;
    },
  },
};
