import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type Message, type RoleAddress, type SentMessage } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import type { Correction, DeliveryStatus, InterruptReceipt, MessageDelivery, TreeControlEvidence } from '@rawdesk/contracts/intervention';
import { operations } from '@rawdesk/contracts/intervention/operations';
import { getValidator } from '@rawdesk/contracts/intervention/validate';
import type { OriginalSource, RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import { rowChange, type BudgetChanges } from '@rawdesk/budget/limits';
import { releaseUnsentPermit } from '@rawdesk/budget/reserve';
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
import { ingestReport } from './ingest.js';
import { advanceMailPosition, attemptRef, deliveryRef, dispatchWorkspace, mailScope, inputRef, intentRef, put, requeueUnsentMail, type MailIntent } from './wake.js';

const vendorRef = (id: string) => ({ domain: 'execution.vendorRound', id });
const readyRef = (id: string) => ({ domain: 'execution.cancelReady', id });
const cancelSendRef = (id: string) => ({ domain: 'execution.cancelSend', id });
const batchRef = (promptId: string) => ({ domain: 'execution.mailBatch', id: promptId });
type Batch = { target: D.VendorRoundRef; promptId: ReturnType<typeof randomUUID>; messageIds: [string, ...string[]] };

// Decorate the ordinary mailbox handler; assignment and owner letters still have one source of text.
export function interventionMailHandler(send: CommandHandler): CommandHandler {
  return { ...send, decide(tx, request, caller) {
    const decision = send.decide(tx, request, caller);
    if (!('changes' in decision)) return decision;
    const { deliveries, messageId } = decision.result as SentMessage;
    const mail = decision.changes.rows?.find(r => r.ref.domain === 'conversations.message' && r.ref.id === messageId)?.next.value as Message;
    const rows = [...decision.changes.rows ?? []];
    const events = [...decision.changes.events ?? []];
    const recordId = mail.causeId && originalId({ holder: tx.company, sourceId: mail.causeId });
    const source = mail.sender.kind === 'owner' && mail.causeId && (mail.causeKind === 'correction' ||
      (mail.causeKind === undefined && tx.readRow({ domain: 'execution.finalEvidence', id: mail.causeId })?.value.kind === 'action'))
      ? correctionSource(tx, mail.causeId, recordId) : undefined;
    // Only the mailbox's direct/mentioned recipients get an active push. The others
    // keep the ordinary readable delivery, including its correction reference.
    const wakeRoles = new Set(rows.filter(r => r.ref.domain === 'wakeups.mail' && r.next.value.messageId === messageId)
      .map(r => r.ref.id));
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

// Here the company writer itself proves that takeOpen has never registered a send.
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
    const ref = inputRef(deliveryRef(messageId, round.role.roleId));
    const binding = tx.readRow(ref);
    if (binding?.value.attemptId !== round.attemptId) continue;
    rows.push(rowChange(ref.domain, ref.id, binding.version, { attemptId: null }));
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })!.value as Message;
    const delivery = recordDelivery(tx, { ...queuedDelivery(mail, round.role), state: 'nextRound' });
    rows.push(...delivery.rows);
    events.push(...delivery.events);
  }
  const wake = mailWakeupRef(round.role);
  const marker = tx.readRow(wake)!;
  if (marker.value.status !== 'pending') rows.push(rowChange(wake.domain, wake.id, marker.version, { ...marker.value, status: 'pending' }));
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
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt<'wire'> | undefined;
  return current?.attemptId === round.attemptId && current.occupancyGeneration === round.occupancyGeneration &&
    current.sessionId === round.sessionId && isDeepStrictEqual(attempt?.binding.round, round) && !attempt?.terminalSourceId
    ? attempt : undefined;
}

