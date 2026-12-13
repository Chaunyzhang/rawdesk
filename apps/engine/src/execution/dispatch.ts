import type { PendingOriginal } from './pending-recovery.js';
import { sameInstance } from '@rawdesk/contracts/devices';
import { launchRef, type Launch } from './peer-placement.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type CommandError, type Message } from '@rawdesk/contracts/base';
import type { ControlResponse, DriverCheckpoint, RoundPermit, VendorRoundRef } from '@rawdesk/contracts/driver';
import { adoptDigest, hostOpenDigest, openRoundDigest, type AdoptVendorTurn, type HostOpen, type OccurrenceInput,
  type OpenRound as HarnessOpen } from '@rawdesk/contracts/harness';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import type { RoundAttempt, RoundRef, TreeRef } from '@rawdesk/contracts/round';
import type { TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { getValidator as treeValidator } from '@rawdesk/contracts/tree/validate';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type BudgetPort, type DriverReport } from '@rawdesk/command-runtime/round-ports';
import { grantRef } from '@rawdesk/privacy/grant';
import { injectCredentials, type AuthenticatedExecution } from '@rawdesk/privacy/injection';
import { releaseUnsentAttempt } from '@rawdesk/occupancy/attempt';
import { dispatchStatus } from '@rawdesk/occupancy/close-worker';
import { scopeCarriesCredentials } from '@rawdesk/organization/world';
import { detailsRef, openReminder, organizationName } from '@rawdesk/owner-inbox/system-messages';
import { record } from '@rawdesk/owner-inbox/item';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import { InvalidDriverReport, invalidReportItemId } from './ingest.js';
import { lostRoundRef } from './hand-over.js';
import { rememberProviderHost } from './provider-requests.js';
import { settleSummary, attemptRef, intentRef, put, reconnectRef, requeueUnsentMail, type MailIntent } from './wake.js';
import { countUnsent, unsentBody, unsentKind, unsentReminderId } from './unsent-streak.js';
import { dispatchIssue, workspaceUnavailableMessage } from './role-readiness.js';

export function consumeOpenPermit(tx: WriteTransaction, budget: BudgetPort, permit: RoundPermit) {
  const use = tx.readRow({ domain: 'budget.permitUse', id: permit.permitId });
  if (use) return 'alreadyUsed' as const;
  const attempt = tx.readRow(attemptRef(permit.binding.round.attemptId))?.value;
  if (attempt?.state !== 'starting' || attempt.inputState !== 'possiblySent')
    throw new Error('No committed send for this permit');
  if (sameInstance(permit.binding.execution, tx.world)) {
    const intent = tx.readRow(intentRef(permit.binding.round.attemptId))?.value as MailIntent | undefined;
    const scope = readExecutionScope(tx.world.worldId, permit.binding);
    if (intent?.credentials.some(([credentialRef, version]) => version > 0 &&
        tx.readRow(grantRef({ ...scope, execution: permit.binding.execution, credentialRef }))?.version !== version))
      return 'notSent' as const;
  }
  tx.apply(budget.consumePermit(tx, permit));
  return 'consumed' as const;
}

export function injectForOpen(tx: WriteTransaction, connection: AuthenticatedExecution,
  resolve: Parameters<typeof injectCredentials>[4]) {
  const id = connection.round.attemptId;
  const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt | undefined;
  const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
  if (!intent) throw new Error('Missing credential binding');
  if (!attempt) return [];
  const scope = readExecutionScope(tx.world.worldId, attempt.binding);
  if (!scopeCarriesCredentials(tx, scope)) return [];
  const result = injectCredentials(tx, attempt, connection, new Map(intent.credentials), resolve);
  if (result.changes.rows.length) tx.apply(result.changes);
  return result.outcomes;
}

