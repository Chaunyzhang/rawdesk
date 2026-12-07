import { sameInstance } from '@rawdesk/contracts/devices';
import { launchRef } from './peer-placement.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type Message } from '@rawdesk/contracts/base';
import type { ControlResponse, DriverCheckpoint, OpenRound, RoundPermit, VendorRoundRef } from '@rawdesk/contracts/driver';
import { commandForPeer, openRoundDigest, type OccurrenceInput, type OpenRound as HarnessOpen } from '@rawdesk/contracts/harness';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { getValidator as treeValidator } from '@rawdesk/contracts/tree/validate';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type BudgetPort, type DriverReport } from '@rawdesk/command-runtime/round-ports';
import { injectCredentials, type AuthenticatedExecution } from '@rawdesk/privacy/injection';
import { releaseUnsentAttempt } from '@rawdesk/occupancy/attempt';
import { detailsRef, organizationName } from '@rawdesk/owner-inbox/system-messages';
import { record } from '@rawdesk/owner-inbox/item';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import { InvalidDriverReport, invalidReportItemId } from './ingest.js';
import { rememberProviderHost } from './provider-requests.js';
import { attemptRef, intentRef, put, reconnectRef, requeueUnsentMail, type MailIntent, type WakeRequest } from './wake.js';

export function consumeOpenPermit(tx: WriteTransaction, budget: BudgetPort, permit: RoundPermit<'wire'>) {
  const use = tx.readRow({ domain: 'budget.permitUse', id: permit.permitId });
  if (use) return 'alreadyUsed' as const;
  const attempt = tx.readRow(attemptRef(permit.binding.round.attemptId))?.value;
  if (attempt?.state !== 'starting' || attempt.inputState !== 'possiblySent')
    throw new Error('No committed send for this permit');
  tx.apply(budget.consumePermit(tx, permit));
  return 'consumed' as const;
}

export function injectForOpen(tx: WriteTransaction, connection: AuthenticatedExecution,
  resolve: Parameters<typeof injectCredentials>[4]) {
  const id = connection.round.attemptId;
  const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt<'wire'> | undefined;
  const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
  if (!intent) throw new Error('Missing credential binding');
  if (!attempt || attempt.binding.scope === 'company' || !attempt.binding.businessId) return [];
  const result = injectCredentials(tx, attempt, connection, new Map(intent.credentials), resolve);
  if (result.changes.rows.length) tx.apply(result.changes);
  return result.outcomes;
}

// Only the transaction that moves this original intent to possiblySent can hand it
// to the driver. Loss anywhere after that commit leaves the original input in doubt.
export function takeOpen(tx: WriteTransaction, attemptId: string, link: AuthenticatedRoundLink,
  request: TreeChallenge, buildId: string): OpenRound<'wire'> | undefined;
export function takeOpen(tx: WriteTransaction, attemptId: string, link: AuthenticatedRoundLink,
  request: TreeChallenge, buildId: string, commandVersions: Readonly<Record<string, number>>): HarnessOpen | undefined;
