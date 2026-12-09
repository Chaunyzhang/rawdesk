import { sendWaitingReason } from './peer-mail-read.js';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { approvalIdFor } from '@rawdesk/approvals/decision';
import type { StoredReservation } from '@rawdesk/budget/reserve';
import type { ActionResult, Approval, ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import { readExecutionScope, type ActivityEvent, type ExecutionScope, type WorldAddress, type InstanceAddress, type Message, type RoleAddress, type ScopeKind } from '@rawdesk/contracts/base';
import { checkPeerIdentity, peerCommandKey, peerOutboxKey, sameWorld, type DeviceObservation, type PeerAttachmentEvidence, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { canCarryCredentialGrant, readInstalledPresets, readNodeScopeCapabilities } from '@rawdesk/organization/world-preset';
import type { PeerFiledLetter } from '@rawdesk/command-runtime/peer-inbox';
import type { PeerSendEvidence, PeerSentLetter } from '@rawdesk/command-runtime/peer-outbox';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import type { Reconciliation } from '@rawdesk/contracts/harness';
import type { BudgetPosting, RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import type { PeerDeliveryEvidence } from '@rawdesk/contracts/intervention';
import type { RemoteArchiveACK } from '@rawdesk/contracts/tree';
import type { Assignment, Delivery, ScopedArtifactRef } from '@rawdesk/contracts/work';
import { peerId } from '@rawdesk/devices/routes';
import { readWorldTrust } from '@rawdesk/privacy/device-trust';
import { browserRuntimeReason, grantRef } from '@rawdesk/privacy/grant';
import { roleDelivery } from '@rawdesk/sqlite-store/group-read';
import type { InjectionAudit } from '@rawdesk/privacy/injection';
import type { ActivityRead } from '@rawdesk/search-views/role-activity';
import type { Launch } from './peer-placement.js';
import type { MailIntent } from './wake.js';

type Reader = Parameters<NonNullable<ActivityRead['readRoleEvidence']>>[2];
type DeliveryLink = { deliveryId: string; assignmentId: string; remoteSource: {
  originalRequestId: string; consumptionId: string; origin: RemoteArchiveACK['origin'];
} };
type DeliveryReceipt = { attachments: ScopedArtifactRef[]; received?: { asset: ScopedArtifactRef; byteLength: number } |
  { commit: string; ref: string } };
type StoredApproval = Approval & { decisionId?: string; consumptionId?: string };
type GrantSelection = { world: WorldAddress; round: RoundRef; execution: InstanceAddress; scope: ScopeKind; worldId: string; scopeId?: string;
  resources: { credentialRef: string; resourceKind: 'credential' | 'browserIdentity'; version: number }[] };

// Called by the original activity reader in its read transaction.
export function remoteActivity(db: DatabaseSync, world: WorldAddress, viewer: ConversationViewer,
  options?: { staticSnapshot?: boolean }) {
  const trusted = viewer.author.kind === 'owner' && viewer.trustedOwner;
  const staticSnapshot = options?.staticSnapshot === true;
  const byKey = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const byRoundStmts = new Map<string, StatementSync>();
  const byRound = (domain: string, path: string, id: string) => {
    const key = domain + '\0' + path;
    let stmt = byRoundStmts.get(key);
    if (!stmt) {
      stmt = db.prepare(`SELECT id, value_json FROM current_rows WHERE domain=? AND value_json ->> '${path}'=? ORDER BY commit_sequence,id`);
      byRoundStmts.set(key, stmt);
    }
    return stmt.all(domain, id);
  };
  const hasAnyRemoteLaunchStmt = db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.remoteLaunch' LIMIT 1");
  const totalChangesStmt = db.prepare('SELECT total_changes() AS n');
  let cachedLaunchWm = -1;
  let cachedLaunchTc = -1;
  let cachedHasLaunch: boolean | undefined;
  const hasRemoteLaunch = () => {
    if (staticSnapshot && cachedHasLaunch !== undefined) return cachedHasLaunch;
    const wm = staticSnapshot ? 0 : watermark(db);
    const tc = !staticSnapshot && db.isTransaction ? Number(totalChangesStmt.get()!.n) : 0;
    if (cachedHasLaunch === undefined || (!staticSnapshot && (wm !== cachedLaunchWm || tc !== cachedLaunchTc))) {
      cachedLaunchWm = wm;
      cachedLaunchTc = tc;
      cachedHasLaunch = hasAnyRemoteLaunchStmt.get() !== undefined;
    }
    return cachedHasLaunch;
  };
  const read = <T>(domain: string, id: string): T | undefined => {
    const row = byKey.get(domain, id);
    return row && JSON.parse(String(row.value_json)) as T;
  };
  const tx = { world, readRow({ domain, id }: { domain: string; id: string }) {
    const row = byKey.get(domain, id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };

  function readRoleEvidence(role: RoleAddress, round: RoundRef, reader: Reader) {
    if (!hasRemoteLaunch()) return;
    const id = round.attemptId;
    const launch = read<Launch>('execution.remoteLaunch', id);
    if (!launch || !equal(role, round.role) || !equal(round, launch.permit.binding.round)) return;
    const attempt = read<RoundAttempt>('occupancy.attempt', id);
    const intent = read<MailIntent>('execution.mailIntent', id);
    if (!attempt || !intent || !equal(round, attempt.binding.round) || !equal(round, intent.round) ||
        !canReadCause(intent.causeId, reader) || intent.messageIds.some(messageId => !reader.mailIsVisible(messageId))) return;
    const { execution, accountRef } = launch.permit.binding;
    const bindingScope = readExecutionScope(world.worldId, launch.permit.binding);
    const { consumptionId } = launch.permit;
    const trust = readWorldTrust(tx, execution);
    const current = trust?.peer.mode === 'executor' ? peerObservation(execution, world, trust) : undefined;
    const connected = current && { state: current.state, reason: current.reason, connectionGeneration: current.connectionGeneration,
      observedAtMs: current.observedAtMs, ...(trusted && { queuedLaunchIds: current.queuedLaunchIds,
        activeSessions: current.activeSessions, availableMemoryBytes: current.availableMemoryBytes, reservedBytes: current.reservedBytes }) };

    const archives = byRound('artifacts.remoteArchive', '$.origin.round.attemptId', id).flatMap(row => {
      const { origin, stream, contiguousThrough, gaps, commitSequence } = JSON.parse(String(row.value_json)) as RemoteArchiveACK;
      if (!equal(origin, { round, execution, tree: launch.tree })) return [];
      return [{ stream, contiguousThrough, executorMayReclaimThrough: contiguousThrough, gaps, commitSequence }];
    });
    const deliveries = byRound('assignments.remoteDelivery', '$.remoteSource.origin.round.attemptId', id).flatMap(row => {
      const { deliveryId, assignmentId, remoteSource } = JSON.parse(String(row.value_json)) as DeliveryLink;
      const delivery = read<Delivery>('assignments.delivery', deliveryId);
      const receipt = read<DeliveryReceipt>('artifacts.deliveryReceipt', deliveryId);
      const assignment = read<Assignment>('assignments.assignment', assignmentId);
      if (!delivery || delivery.assignmentId !== assignmentId || !receipt || !assignment || !equal(remoteSource.origin, { round, execution, tree: launch.tree }) ||
          remoteSource.consumptionId !== consumptionId || !reader.canReadId(assignmentId) ||
          !reader.canReadId(deliveryId) || !reader.mailIsVisible(assignment.origin.messageId) ||
          !reader.mailIsVisible(delivery.mail.messageId)) return [];
      const proof = receipt.received;
      const attachments = receipt.attachments.filter(asset => canReadAsset(reader, asset));
      const received = proof && ('asset' in proof
        ? canReadAsset(reader, proof.asset) && { asset: proof.asset, byteLength: proof.byteLength }
        : { commit: proof.commit, ref: proof.ref });
      return [{ deliveryId, assignmentId, originalRequestId: remoteSource.originalRequestId, mail: delivery.mail,
        ...(attachments.length && { attachments }), ...(received && { received }) }];
    });

    const audits = byRound('privacy.injectionAudit', '$.attemptId', id).map(row => {
      const audit = JSON.parse(String(row.value_json)) as InjectionAudit;
      return { result: audit.result, ...(trusted && { auditId: audit.auditId, authorizationVersion: audit.authorizationVersion,
        decisionId: audit.decisionId, resourceKind: audit.scope.resourceKind ?? 'credential', credentialRef: audit.scope.credentialRef }) };
    });
    const approvals = byRound('approvals.action', '$.binding.originalAction.round.attemptId', id).flatMap(row => {
      const action = JSON.parse(String(row.value_json)) as ManagedAction;
      const binding = action.binding;
      const { actionId } = binding;
      if (!equal(binding.originalAction.round, round) || !reader.canReadAction(actionId) || !reader.canReadSourceRef(id, binding.originalAction.sourceId)) return [];
      const approval = read<StoredApproval>('approvals.approval', approvalIdFor(actionId));
      const result = read<ActionResult>('approvals.result', actionId);
      const decision = approval?.decisionId ? read<ApprovalDecision>('approvals.decision', approval.decisionId) : undefined;
      const originalRequestId = binding.request.kind === 'vendor' ? binding.request.vendorRequestId : binding.request.requestId;
      return [{ actionId, originalRequestId, approvalState: approval?.state, effect: result?.state,
        ...(trusted && { decisionId: decision?.decisionId, consumptionId: approval?.consumptionId,
          ruleVersion: binding.ruleVersion }) }];
    });
    const postings = byRound('budget.posting', '$.consumptionId', consumptionId).map(row => {
      const { scope, kind, amount, basis, pricingVersion } = JSON.parse(String(row.value_json)) as BudgetPosting;
      return { scope, kind, amount, basis: basis.kind, basisReason: basis.reason, pricingVersion };
    });
    const reservation = read<StoredReservation>('budget.reservation', launch.permit.intentId);
    const reconciliation = read<{ decision: Reconciliation; externalEffect: Pick<Reconciliation, 'state'> }>(
      'execution.reconciliation', JSON.stringify([id, intent.intentId, null]));

    return { commandId: intent.commandId, round, world, execution, tree: launch.tree,
      lookup: { method: 'activity.query', params: { roleId: role.roleId }, eventCommandId: intent.commandId },
      launchRequestId: launch.header.requestId, launchConnectionGeneration: launch.header.connectionGeneration,
      connection: connected ?? { state: 'unknown', reason: trust?.paired === false ? 'trustRevoked' : 'connectionNotObserved' },
      roundState: attempt.state, inputState: attempt.inputState, mailIds: intent.messageIds,
      ...(reconciliation && equal(reconciliation.decision.round, round) && reconciliation.decision.originalRequestId === intent.intentId && { reconciliation: { state: reconciliation.decision.state, effect: reconciliation.externalEffect.state } }),
      billing: { consumptionId, ...bindingScope, accountRef, state: reservation?.state,
        currency: reservation?.currency, netMicros: reservation?.netMicros, reservedMicros: reservation?.reservedMicros,
        estimateBasis: reservation?.basis, pricingVersion: reservation?.pricingVersion, postings }, archives,
      segmentRelease: 'unknown', audits: [...audits, ...browserAudits(round, execution, bindingScope)], approvals, deliveries };
  }

  function canReadCause(id: string, reader: Reader) {
    return read<Message>('conversations.message', id) ? reader.mailIsVisible(id) : reader.canReadAction(id);
  }
  function canReadAsset(reader: Reader, { version }: ScopedArtifactRef) {
    return reader.canReadId(version.artifactId) && reader.canRead({ holder: version.holder, sourceId: version.artifactId });
  }
  function peerObservation(address: InstanceAddress, scope: WorldAddress, trust: ReturnType<typeof readWorldTrust>) {
    const observed = read<DeviceObservation>('devices.observation', peerId(address));
    return trust?.paired && observed && observed.trustVersion === trust.version &&
      observed.connectionGeneration === trust.connectionGeneration &&
      !checkPeerIdentity(trust.peer, observed.peer, scope) ? observed : undefined;
  }
  function browserAudits(round: RoundRef, execution: InstanceAddress, scope: ExecutionScope) {
    const selection = read<GrantSelection>('execution.peerGrantSelection', round.attemptId);
    if (!selection || !equal(readExecutionScope(world.worldId, selection), scope) ||
        !sameWorld(selection.world, world) || !equal(selection.execution, execution) || !equal(selection.round, round)) return [];
    const installed = readInstalledPresets(tx);
    const allowed = installed.length > 0
      ? (scope.scope === 'world' ? canCarryCredentialGrant(installed, { kind: 'world' }) : readNodeScopeCapabilities(tx, scope.scopeId)?.canCarryCredential ?? false)
      : scope.scope === 'node';
    if (!allowed) return [];
    return selection.resources.filter(resource => resource.resourceKind === 'browserIdentity').map(({ credentialRef, version }) => {
      const grant = tx.readRow(grantRef({ ...scope, execution, credentialRef, resourceKind: 'browserIdentity' }));
      const result = (grant?.version ?? 0) !== version ? 'grantChanged'
        : grant?.value.granted === true ? browserRuntimeReason : 'notGranted';
      return { resourceKind: 'browserIdentity', result, ...(trusted && { credentialRef, authorizationVersion: grant?.version ?? 0 }) };
    });
  }
  function deliveryEvent(event: ActivityEvent, reader: Reader, firstPage: boolean) {
    const historical = event.data as unknown as PeerDeliveryEvidence;
    const mail = historical.mail;
    if (!mail?.source || !mail.target) return;
    const sent = sameWorld(mail.source, world);
    if (!sent && !sameWorld(mail.target, world)) return;
    const id = sent ? peerOutboxKey(mail) : peerCommandKey(mail);
    const sentLetter = sent ? read<PeerSentLetter>('devices.peerSentLetter', id) : undefined;
    const letter = sent ? undefined : read<PeerFiledLetter>('devices.peerLetter', id);
    const messageId = sentLetter?.messageId ?? letter?.messageId;
    if (!messageId || !reader.mailIsVisible(messageId)) return;
    const visibleAttachments = (items?: PeerAttachmentEvidence[]) => items?.filter(({ asset }) => canReadAsset(reader, asset));
    if (!firstPage) {
      const attachments = visibleAttachments(historical.attachments);
      return attachments ? { ...event, data: { ...event.data, attachments } } : event;
    }

    const domain = sent ? 'devices.peerOutbox' : 'devices.peerInbox';
    const storedMail = read<PeerMailRecord>(domain, id);
    const position = db.prepare(`SELECT p.stream_id,w.confirmed_through FROM peer_mail_positions p
      LEFT JOIN peer_mail_watermarks w USING(domain,stream_id) WHERE p.domain=? AND p.command_key=?`).get(domain, id);
    if (!storedMail || !position) return;
    const gaps = db.prepare('SELECT first_missing,last_missing FROM peer_mail_gaps WHERE domain=? AND stream_id=? ORDER BY first_missing')
      .all(domain, String(position.stream_id)).map(gap => ({ first: Number(gap.first_missing), last: Number(gap.last_missing) }));
    const state = sent ? read<PeerSendEvidence>('devices.peerSendState', id) : undefined;
    const completedPosition = sent ? state?.completedPosition : letter?.completedPosition;
    const waitingForPeer = sent && storedMail.targetCommitSequence === undefined && !state?.permanentError && state?.status !== 'cancelled' && state?.status !== 'confirmed';
    const waitingReason = waitingForPeer && state ? sendWaitingReason(tx, mail, state.status) : undefined;
    const message = read<Message>('conversations.message', messageId);
    const roles = completedPosition ? undefined : sent ? state?.roles : message?.recipients.flatMap(recipient => {
      if (!sameWorld(recipient, world)) return [];
      const receipt = roleDelivery(db, recipient, message);
      return receipt && letter ? [{ ...receipt, messageId: letter.sourceMessageId }] : [];
    });
    const attachments = visibleAttachments(state?.attachments ?? letter?.attachments ??
      sentLetter?.attachments.map(({ asset }) => ({ asset, state: 'pending' })));
    const evidence: PeerDeliveryEvidence = { mail: storedMail, confirmedThrough: Number(position.confirmed_through ?? 0), gaps,
      ...(completedPosition ? { state: 'processed' as const, completedPosition } : { state: 'inFlight' as const }),
      ...(sent && { waitingForPeer }), ...(state && { sendStatus: state.status }), ...(waitingReason && { waitingReason }),
      ...(roles && { roles }), ...(attachments && { attachments }) };
    return { ...event, data: evidence };
  }

  function projectEvent(event: ActivityEvent, reader: Reader, firstPage: boolean) {
    if (event.kind === 'devices.deliveryChanged') return deliveryEvent(event, reader, firstPage);
    if (firstPage && event.kind === 'round.dispatch' && typeof event.data.attemptId === 'string' && 'roleId' in event.target) {
      if (!hasRemoteLaunch()) return event;
      const intent = read<MailIntent>('execution.mailIntent', event.data.attemptId);
      if (intent && intent.commandId === event.commandId) {
        const evidence = readRoleEvidence(event.target as RoleAddress, intent.round, reader);
        if (evidence) return { ...event, data: { ...event.data, remoteExecution: evidence } };
      }
    }
    return event;
  }
  return { readRoleEvidence, projectEvent };
}