// Only the transaction that moves this original intent to possiblySent can hand it
// to the driver. Loss anywhere after that commit leaves the original input in doubt.
function takeSend<F extends HostOpen>(tx: WriteTransaction, attemptId: string, link: AuthenticatedRoundLink,
  request: TreeChallenge, buildId: string, frame: (intent: MailIntent, common: Pick<HostOpen, 'tree' | 'workspace' | 'header' | 'permit'>) => F): F | undefined {
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined;
  if (!intent || !attempt) throw new Error('Missing committed round');
  if (attempt.inputState !== 'intentRecorded' || attempt.state !== 'starting') return;
  const { binding } = attempt;
  if (!isDeepStrictEqual(binding.execution, link.peer) || link.local.deviceId !== tx.world.deviceId ||
      link.local.instanceId !== tx.world.instanceId ||
      !isDeepStrictEqual(request.header.sender, link.local) || !isDeepStrictEqual(request.header.receiver, link.peer) ||
      request.header.engineLaunchId !== link.engineLaunchId || request.header.connectionGeneration !== link.connectionGeneration ||
      !isDeepStrictEqual(request.tree, intent.tree)) {
    throw new Error('Tree identity does not match this execution');
  }
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value.permit as RoundPermit;
  const header = { ...request.header, requestId: permit.intentId };
  const open = frame(intent, { tree: intent.tree, workspace: intent.workspace, header, permit });
  tx.apply({
    rows: [{ ref: { domain: 'execution.send', id: attemptId }, expectedVersion: 0,
      next: { version: 1, value: { header, challenge: request, buildId, parameterDigest: hostOpenDigest(open) } } }],
    events: [{ eventId: JSON.stringify(['round.dispatch', attemptId]), kind: 'round.dispatch',
      target: intent.round.role, commandId: intent.commandId, causeId: intent.causeId, data: { attemptId, buildId } }],
  });
  put(tx, attemptRef(attemptId), { ...attempt, tree: intent.tree, inputState: 'possiblySent' });
  return open;
}

export function takeOpen(tx: WriteTransaction, attemptId: string, link: AuthenticatedRoundLink,
  request: TreeChallenge, buildId: string): HarnessOpen | undefined {
  return takeSend(tx, attemptId, link, request, buildId, (intent, common) => {
    const inputs = intent.messageIds.map(messageId => {
      const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
      if (typeof mail?.body !== 'string') throw new Error('Missing original input');
      const { conversationId, sender, recipients, workspace, causeKind, causeId, body, attachments } = mail;
      return { messageId, conversationId, sender, recipients, workspace: workspace ?? intent.workspace, ...(causeKind && { causeKind }), ...(causeId && { causeId }), body,
        ...(attachments?.length && { attachments }) };
    });
    let roundInputs: HarnessOpen['inputs'];
    // Letters taken over from a round whose outcome is unknown come after a note telling the Agent to check them first.
    const notice: OccurrenceInput[] = intent.notice ? [{ kind: 'occurrence', occurrenceId: intent.notice.noticeId,
      scope: readExecutionScope(intent.round.role.worldId, intent.scope!), prompt: intent.notice.prompt }] : [];
    if (intent.summary) {
      // The writing request reuses the occurrence input, identified by the handoff ID. The round takes no mail.
      roundInputs = [{ kind: 'occurrence', occurrenceId: intent.summary.handoffId,
        scope: readExecutionScope(intent.round.role.worldId, intent.scope!), prompt: intent.summary.prompt }];
    } else if (intent.occurrence) {
      const { occurrenceId, scope, prompt, reason, payload, kind } = intent.occurrence;
      const input: OccurrenceInput = { kind: 'occurrence', occurrenceId, scope: readExecutionScope(intent.round.role.worldId, intent.scope ?? scope),
        ...(prompt ? { prompt, ...(reason && { reason }) } : {
          reason: kind === 'source' ? reason + '\n' + JSON.stringify(payload) : reason!,
        }) };
      const ref = occurrenceRef(occurrenceId);
      const occurrence = tx.readRow(ref)?.value;
      if (!isDeepStrictEqual(occurrence?.round, intent.round) || occurrence?.status !== 'pending')
        throw new Error('Occurrence does not belong to this send');
      put(tx, ref, { ...occurrence, status: 'dispatched' });
      roundInputs = [input, ...notice, ...inputs];
    } else {
      const first = inputs.shift();
      if (!first) throw new Error('Empty mail intent');
      roundInputs = notice[0] ? [notice[0], first, ...inputs] : [first, ...inputs];
    }
    return { kind: 'driver.openRoundV2', ...common, inputs: roundInputs, parameterDigest: openRoundDigest({ ...common, inputs: roundInputs }) };
  });
}