export function takeOpen(tx: WriteTransaction, attemptId: string, link: AuthenticatedRoundLink,
  request: TreeChallenge, buildId: string, commandVersions?: Readonly<Record<string, number>>): HarnessOpen | undefined {
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt<'wire'> | undefined;
  if (!intent || !attempt) throw new Error('Missing committed round');
  if (attempt.inputState !== 'intentRecorded' || attempt.state !== 'starting') return;
  const { binding } = attempt;
  if (!isDeepStrictEqual(binding.execution, link.peer) || link.local.deviceId !== tx.company.deviceId ||
      link.local.instanceId !== tx.company.instanceId ||
      !isDeepStrictEqual(request.header.sender, link.local) || !isDeepStrictEqual(request.header.receiver, link.peer) ||
      request.header.engineLaunchId !== link.engineLaunchId || request.header.connectionGeneration !== link.connectionGeneration ||
      !isDeepStrictEqual(request.tree, intent.tree)) {
    throw new Error('Tree identity does not match this execution');
  }
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value.permit as RoundPermit<'wire'>;
  const inputs = intent.messageIds.map(messageId => {
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message<'wire'> | undefined;
    if (typeof mail?.body !== 'string') throw new Error('Missing original input');
    const { conversationId, sender, recipients, workspace, causeKind, causeId, body } = mail;
    return { messageId, conversationId, sender, recipients, workspace: workspace ?? intent.workspace, ...(causeKind && { causeKind }), ...(causeId && { causeId }), body };
  });
  const header = { ...request.header, requestId: permit.intentId };
  const common = { tree: intent.tree, workspace: intent.workspace, header, permit };
  let open: HarnessOpen;
  if (intent.occurrence) {
    const { occurrenceId, scope, prompt, reason, payload, kind } = intent.occurrence;
    const input: OccurrenceInput = { kind: 'occurrence', occurrenceId, scope: readExecutionScope(intent.round.role.companyId, scope),
      ...(prompt ? { prompt, ...(reason && { reason }) } : {
        reason: kind === 'source' ? reason + '\n' + JSON.stringify(payload) : reason!,
      }) };
    const parameters = { ...common, inputs: [input, ...inputs] as [OccurrenceInput, ...typeof inputs] };
    const delivery = commandForPeer({ kind: 'driver.openRoundV2', ...parameters,
      parameterDigest: openRoundDigest(parameters) }, sameInstance(intent.execution, tx.company) ? commandVersions : { 'driver.openRoundV2': commandVersions?.['execution.openRound'] ?? 0 });
    if (delivery.state === 'pending') return;
    const ref = occurrenceRef(occurrenceId);
    const occurrence = tx.readRow(ref)?.value;
    if (!isDeepStrictEqual(occurrence?.round, intent.round) || occurrence?.status !== 'pending')
      throw new Error('Occurrence does not belong to this send');
    put(tx, ref, { ...occurrence, status: 'dispatched' });
    open = delivery.frame;
  } else {
    const first = inputs.shift();
    if (!first) throw new Error('Empty mail intent');
    open = { kind: 'driver.openRound', ...common, inputs: [first, ...inputs] };
  }
  put(tx, { domain: 'execution.send', id: attemptId }, { header, challenge: request, buildId, parameterDigest: openRoundDigest(open) });
  tx.apply({ events: [{ eventId: JSON.stringify(['round.dispatch', attemptId]), kind: 'round.dispatch',
    target: intent.round.role, commandId: intent.commandId, causeId: intent.causeId, data: { attemptId, buildId } }] });
  put(tx, attemptRef(attemptId), { ...attempt, tree: intent.tree, inputState: 'possiblySent' });
  return open;
}

// Called on the authenticated supervisor connection. The holder waits for this
// commit before its TreeProcessPort writes the SDK's first input to the CLI.
export function confirmTree(tx: WriteTransaction, attemptId: string, link: AuthenticatedRoundLink, identity: TreeIdentityReport) {
  const ref = { domain: 'execution.send', id: attemptId };
  const send = tx.readRow(ref)?.value;
  const request = send?.challenge as TreeChallenge | undefined;
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt<'wire'> | undefined;
  if (!send || !request || !attempt || attempt.state !== 'starting' ||
      checkInboundHeader(link, identity.header) || !identity.agent ||
      !isDeepStrictEqual(identity.header, { ...request.header, sender: request.header.receiver, receiver: request.header.sender }) ||
      !isDeepStrictEqual(identity.tree, request.tree) || identity.challenge !== request.challenge ||
      (identity.activeRound && !isDeepStrictEqual(identity.activeRound, attempt.binding.round))) {
    throw new Error('Missing verified CLI or mismatched tree identity');
  }
  if (send.identity) {
    if (!isDeepStrictEqual(send.identity, identity)) throw new Error('Conflicting confirmed tree identity');
    return;
  }
  put(tx, ref, { ...send, identity });
}

type UnconfirmedSend = { attemptId: string; reason: string; invalidFormat?: boolean };

function originalSend(tx: WriteTransaction, id: string) {
  const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
  const identity = tx.readRow({ domain: 'execution.send', id })?.value.identity as TreeIdentityReport | undefined;
  const holder = intent && tx.readRow({ domain: 'occupancy.current', id: intent.round.role.roleId })?.value;
  const permit = intent && tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value.permit as RoundPermit<'wire'> | undefined;
  if (!intent || !identity?.agent || !permit || holder?.attemptId !== id ||
      holder.sessionId !== intent.round.sessionId || holder.occupancyGeneration !== intent.round.occupancyGeneration ||
      !isDeepStrictEqual(permit.binding.round, intent.round) || !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }))
    throw new Error('No original confirmed send for this occupant');
  return { intent, identity, permit };
}

export function beginRoundReconnect(tx: WriteTransaction, id: string, engineLaunchId: string) {
  const { intent, identity, permit } = originalSend(tx, id);
  const ref = reconnectRef(id);
  const state = tx.readRow(ref)?.value;
  const previous = state?.request as TreeChallenge | undefined;
  const request: TreeChallenge = { kind: 'tree.challenge', tree: intent.tree, challenge: randomUUID(),
    header: { ...identity.header, sender: identity.header.receiver, receiver: identity.header.sender,
      requestId: randomUUID(), engineLaunchId, connectionGeneration: (previous ?? identity).header.connectionGeneration + 1 } };
  // Import the last confirmation when upgrading an existing in-flight round.
  if (state?.identity && typeof state.driverLaunchId === 'string') rememberProviderHost(tx, id, state.driverLaunchId, intent.tree);
  put(tx, ref, state?.hostLost === true ? { request, hostLost: true } : { request });
  return { request, expectedRound: intent.round, permit };
}