// Called in the company writer. Hand the returned batch to the original live handle only after commit.
export function takeInterventionMail(db: DatabaseSync, tx: WriteTransaction, round: RoundRef, mode: 'inRound' | 'nextRound') {
  const attempt = currentAttempt(tx, round);
  if (!attempt || !['inRound', 'waitingOwner'].includes(attempt.state) || tx.readRow(interruptRef(round.attemptId))) return;
  const target = tx.readRow(vendorRef(round.attemptId))?.value as D.VendorRoundRef | undefined;
  if (mode === 'inRound' && !isDeepStrictEqual(target?.round, round)) return;
  const rows = db.prepare(`SELECT m.value_json AS mail FROM current_rows m JOIN current_rows d
    ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
    LEFT JOIN current_rows i ON i.domain='execution.mailInput' AND i.id=d.id
    JOIN current_rows e ON e.domain='conversations.roundDelivery' AND e.id=d.id
    WHERE m.domain='conversations.message' AND d.value_json ->> '$.status'='pending'
      AND i.value_json ->> '$.attemptId' IS NULL AND e.value_json ->> '$.state'='queued'
    ORDER BY m.commit_sequence, m.id`).all(round.role.roleId);
  const inputs: Pick<Message, 'messageId' | 'body' | 'sender' | 'conversationId'>[] = [];
  const promptId = randomUUID();
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const owner = intent?.scope ?? readExecutionScope(tx.company.companyId, attempt.binding);
  for (const row of rows) {
    const mail = JSON.parse(String(row.mail)) as Message<'wire'>;
    const queued = queuedDelivery(mail, round.role);
    const selected = dispatchWorkspace(tx, round.role, mail, db);
    if (mode === 'nextRound' || (selected && !isDeepStrictEqual(selected, intent?.workspace)) ||
        !isDeepStrictEqual(mailScope(tx, round.role, mail, owner), owner)) {
      tx.apply(recordDelivery(tx, { ...queued, state: 'nextRound' }));
    } else {
      tx.apply(recordDelivery(tx, { ...queued, round, state: 'dispatching' }));
      put(tx, inputRef(deliveryRef(mail.messageId, round.role.roleId)), { attemptId: round.attemptId, promptId });
      inputs.push({ messageId: mail.messageId, body: mail.body, sender: mail.sender, conversationId: mail.conversationId });
    }
  }
  if (!inputs.length || !target) return;
  const messageIds: [string, ...string[]] = [inputs[0]!.messageId, ...inputs.slice(1).map(i => i.messageId)];
  const batch: Batch = { target, promptId, messageIds };
  put(tx, batchRef(promptId), batch);
  return { ...batch, inputs };
}

function boundBatchMessages(tx: TransactionReader, promptId: string) {
  const batch = tx.readRow(batchRef(promptId))?.value as Batch | undefined;
  if (!batch) throw new Error('Unknown input batch');
  const { round } = batch.target;
  const messageIds = batch.messageIds.filter(id => {
    const binding = tx.readRow(inputRef(deliveryRef(id, round.role.roleId)))?.value;
    return binding?.attemptId === round.attemptId && binding.promptId === promptId;
  });
  return { round, messageIds };
}

export function mailNotSent(tx: WriteTransaction, promptId: string) {
  const { round, messageIds } = boundBatchMessages(tx, promptId);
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
  }
}

export function mailUnconfirmed(tx: WriteTransaction, promptId: string) {
  const { round, messageIds } = boundBatchMessages(tx, promptId);
  for (const id of messageIds) {
    const mail = tx.readRow(roundDeliveryRef(id, round.role))!.value as MessageDelivery;
    if (mail.state === 'dispatching' || mail.state === 'vendorAccepted')
      tx.apply(recordDelivery(tx, { ...mail, state: 'needsReconciliation' }));
  }
}

export function takeInterrupt(tx: WriteTransaction, round: RoundRef, link: AuthenticatedRoundLink): D.InterruptRound | undefined {
  const attempt = currentAttempt(tx, round);
  const receipt = tx.readRow(interruptRef(round.attemptId))?.value as InterruptReceipt | undefined;
  const target = tx.readRow(readyRef(round.attemptId))?.value.target as D.VendorRoundRef | undefined;
  if (!attempt || receipt?.cancelState !== 'awaitingReady' || receipt.terminal || !target ||
      !isDeepStrictEqual(target, tx.readRow(vendorRef(round.attemptId))?.value)) return;
  if (!isDeepStrictEqual(attempt.binding.execution, link.peer) || link.local.deviceId !== tx.company.deviceId ||
      link.local.instanceId !== tx.company.instanceId) throw new Error('Wrong interrupt connection');
  const command: D.InterruptRound = { kind: 'driver.interrupt', target, header: { protocolMajor: 1, sender: link.local,
    receiver: link.peer, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration, requestId: receipt.commandId } };
  put(tx, cancelSendRef(round.attemptId), command);
  tx.apply(recordInterrupt(tx, { ...receipt, cancelState: 'sent' }));
  return command;
}