// T3 of an adoption: the round has no input. The host makes it the live round of the turn it holds.
export function takeAdopt(tx: WriteTransaction, attemptId: string, link: AuthenticatedRoundLink,
  request: TreeChallenge, buildId: string): AdoptVendorTurn | undefined {
  return takeSend(tx, attemptId, link, request, buildId, (intent, common) => {
    if (!intent.vendorTurn) throw new Error('No vendor turn to adopt');
    const { tree, workspace, permit } = common;
    return { kind: 'driver.adoptVendorTurn', ...common, vendorTurnId: intent.vendorTurn.id,
      parameterDigest: adoptDigest({ tree, workspace, permit, vendorTurnId: intent.vendorTurn.id }) };
  });
}

// Called on the authenticated supervisor connection. The holder waits for this
// commit before its TreeProcessPort writes the SDK's first input to the CLI.
export function confirmTree(tx: WriteTransaction, attemptId: string, link: AuthenticatedRoundLink, identity: TreeIdentityReport) {
  const ref = { domain: 'execution.send', id: attemptId };
  const send = tx.readRow(ref)?.value;
  const request = send?.challenge as TreeChallenge | undefined;
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined;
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

type UnconfirmedSend = {
  attemptId: string; reason: string; invalidFormat?: boolean; openFailed?: boolean;
  resumeRefused?: CommandError; originalLink?: HarnessOpen['header'];
};

// The driver host could not confirm the round opened (openFailed: the vendor process itself failed to start).
// The attempt already records the reason; logs see only the name, so it needs its own.
export class UnconfirmedOpenError extends Error {
  override readonly name = 'UnconfirmedOpenError';
  constructor(reason: string, readonly openFailed: boolean) { super(reason); }
}

export const resumeRefusedRef = (round: Pick<RoundRef, 'role' | 'sessionId' | 'occupancyGeneration'>, vendorSessionId: string) =>
  ({ domain: 'execution.resumeRefused', id: JSON.stringify([round.role.roleId, round.sessionId, round.occupancyGeneration, vendorSessionId]) });

const refusalReasons: Record<string, string> = {
  'execution.resume.sessionMissing': '执行机上的厂商找不到原会话',
  'execution.resume': '执行机上的厂商不支持续开原会话',
  'execution.resume.vendorSessionId': '执行机上的厂商续开的不是原会话',
  'execution.resume.sourceTree': '执行机没能证实上一轮的进程树已经退出',
};
export const isResumeRefusal = (error: CommandError) => Object.hasOwn(refusalReasons, error.location);

export function resumeRefusalError(reason: string, correlationId: string): CommandError | undefined {
  const kind = /Resume refused: (missingSession|incompatible|sessionMismatch)\b/.exec(reason)?.[1];
  if (!kind) return;
  const code = kind === 'missingSession' ? 'NOT_FOUND' : kind === 'incompatible' ? 'PROTOCOL_UNSUPPORTED' : 'PEER_IDENTITY_MISMATCH';
  const location = kind === 'missingSession' ? 'execution.resume.sessionMissing'
    : kind === 'incompatible' ? 'execution.resume' : 'execution.resume.vendorSessionId';
  return { code, location, correlationId, retry: 'none' };
}

export const sourcePendingRef = (round: Pick<RoundRef, 'role' | 'sessionId' | 'occupancyGeneration'>, sourceTree: TreeRef) =>
  ({ domain: 'execution.sourcePending', id: JSON.stringify([round.role.roleId, round.sessionId, round.occupancyGeneration, sourceTree.launchId]) });

// The executor proved before input that this round could not continue the original vendor session.
// Mail is already back in the queue. When the vendor refused the handle itself, record the owner-visible failure
// and keep this seat generation from opening that handle again or a blank session. Missing source-tree evidence
// is not a failure of the handle: the seat waits until the executor shows that tree retired.
export function recordResumeRefusal(tx: WriteTransaction, intent: MailIntent, error: CommandError, launch?: Launch) {
  const { round } = intent;
  const sourceUnproven = error.location === 'execution.resume.sourceTree';
  // The record keeps the connection generation that was refused and the seat's dispatch version at that time.
  if (intent.resume && !sourceUnproven) put(tx, resumeRefusedRef(round, intent.resume.vendorSessionId), { attemptId: round.attemptId, error,
    generation: intent.resume.generation, dispatchVersion: dispatchStatus(tx, round.role).version });
  if (intent.resume?.sourceTree && sourceUnproven && launch) put(tx, sourcePendingRef(round, intent.resume.sourceTree), { attemptId: round.attemptId, launch });
  // A summary round carries no mail. Its handoff fails with the session it could not continue.
  if (intent.summary) {
    const summary = tx.readRow({ domain: 'occupancy.summary', id: round.role.roleId })?.value as Parameters<typeof settleSummary>[1] | undefined;
    if (summary?.attemptId === round.attemptId) settleSummary(tx, summary, { reason: 'sessionUnavailable' });
    return;
  }
  if (sourceUnproven) return;
  const change = { domain: 'execution.switchResume', id: round.role.roleId };
  const switched = tx.readRow(change)?.value;
  if (switched?.opening === round.attemptId && intent.resume && isResumeRefusal(error)) {
    put(tx, change, { ...switched, refused: true });
    const item = { domain: 'owner-inbox.item', id: String(switched.itemId) };
    const notice = tx.readRow(item)!.value;
    put(tx, item, { ...notice, body: notice.body + ' · 原会话无法接续，改用新会话' });
    const details = detailsRef(item.id);
    put(tx, details, { ...tx.readRow(details)!.value, newSession: true, refusal: error.location });
    return;
  }
  const reason = refusalReasons[error.location]!;
  const roleName = organizationName(tx, 'role', round.role.roleId) ?? '这个岗位';
  const body = roleName + ' 的尝试 ' + round.attemptId + ' 没能接上原会话：' + reason + '。这一轮没有发出，来信已放回队列。';
  const itemId = invalidReportItemId(round.attemptId);
  const details = { reason, bodyAtFailure: body, attemptId: round.attemptId, unsent: true, error };
  const noticeRef = { domain: 'owner-inbox.item', id: itemId };
  const previous = tx.readRow(noticeRef);
  const attempt = tx.readRow(attemptRef(round.attemptId))!.value as RoundAttempt;
  if (previous) {
    put(tx, noticeRef, { ...previous.value, body, status: 'open' });
    put(tx, detailsRef(itemId), details);
  } else tx.apply(record(tx, { itemId, sourceId: round.attemptId, kind: 'execution.invalidReport', ...readExecutionScope(round.role.worldId, attempt.binding),
    sourceRole: round.role, conversationId: intent.conversationId, body, details, status: 'open', visibility: 'owner' }));
}

function originalSend(tx: WriteTransaction, id: string) {
  const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
  const identity = tx.readRow({ domain: 'execution.send', id })?.value.identity as TreeIdentityReport | undefined;
  const holder = intent && tx.readRow({ domain: 'occupancy.current', id: intent.round.role.roleId })?.value;
  const permit = intent && tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value.permit as RoundPermit | undefined;
  if (!intent || !identity?.agent || !permit || holder?.attemptId !== id ||
      holder.sessionId !== intent.round.sessionId || holder.occupancyGeneration !== intent.round.occupancyGeneration ||
      !isDeepStrictEqual(permit.binding.round, intent.round) || !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }))
    throw new Error('No original confirmed send for this occupant');
  return { intent, identity, permit };
}