// Commit the kernel-verified tree and the surviving SDK's checkpoint together. The
// original send, consumption and report receipts keep their original identities.
export function confirmRoundReconnect(tx: WriteTransaction, id: string, link: AuthenticatedRoundLink,
  identity: TreeIdentityReport, checkpoint: DriverCheckpoint) {
  const { intent, identity: original, permit } = originalSend(tx, id);
  const ref = reconnectRef(id);
  const state = tx.readRow(ref)?.value;
  const request = state?.request as TreeChallenge | undefined;
  const sameProcess = (a: TreeIdentityReport['proxy'], b: TreeIdentityReport['proxy']) =>
    a.pid === b.pid && a.startedAtUnixMicros === b.startedAtUnixMicros && a.processGroupId === b.processGroupId;
  if (!request || !treeValidator('#/definitions/TreeIdentityReport')(identity) ||
      !driverValidator('#/definitions/DriverCheckpoint')(checkpoint) || checkInboundHeader(link, identity.header) ||
      !isDeepStrictEqual(identity.header, { ...request.header, sender: request.header.receiver, receiver: request.header.sender }) ||
      !isDeepStrictEqual(identity.header, checkpoint.header) || identity.challenge !== request.challenge ||
      checkpoint.challenge !== request.challenge || !isDeepStrictEqual(identity.tree, intent.tree) ||
      !isDeepStrictEqual(checkpoint.tree, intent.tree) || !isDeepStrictEqual(identity.activeRound, intent.round) ||
      identity.bootId !== original.bootId || identity.executableDigest !== original.executableDigest ||
      !sameProcess(identity.proxy, original.proxy) || !identity.agent || !sameProcess(identity.agent, original.agent!))
    throw new Error('Reconnect does not identify the original tree and challenge');
  const live = checkpoint.liveRound;
  if (state?.identity && state.driverLaunchId !== checkpoint.driverLaunchId)
    throw new Error('Conflicting confirmed reconnect');
  const vendor = tx.readRow({ domain: 'execution.vendorRound', id })?.value as VendorRoundRef | undefined;
  if (live && (!isDeepStrictEqual(live.target.round, intent.round) || live.consumptionId !== permit.consumptionId ||
      (vendor && (vendor.vendorSessionId !== live.target.vendorSessionId ||
       vendor.vendorConnectionGeneration !== live.target.vendorConnectionGeneration ||
       (vendor.vendorRoundId && vendor.vendorRoundId !== live.target.vendorRoundId)))))
    throw new Error('Checkpoint differs from original vendor round');
  const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt<'wire'> | undefined;
  if (live && attempt?.state === 'needsReconciliation' && !attempt.terminalSourceId)
    put(tx, attemptRef(id), { ...attempt, state: 'inRound' });
  rememberProviderHost(tx, id, checkpoint.driverLaunchId, intent.tree);
  put(tx, ref, { request, identity, driverLaunchId: checkpoint.driverLaunchId,
    ...(!live && state?.hostLost === true && { hostLost: true }) });
  return { round: intent.round };
}

export function requireReconnectedReport(tx: WriteTransaction, id: string, link: AuthenticatedRoundLink,
  tree: OpenRound['tree'], report: Exclude<DriverReport, DriverCheckpoint> | ControlResponse | import('@rawdesk/contracts/driver').SubagentReport) {
  const identity = tx.readRow(reconnectRef(id))?.value.identity as TreeIdentityReport | undefined;
  // A reattached CLI can still report child work from a completed turn. The
  // receipt must match that turn's original tree and vendor session in ingest.
  const childPermission = (report.kind === 'driver.approvalPending' || report.kind === 'driver.vendorReply') &&
    tx.readRow({ domain: 'execution.providerRequest', id: JSON.stringify([report.target.round.attemptId, report.vendorRequestId]) })?.value.child;
  const historical = (childPermission || report.kind === 'driver.subagent' || report.kind === 'driver.activity' || report.kind === 'driver.toolProgress' || report.kind === 'driver.toolResult') &&
    !!tx.readRow(attemptRef(report.target.round.attemptId))?.value.terminalSourceId &&
    isDeepStrictEqual(tx.readRow(intentRef(report.target.round.attemptId))?.value.tree, tree);
  if (!identity || checkInboundHeader(link, identity.header) || !isDeepStrictEqual(identity.tree, tree) ||
      (report.kind !== 'driver.controlResponse' && !historical &&
        ('target' in report ? !isDeepStrictEqual(report.target.round, identity.activeRound) : report.attemptId !== id)))
    throw new Error('Report is outside the confirmed reconnect');
}