export function interruptUnconfirmed(tx: WriteTransaction, command: D.InterruptRound) {
  const id = command.target.round.attemptId;
  if (!isDeepStrictEqual(tx.readRow(cancelSendRef(id))?.value, command)) throw new Error('Unknown interrupt request');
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
export async function dispatchIntervention<T extends D.InterruptRound | NonNullable<ReturnType<typeof takeInterventionMail>>>(
  take: () => Promise<T | undefined>, send: (command: T) => Promise<void>, unconfirmed: (command: T) => Promise<void>,
) {
  const command = await take();
  if (!command) return;
  try { await send(command); }
  catch (error) { await unconfirmed(command); throw error; }
}

const validDriver = driverValidator();

// The CLI echoes its request ID without a round. Resolve the one-use company send,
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

// Extends Task-12's ingest on the same company transaction. Its open inputs keep their
// original intent; later inputs have a separately committed prompt UUID and message set.
export function ingestInterventionReport(...args: Parameters<typeof ingestReport>): D.ReportACK {
  const [db, tx, , link, tree, report] = args;
  const input = report.kind === 'driver.accepted' || report.kind === 'driver.consumed' ? report : undefined;
  const batch = input && tx.readRow(batchRef(input.vendorRequestId))?.value as Batch | undefined;
  const id = 'target' in report ? report.target.round.attemptId : report.attemptId;
  const reportRef = { domain: 'execution.report', id: JSON.stringify([id, report.header.requestId]) };
  const previous = tx.readRow(reportRef);
  let ack: D.ReportACK;
  if (input && batch) {
    const { header, ...fact } = input;
    const intent = tx.readRow(intentRef(id))?.value as MailIntent;
    if (!validDriver(input) || checkInboundHeader(link, header) || link.local.deviceId !== tx.company.deviceId ||
        link.local.instanceId !== tx.company.instanceId || !isDeepStrictEqual(link.peer, intent?.execution) ||
        !isDeepStrictEqual(tree, intent.tree) || !isDeepStrictEqual(input.target, batch.target) ||
        !input.messageIds.every(messageId => batch.messageIds.includes(messageId))) throw new Error('Wrong in-round input report');
    ack = { kind: 'driver.reportAck', header: { ...header, sender: link.local, receiver: link.peer },
      commitSequence: previous ? Number(previous.value.commitSequence) : tx.commitSequence };
    if (previous) {
      if (!isDeepStrictEqual(previous.value.fact, fact)) throw new Error('Conflicting replayed input report');
      return ack;
    }
    for (const messageId of new Set(input.messageIds)) {
      const ref = deliveryRef(messageId, input.target.round.role.roleId);
      const binding = tx.readRow(inputRef(ref))?.value;
      if (binding?.attemptId !== id || binding.promptId !== batch.promptId) throw new Error('Input belongs to another send');
      const delivery = tx.readRow(ref)!.value;
      const status = input.kind === 'driver.consumed' ? 'consumed' : 'received';
      if (delivery.status !== 'consumed' && delivery.status !== status)
        put(tx, ref, { ...delivery, status, commitSequence: tx.commitSequence });
    }
    if (input.kind === 'driver.consumed') advanceMailPosition(db, tx, input.target.round.role);
    put(tx, reportRef, { fact, occurredAtMs: args[6] ?? Date.now(), commitSequence: tx.commitSequence });
  } else {
    ack = ingestReport(...args);
    if (previous) return ack;
  }
  if (input) {
    const ended = Boolean(tx.readRow(attemptRef(id))?.value.terminalSourceId);
    const state = input.kind === 'driver.consumed' ? 'consumed' : ended ? 'needsReconciliation' : 'vendorAccepted';
    for (const messageId of new Set(input.messageIds)) {
      const mail = tx.readRow({ domain: 'conversations.message', id: messageId })!.value as Message;
      tx.apply(recordDelivery(tx, { ...queuedDelivery(mail, input.target.round.role), round: input.target.round,
        state, evidenceRef: input.evidenceRef }));
    }
  }
  const receipt = tx.readRow(interruptRef(id))?.value as InterruptReceipt | undefined;
  if (report.kind === 'driver.openRejected' && receipt?.cancelState === 'awaitingReady') {
    tx.apply(recordInterrupt(tx, { ...receipt, cancelState: 'withdrawnBeforeSend', replyRef: reportRef.id }));
  }
  if (report.kind === 'driver.cancelReady') put(tx, readyRef(id), { target: report.target, evidenceRef: report.evidenceRef });
  if (report.kind === 'driver.vendorReply' && receipt) {
    const sent = tx.readRow(cancelSendRef(id))?.value as D.InterruptRound | undefined;
    if (sent?.header.requestId === report.vendorRequestId && isDeepStrictEqual(sent.target, report.target) &&
        receipt.cancelState !== 'vendorAcknowledged') {
      tx.apply(recordInterrupt(tx, { ...receipt, cancelState: report.outcome === 'acknowledged' ? 'vendorAcknowledged' : 'unconfirmed',
        ...(report.outcome === 'acknowledged' && { replyRef: report.sourceRef }) }));
    }
  }
  if (report.kind === 'driver.terminal') {
    if (receipt) tx.apply(recordInterrupt(tx, { ...receipt, terminal: { state: report.state, sourceRef: report.sourceRef,
      ...(report.error && { error: report.error }) } }));
    const batches = db.prepare(`SELECT DISTINCT value_json ->> '$.promptId' AS promptId FROM current_rows
      WHERE domain='execution.mailInput' AND value_json ->> '$.attemptId'=? AND value_json ->> '$.promptId' IS NOT NULL`).all(id);
    for (const row of batches) mailUnconfirmed(tx, String(row.promptId));
  }
  return ack;
}

export const interventionAssembly: EngineAssembly = {
  groups: [{ operations, validate: getValidator() }],
  readers: {
    async *'conversation.deliveryStatus'(wire, context) {
      const request = wire as WorkRequest<'conversation.deliveryStatus'>;
      const snapshot = await context.company(request.target.companyId).read({
        deliveryStatus: { role: request.target, lookup: request.params },
      });
      const messages: MessageDelivery[] = [];
      const corrections: Correction[] = [];
      for (const { ref, row } of snapshot.rows) {
        if (ref.domain === 'conversations.message') messages.push(queuedDelivery(row.value as Message, request.target));
        else if (ref.domain === 'conversations.roundDelivery') messages.push(row.value as MessageDelivery);
        else if (ref.domain === 'conversations.correction') corrections.push(row.value as Correction);
      }
      yield { messages, corrections, position: { snapshotId: randomUUID(), target: request.target,
        filter: request.params, watermark: snapshot.watermark, complete: true, connectionGeneration: 1 } } satisfies DeliveryStatus;
    },
    async *'occupancy.interruptStatus'(wire, context) {
      const request = wire as WorkRequest<'occupancy.interruptStatus'>;
      const key = interruptCommandRef(request.target, request.params.commandId);
      const snapshot = await context.company(request.target.companyId).read({ domains: [key.domain, 'occupancy.interrupt'] });
      const id = snapshot.rows.find(r => r.ref.domain === key.domain && r.ref.id === key.id)?.row.value.attemptId;
      const receipt = snapshot.rows.find(r => r.ref.domain === 'occupancy.interrupt' && r.ref.id === id)?.row.value as InterruptReceipt | undefined;
      if (!receipt || !isDeepStrictEqual(receipt.round.role, request.target)) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      yield receipt;
    },
  },
};