// Capture the writer's original send before the supervisor observes the process.
export function localHostObservation(tx: TransactionReader, id: string) {
  const send = tx.readRow({ domain: 'execution.send', id });
  const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
  const original = send?.value.identity as TreeIdentityReport | undefined;
  if (!intent || !send || !original?.agent || !sameInstance(intent.execution, tx.world)) return;
  const holder = tx.readRow({ domain: 'occupancy.current', id: intent.round.role.roleId });
  if (holder?.value.attemptId !== id || holder.value.sessionId !== intent.round.sessionId ||
      holder.value.occupancyGeneration !== intent.round.occupancyGeneration) return;
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value.permit as RoundPermit | undefined;
  if (!permit || !isDeepStrictEqual(permit.binding.round, intent.round)) return;
  const reconnect = tx.readRow(reconnectRef(id));
  const request = reconnect?.value.request as TreeChallenge | undefined;
  const commands = tx.readRow({ domain: 'execution.hostCommands', id: intent.tree.launchId });
  const host = commands?.value.link as AuthenticatedRoundLink | undefined;
  const origin = request?.header ?? original.header;
  const link = host && host.connectionGeneration >= origin.connectionGeneration ? host : origin;
  return { world: tx.world, domain: 'execution.send', originalId: id, version: send.version,
    generation: link.connectionGeneration, identity: { round: intent.round, tree: original.tree,
      open: { tree: intent.tree, permit, requestId: intent.intentId, digest: send.value.parameterDigest,
        ...(commands && { driverLaunchId: commands.value.driverLaunchId }) },
      engineLaunchId: link.engineLaunchId, reconnectVersion: reconnect?.version ?? 0, commandsVersion: commands?.version ?? 0 },
    evidenceRefs: [intent.intentId, original.challenge] } satisfies PendingOriginal<'execution.send', object>;
}