export function markUnconfirmed(tx: WriteTransaction, send: UnconfirmedSend & { hostLost?: boolean }) {
  const { attemptId, reason } = send;
  const ref = attemptRef(attemptId);
  const attempt = tx.readRow(ref)?.value as RoundAttempt<'wire'> | undefined;
  if (!attempt || attempt.terminalSourceId || attempt.state === 'released') return;
  const intent = tx.readRow(intentRef(attemptId))!.value as MailIntent;
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value.permit as RoundPermit<'wire'>;
  const itemId = invalidReportItemId(attemptId);
  const remote = !!tx.readRow(launchRef(attemptId)) ||
    (!sameInstance(attempt.binding.execution, tx.company) && attempt.inputState === 'possiblySent');
  const reservation = remote ? undefined : reconcileReservation(tx, permit.consumptionId, itemId);
  if (reservation) tx.apply(reservation.changes);
  const unsent = reservation?.state === 'released';
  if (unsent) {
    tx.apply(releaseUnsentAttempt(tx, intent.round));
    requeueUnsentMail(tx, intent);
  } else if (attempt.state !== 'needsReconciliation') {
    put(tx, ref, { ...attempt, state: 'needsReconciliation' });
  }
  if (!remote && send.hostLost && !unsent) {
    const connection = reconnectRef(attemptId);
    const state = tx.readRow(connection)?.value;
    if (!state?.hostLost) put(tx, connection, { ...state, hostLost: true });
  }
  const roleName = organizationName(tx, 'role', intent.round.role.roleId) ?? '这个岗位';
  const body = send.invalidFormat ? roleName + ' 交回的汇报格式不对，没能记下。' : unsent ? roleName + ' 这一轮没能发出去，已放回队列。' :
    roleName + ' 这一轮的执行结果没能记下，还需要核对。';
  const details = { reason, bodyAtFailure: body, attemptId, unsent, hostLost: send.hostLost === true, invalidFormat: send.invalidFormat === true };
  const noticeRef = { domain: 'owner-inbox.item', id: itemId };
  const previous = tx.readRow(noticeRef);
  if (previous) {
    put(tx, noticeRef, { ...previous.value, body });
    put(tx, detailsRef(itemId), details);
  } else tx.apply(record(tx, { itemId, sourceId: attemptId, kind: 'execution.invalidReport', ...readExecutionScope(intent.round.role.companyId, attempt.binding),
    sourceRole: intent.round.role, conversationId: intent.conversationId, body, details,
    status: 'open', visibility: 'owner' }));
}

// Writer RPCs resolve after the company commit. Both transport functions use
// the session selected by this authenticated link.
export async function dispatchWake<Frame extends HarnessOpen>(request: WakeRequest, link: AuthenticatedRoundLink, ports: {
  prepare(request: WakeRequest): Promise<MailIntent | undefined>;
  takeOpen(attemptId: string, link: AuthenticatedRoundLink, request: TreeChallenge):
    Promise<Frame | undefined>;
  // The SDK supplies CLI launch options on the holder. Its pipe writer awaits confirmTree.
  open(frame: Frame, challenge: TreeChallenge): Promise<void>;
  unconfirmed(send: UnconfirmedSend): Promise<void>;
}) {
  const intent = await ports.prepare(request);
  if (!intent) return;
  if (!isDeepStrictEqual(intent.execution, link.peer) || link.local.deviceId !== intent.round.role.deviceId ||
      link.local.instanceId !== intent.round.role.instanceId) throw new Error('Wrong execution link for this wake');
  const challenge: TreeChallenge = { kind: 'tree.challenge', tree: intent.tree, challenge: randomUUID(),
    header: { protocolMajor: 1, sender: link.local, receiver: link.peer, requestId: randomUUID(),
      engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration } };
  const open = await ports.takeOpen(intent.round.attemptId, link, challenge);
  if (!open) return;
  try { await ports.open(open, challenge); }
  catch (error) {
    const attemptId = intent.round.attemptId;
    const invalidFormat = error instanceof SyntaxError || (error instanceof InvalidDriverReport && error.message === 'Invalid driver report');
    await ports.unconfirmed({ attemptId, reason: error instanceof Error ? error.message : String(error), ...(invalidFormat && { invalidFormat }) });
    throw error;
  }
}