export function beginRoundReconnect(tx: WriteTransaction, id: string, engineLaunchId: string) {
  const { intent, identity, permit } = originalSend(tx, id);
  const ref = reconnectRef(id);
  const state = tx.readRow(ref)?.value;
  const previous = state?.request as TreeChallenge | undefined;
  const host = tx.readRow({ domain: 'execution.hostCommands', id: intent.tree.launchId })?.value.link as AuthenticatedRoundLink | undefined;
  const generation = Math.max((previous ?? identity).header.connectionGeneration, host?.connectionGeneration ?? 0) + 1;
  const request: TreeChallenge = { kind: 'tree.challenge', tree: intent.tree, challenge: randomUUID(),
    header: { ...identity.header, sender: identity.header.receiver, receiver: identity.header.sender,
      requestId: randomUUID(), engineLaunchId, connectionGeneration: generation } };
  // Import the last confirmation when upgrading an existing in-flight round.
  if (state?.identity && typeof state.driverLaunchId === 'string') rememberProviderHost(tx, id, state.driverLaunchId, intent.tree);
  put(tx, ref, state?.hostLost === true ? { request, hostLost: true } : { request });
  return { request, expectedRound: intent.round, permit, observation: localHostObservation(tx, id) };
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
  const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt | undefined;
  if (live && attempt?.state === 'needsReconciliation' && !attempt.terminalSourceId)
    put(tx, attemptRef(id), { ...attempt, state: 'inRound' });
  rememberProviderHost(tx, id, checkpoint.driverLaunchId, intent.tree);
  put(tx, { domain: 'execution.hostCommands', id: intent.tree.launchId }, {
    tree: intent.tree, driverLaunchId: checkpoint.driverLaunchId, link, capabilities: checkpoint.capabilities,
  });
  put(tx, ref, { request, identity, driverLaunchId: checkpoint.driverLaunchId,
    ...(!live && state?.hostLost === true && { hostLost: true }) });
  return { round: intent.round, observation: localHostObservation(tx, id) };
}

export function requireReconnectedReport(tx: WriteTransaction, id: string, link: AuthenticatedRoundLink,
  tree: HarnessOpen['tree'], report: Exclude<DriverReport, DriverCheckpoint> | ControlResponse | import('@rawdesk/contracts/driver').SubagentReport |
    import('@rawdesk/contracts/driver').UsageReport | import('@rawdesk/contracts/driver').VendorTurnReport) {
  const identity = tx.readRow(reconnectRef(id))?.value.identity as TreeIdentityReport | undefined;
  // A reattached CLI can still report child work from a completed turn. The
  // receipt must match that turn's original tree and vendor session in ingest.
  const reqRow = (report.kind === 'driver.approvalPending' || report.kind === 'driver.vendorReply')
    ? tx.readRow({ domain: 'execution.providerRequest', id: JSON.stringify([report.target.round.attemptId, report.vendorRequestId]) })?.value
    : undefined;
  const childPermission = reqRow?.child || reqRow?.selfWake ||
    (report.kind === 'driver.approvalPending' && !!tx.readRow(attemptRef(report.target.round.attemptId))?.value.terminalSourceId);
  // The CLI's own turn after the round ended is metered on that round's consumption.
  const historical = 'target' in report && (childPermission || report.kind === 'driver.subagent' || report.kind === 'driver.activity' || report.kind === 'driver.toolProgress' ||
      report.kind === 'driver.toolResult' || report.kind === 'driver.meterReading' || report.kind === 'driver.vendorTurn') &&
    !!tx.readRow(attemptRef(report.target.round.attemptId))?.value.terminalSourceId &&
    isDeepStrictEqual(tx.readRow(intentRef(report.target.round.attemptId))?.value.tree, tree);
  if (!identity || checkInboundHeader(link, identity.header) || !isDeepStrictEqual(identity.tree, tree) ||
      (report.kind !== 'driver.controlResponse' && !historical &&
        ('target' in report ? !isDeepStrictEqual(report.target.round, identity.activeRound) : report.attemptId !== id)))
    throw new Error('Report is outside the confirmed reconnect');
}

export function markUnconfirmed(tx: WriteTransaction, send: UnconfirmedSend & { hostLost?: boolean }, nowMs = Date.now()) {
  const { attemptId, reason } = send;
  const ref = attemptRef(attemptId);
  const attempt = tx.readRow(ref)?.value as RoundAttempt | undefined;
  if (!attempt || attempt.terminalSourceId || attempt.state === 'released' || attempt.state === 'terminated') return;
  if (send.originalLink) {
    const { engineLaunchId, connectionGeneration } = send.originalLink;
    const current = localHostObservation(tx, attemptId);
    if (current && (current.identity.engineLaunchId !== engineLaunchId || current.generation !== connectionGeneration)) return;
  }
  const intent = tx.readRow(intentRef(attemptId))!.value as MailIntent;
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value.permit as RoundPermit;
  const itemId = invalidReportItemId(attemptId);
  const remote = !!tx.readRow(launchRef(attemptId)) ||
    (!sameInstance(attempt.binding.execution, tx.world) && attempt.inputState === 'possiblySent');
  const reservation = remote ? undefined : reconcileReservation(tx, permit.consumptionId, itemId);
  if (reservation) tx.apply(reservation.changes);
  const unsent = reservation?.state === 'released';
  if (unsent) {
    tx.apply(releaseUnsentAttempt(tx, intent.round));
    if (send.resumeRefused && intent.resume) {
      requeueUnsentMail(tx, intent);
      recordResumeRefusal(tx, intent, send.resumeRefused);
      return;
    }
    // Only the supervisor's workspace check identifies this failure. Other startup errors can
    // contain a private path or refer to an entirely different missing file.
    const reasonCode = reason === 'WORKSPACE_UNAVAILABLE' ? 'workspaceUnavailable' : 'startFailed';
    const streak = countUnsent(tx, intent.round.role, nowMs, reasonCode);
    const issue = dispatchIssue(reasonCode, streak.nextRetryAtMs);
    requeueUnsentMail(tx, intent, issue);
    const roleName = organizationName(tx, 'role', intent.round.role.roleId) ?? '这个岗位';
    const noticeId = unsentReminderId(intent.round.role.roleId);
    const body = reasonCode === 'workspaceUnavailable'
      ? workspaceUnavailableMessage(roleName)
      : unsentBody(roleName, streak.count, streak.nextRetryAtMs);
    const details = { reason, reasonCode, attemptId, unsent: true, hostLost: send.hostLost === true,
      invalidFormat: send.invalidFormat === true, unsentCount: streak.count,
      ...(streak.nextRetryAtMs !== undefined && { nextRetryAtMs: streak.nextRetryAtMs }) };
    tx.apply(openReminder(tx, { itemId: noticeId, sourceId: attemptId, kind: unsentKind,
      ...readExecutionScope(intent.round.role.worldId, attempt.binding), sourceRole: intent.round.role,
      conversationId: intent.conversationId, body, status: 'open', visibility: 'owner' }, details));
    return;
  } else if (attempt.state !== 'needsReconciliation') {
    put(tx, ref, { ...attempt, state: 'needsReconciliation' });
  }
  if (!remote && send.hostLost) {
    const connection = reconnectRef(attemptId);
    const state = tx.readRow(connection)?.value;
    if (!state?.hostLost) put(tx, connection, { ...state, hostLost: true });
  }
  // A local round whose result went unrecorded is not the boss's to-do, and the boss can do nothing about it
  // (boss 2026-12-09: 待核对交给岗位 Agent). Once its process is gone the role's own Agent takes its letters over
  // (hand-over.ts). Only the reason is kept.
  if (!remote) {
    put(tx, lostRoundRef(attemptId), { reason, hostLost: send.hostLost === true, invalidFormat: send.invalidFormat === true });
    return;
  }
  const roleName = organizationName(tx, 'role', intent.round.role.roleId) ?? '这个岗位';
  const body = send.invalidFormat ? roleName + ' 交回的汇报格式不对，没能记下。' :
    roleName + ' 这一轮的执行结果没能记下，还需要核对。';
  const details = { reason, bodyAtFailure: body, attemptId, unsent, hostLost: send.hostLost === true, invalidFormat: send.invalidFormat === true };
  const noticeRef = { domain: 'owner-inbox.item', id: itemId };
  const previous = tx.readRow(noticeRef);
  if (previous) {
    put(tx, noticeRef, { ...previous.value, body });
    put(tx, detailsRef(itemId), details);
  } else tx.apply(record(tx, { itemId, sourceId: attemptId, kind: 'execution.invalidReport', ...readExecutionScope(intent.round.role.worldId, attempt.binding),
    sourceRole: intent.round.role, conversationId: intent.conversationId, body, details,
    status: 'open', visibility: 'owner' }));
}

// Build the challenge and consume the original send intention on the sole SQLite writer.
// External I/O starts only after the caller's transaction commits.
export function prepareDispatch(tx: WriteTransaction, intent: MailIntent, link: AuthenticatedRoundLink, buildId: string) {
  if (!isDeepStrictEqual(intent.execution, link.peer) || link.local.deviceId !== intent.round.role.deviceId ||
      link.local.instanceId !== intent.round.role.instanceId) throw new Error('Wrong execution link for this wake');
  const challenge: TreeChallenge = { kind: 'tree.challenge', tree: intent.tree, challenge: randomUUID(),
    header: { protocolMajor: 1, sender: link.local, receiver: link.peer, requestId: randomUUID(),
      engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration } };
  const frame: HostOpen | undefined = intent.vendorTurn
    ? takeAdopt(tx, intent.round.attemptId, link, challenge, buildId)
    : takeOpen(tx, intent.round.attemptId, link, challenge, buildId);
  return frame && { frame, challenge };
}

export async function dispatchWake(dispatch: NonNullable<ReturnType<typeof prepareDispatch>>, ports: {
  open(frame: HostOpen, challenge: TreeChallenge): Promise<void>;
  unconfirmed(send: UnconfirmedSend): Promise<void>;
}) {
  try { await ports.open(dispatch.frame, dispatch.challenge); }
  catch (error) {
    const attemptId = dispatch.frame.permit.binding.round.attemptId;
    const reason = error instanceof Error ? error.message : String(error);
    const invalidFormat = error instanceof SyntaxError || (error instanceof InvalidDriverReport && error.message === 'Invalid driver report');
    const openFailed = error instanceof UnconfirmedOpenError && error.openFailed;
    const resumeRefused = openFailed ? resumeRefusalError(reason, dispatch.frame.header.requestId) : undefined;
    await ports.unconfirmed({ attemptId, originalLink: dispatch.frame.header, reason,
      ...(invalidFormat && { invalidFormat }), ...(openFailed && { openFailed }), ...(resumeRefused && { resumeRefused }) });
    throw error;
  }
}
