import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { registered } from '@rawdesk/artifact-store/delivery';
import { mayDeliver, readClaim, readState } from '@rawdesk/assignments/work';
import { assignmentRevision, needsExecutionDelivery } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, DomainChanges, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { isLocalOwner } from '@rawdesk/command-runtime/session-caller';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import { canonicalJson, readExecutionScope, type WorldAddress, type Receipt, type RoleAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameWorld, sameInstance } from '@rawdesk/contracts/devices';
import { getValidator as deviceValidator } from '@rawdesk/contracts/devices/validate';
import type { RemoteLaunchPermit, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment, AssignmentState, Delivery, DeliverParams, LastRework, SourceReview, RegisterExecutionFileParams, ScopedArtifactRef, SessionToken, Worktree } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { broker } from './broker.js';
import { hasOriginalPermitUse } from './peer-approval.js';
import { launchRef, placementTrustError } from './peer-placement.js';
import { abandonedRequest } from './provider-requests.js';
import { intentRef, put, type MailIntent } from './wake.js';

type Launch = RemoteLaunchPermit;
export type ExecutionFile = { asset: ScopedArtifactRef; contentRef: string; byteLength: number; assignmentId: string };
type Verified = Pick<ExecutionFile, 'asset' | 'contentRef' | 'byteLength'>;
type GitReceipt = { ref: string; commit: string };
type Args = RegisterExecutionFileParams | DeliverParams;
type Caller = AuthenticatedCaller & { session?: SessionToken };
const validate: (wire: unknown) => boolean = deviceValidator();
export const executionFileRef = (asset: ScopedArtifactRef) => ({ domain: 'artifacts.executionFile', id: canonicalJson(asset) });
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const conflict = (): never => { throw localFailure('WRITE_CONFLICT'); };
const denied = (): never => { throw localFailure('ACCESS_DENIED'); };
const row = (ref: { domain: string; id: string }, value: Record<string, unknown>) => ({ ref, expectedVersion: 0, next: { version: 1, value } });
type View = ReturnType<typeof openRoleActivityRead>;

// The registration stays bound to its original assignment. Reads and returns must
// check the same source letters, including earlier deliveries of this exact version.
export function executionFileDeliveries(db: DatabaseSync, tx: Pick<TransactionReader, 'readRow'>, view: View,
  source: Assignment, asset: ScopedArtifactRef) {
  if (!view.canReadId(asset.version.artifactId) || !view.canReadId(source.assignmentId) ||
      !view.mailIsVisible(source.origin.messageId)) return denied();
  const deliveries: Delivery[] = [];
  for (const r of db.prepare("SELECT id,value_json FROM current_rows WHERE domain='artifacts.deliveryReceipt' AND value_json->>'$.assignmentId'=?").iterate(source.assignmentId)) {
    const link = JSON.parse(String(r.value_json));
    if (!link.attachments?.some((item: ScopedArtifactRef) => equal(item, asset))) continue;
    const delivery = tx.readRow({ domain: 'assignments.delivery', id: link.deliveryId })?.value as Delivery | undefined;
    if (r.id !== link.deliveryId || !delivery || delivery.assignmentId !== source.assignmentId ||
        !equal(delivery.mail.role, source.origin.role) || delivery.mail.conversationId !== source.origin.conversationId ||
        !view.canReadId(delivery.deliveryId) || !view.mailIsVisible(delivery.mail.messageId)) return denied();
    deliveries.push(delivery);
  }
  return deliveries;
}

function dispatchedFor(db: DatabaseSync, tx: TransactionReader, source: Assignment, target: Assignment) {
  const dispatch = db.prepare(`SELECT s.event_json ->> '$.causeId' AS cause FROM events s JOIN events t
    ON t.event_id=? AND t.event_json ->> '$.kind'='assignments.dispatched' AND t.commit_sequence < s.commit_sequence
    WHERE s.event_id=? AND s.event_json ->> '$.kind'='assignments.dispatched' AND s.event_json ->> '$.commandId'=?`)
    .get(target.assignmentId, source.assignmentId, source.dispatchCommandId);
  if (!dispatch) return false;
  if (dispatch.cause !== null) return dispatch.cause === target.assignmentId;

  // delegate has no causeId. Use the round recorded by the writer at dispatch,
  // never the current session, proximity in time, or a shared folder alone.
  const id = originalId({ holder: tx.world, sourceId: source.assignmentId });
  const original = tx.readRow({ domain: 'memory.original', id });
  const round = original?.value.round as RoundRef | undefined;
  const attemptId = original ? round?.attemptId : db.prepare(`SELECT attempt_id FROM memory_pending_sources
    WHERE category='assignment' AND record_id=? AND message_id=?`).get(id, source.origin.messageId)?.attempt_id;
  if (typeof attemptId !== 'string') return false;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  return !!intent && equal(intent.round.role, source.origin.role) && (!original || equal(intent.round, round)) &&
    intent.causeId === target.origin.messageId && intent.messageIds.includes(target.origin.messageId);
}

function returnEvidence(db: DatabaseSync, tx: TransactionReader, caller: Caller, role: RoleAddress, view: View,
  target: Assignment, file: ExecutionFile) {
  const source = tx.readRow({ domain: 'assignments.assignment', id: file.assignmentId })?.value as Assignment | undefined;
  const state = readState(tx, target.assignmentId);
  const token = caller.session;
  if (caller.principal !== 'role' || !token || !source || !equal(source.origin.role, role) ||
      (state ? state.status !== 'claimed' || !equal(state.assignee, role) : !equal(target.offeredTo, role)) ||
      !sameWorld(target.origin.role, tx.world) || !equal(source.workspace, target.workspace) ||
      !equal(readExecutionScope(tx.world.worldId, source), file.asset.scope) ||
      (token.scope !== 'world' && !equal(readExecutionScope(tx.world.worldId, token), file.asset.scope)) ||
      !dispatchedFor(db, tx, source, target)) return denied();
  const from = assignmentRevision(tx, source.assignmentId), to = assignmentRevision(tx, target.assignmentId);
  if (!from?.acceptedDeliveryId || !to || to.acceptedDeliveryId) return denied();
  const assignee = readState(tx, source.assignmentId)?.assignee ?? source.offeredTo;
  const accepted = tx.readRow({ domain: 'assignments.delivery', id: from.acceptedDeliveryId })?.value as Delivery | undefined;
  const delivered = (d: Delivery) => {
    // Collection removes roundDelivery. The writer's original retains the
    // committed sender, recipient set and link to this exact delivery.
    const mail = tx.readMessageOrigin?.(d.mail.messageId);
    return d.assignmentId === source.assignmentId && equal(d.mail.role, role) &&
      d.mail.conversationId === source.origin.conversationId && equal(d.sender.role, assignee) &&
      (d.stateVersion ?? 0) === from.stateVersion && view.canReadId(d.deliveryId) && view.mailIsVisible(d.mail.messageId) &&
      mail?.sourceId === d.deliveryId && mail.causeKind === 'assignment' && mail.causeId === source.assignmentId &&
      mail.commandId === d.commandId && mail.conversationId === d.mail.conversationId && sameInstance(mail.holder, tx.world) &&
      equal(mail.sender, d.initiator) && mail.recipients.some(recipient => equal(recipient, role));
  };
  if (!accepted || !delivered(accepted)) return denied();
  const matches = executionFileDeliveries(db, tx, view, source, file.asset).filter(delivered);
  if (!matches[0]) return denied();
  // Only the writer may attest a return. Pin the exact observations across
  // file verification, including whether this file was in the earlier version.
  const id = source.assignmentId;
  const previous = tx.readRow({ domain: 'assignments.lastRework', id })?.value as LastRework | undefined;
  let rework;
  if (previous && previous.assignmentVersion < from.version && previous.deliveryId !== accepted.deliveryId &&
      view.mailIsVisible(previous.messageId)) {
    const prior = tx.readRow({ domain: 'assignments.delivery', id: previous.deliveryId })?.value as Delivery | undefined;
    if (prior && delivered(prior)) {
      const order = db.prepare(`SELECT file.commit_sequence > r.commit_sequence AS later FROM current_rows r
        JOIN current_rows file ON file.domain='artifacts.executionFile' AND file.id=?
        WHERE r.domain='assignments.lastRework' AND r.id=?`).get(executionFileRef(file.asset).id, id);
      rework = { deliveryId: previous.deliveryId, assignmentVersion: previous.assignmentVersion,
        included: matches.some(d => d.deliveryId === previous.deliveryId), registeredAfter: order?.later === 1 };
    }
  }
  return { from, to, deliveryId: accepted.deliveryId, proofId: matches[0].deliveryId,
    claimed: equal(readClaim(tx, id)?.claimant.role, accepted.sender.role),
    included: matches.some(d => d.deliveryId === accepted.deliveryId), rework };
}

type ReturnedFile = ExecutionFile & { evidence?: ReturnType<typeof returnEvidence> };

// Store indexes relative to this immutable receipt. Never copy source letters,
// review text or unrelated child assignments to the recipient.
function sourceReviews(files: ReturnedFile[]) {
  const sources = new Map<string, SourceReview>();
  files.forEach(({ assignmentId, evidence }, index) => {
    if (!evidence) return;
    const { deliveryId, rework, claimed } = evidence;
    let source = sources.get(assignmentId);
    if (!source) {
      source = { assignmentId, deliveryId, claimed, acceptanceId: 'accept:' + deliveryId,
        attachmentIndexes: [], acceptedAttachmentIndexes: [],
        ...(rework && { rework: { deliveryId: rework.deliveryId, assignmentVersion: rework.assignmentVersion,
          previousAttachmentIndexes: [], registeredAfterIndexes: [] } }) };
      sources.set(assignmentId, source);
    }
    source.attachmentIndexes.push(index);
    if (evidence.included) source.acceptedAttachmentIndexes.push(index);
    if (rework?.included) source.rework?.previousAttachmentIndexes.push(index);
    if (rework?.registeredAfter) source.rework?.registeredAfterIndexes.push(index);
  });
  return [...sources.values()];
}

export function executionDeliveries(options: Start, world: WorldAddress, db: DatabaseSync, commit: Commit, writer: TransactionPort,
  transfer = (request: object) => broker<Verified | GitReceipt>(options, { peerDelivery: request })) {
  const root = join(options.endpoint.instanceRoot, 'worlds', 'world-' + encodeURIComponent(world.worldId), 'artifacts');
  const host = { deviceId: world.deviceId, instanceId: world.instanceId };
  function plan(tx: TransactionReader, wire: WireCommandEnvelope, caller: Caller) {
    const p = wire.params as Args, role = wire.target as RoleAddress;
    const assignment = tx.readRow({ domain: 'assignments.assignment', id: p.assignmentId })?.value as Assignment | undefined;
    if (!sameWorld(role, world)) return denied();
    if (!assignment) {
      if ('executionFile' in p || !sameInstance(caller.source, host) || p.attachments?.length) return denied();
      return;
    }
    if (!('executionFile' in p) && !needsExecutionDelivery(tx, wire, caller, assignment)) return;
    if (!validate(wire)) throw localFailure('INVALID_ARGUMENT');
    const scope = readExecutionScope(world.worldId, assignment);
    const attachmentFiles = (view: View, attachments: ScopedArtifactRef[] = []) => {
      return attachments.map(asset => {
        const saved = tx.readRow(executionFileRef(asset))?.value as ExecutionFile | undefined;
        if (!saved || !equal(saved.asset, asset) || !equal(asset.scope, scope) || !sameInstance(asset.version.holder, host) ||
            !view.canReadId(asset.version.artifactId)) return denied();
        if (saved.assignmentId === assignment.assignmentId) return saved;
        return { ...saved, evidence: returnEvidence(db, tx, caller, role, view, assignment, saved) };
      });
    };
    const seat = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
    const launch = typeof seat?.attemptId === 'string' ? tx.readRow(launchRef(seat.attemptId))?.value as Launch | undefined : undefined;
    if (sameInstance(caller.source, host) && seat?.execution && sameInstance(seat.execution as typeof host, host) && !launch) {
      // A local session has no remote launch permit. Pin the live seat, registered assignment
      // directory and token on both sides of the asynchronous snapshot.
      const token = caller.session;
      const state = tx.readRow({ domain: 'assignments.state', id: assignment.assignmentId })?.value as AssignmentState | undefined;
      if (!seat || !seat.attemptId || caller.principal !== 'role' || !token || token.revoked ||
          !equal(token.role, role) || caller.subjectId !== role.roleId || !sameInstance(token.execution, host) ||
          token.sessionId !== seat.sessionId || token.occupancyGeneration !== seat.occupancyGeneration ||
          caller.sourceGeneration !== token.occupancyGeneration ||
          !equal(token, tx.readRow({ domain: 'session.token', id: token.tokenDigest })?.value) ||
          (token.scope !== 'world' && !equal(readExecutionScope(world.worldId, token), scope)) ||
          assignment.workspace.ownerDeviceId !== host.deviceId ||
          (state ? state.status !== 'claimed' || !equal(state.assignee, role) : !equal(assignment.offeredTo, role))) return denied();
      const view = openRoleActivityRead(db, { world }, { author: { ...world, kind: 'role', subjectId: caller.subjectId }, trustedOwner: false });
      if (!view.canReadId(assignment.assignmentId) || !view.mailIsVisible(assignment.origin.messageId)) return denied();
      const key = JSON.stringify([seat.attemptId, wire.commandId]);
      const input = digest([wire, token.sessionId, token.occupancyGeneration, seat.attemptId, assignment.workspace]);
      const request = { world, localWorkspace: assignment.workspace, scope, assignmentId: p.assignmentId, commandId: wire.commandId };
      const base = { key, input, remoteSource: undefined, legacy: [] };
      if ('executionFile' in p) {
        const asset = { scope, version: { holder: host, artifactId: digest([scope, p.assignmentId, host, p.executionFile]),
          version: 1, digest: p.executionFile.digest } };
        return { ...base, request: { ...request, file: p.executionFile }, attachments: [], expectedAsset: asset };
      }
      const files = attachmentFiles(view, p.attachments);
      return { ...base, request: { ...request, destination: undefined }, attachments: files };
    }
    if (!launch) return conflict();
    const { permit, tree } = launch, { round, execution } = permit.binding;
    const permitScope = readExecutionScope(world.worldId, permit.binding);
    if (!equal(round.role, role) || scope.worldId !== world.worldId ||
        (permitScope.scope === 'node' && !equal(permitScope, scope)) ||
        !equal(seat?.sessionId, round.sessionId) || seat?.occupancyGeneration !== round.occupancyGeneration ||
        !hasOriginalPermitUse(tx, launch) || sameInstance(execution, host) ||
        placementTrustError(tx, execution) || abandonedRequest(tx, round, permit.intentId)) return denied();
    if (!isLocalOwner(caller, world)) {
      const token = caller.session;
      if (caller.principal !== 'role' || !token || token.revoked || !equal(token.role, role) || caller.subjectId !== role.roleId ||
          caller.sourceGeneration !== round.occupancyGeneration || token.occupancyGeneration !== round.occupancyGeneration ||
          token.sessionId !== round.sessionId || !equal(token.tree, tree) || !sameInstance(caller.source, execution) ||
          !sameInstance(token.execution, execution) || !equal(token, tx.readRow({ domain: 'session.token', id: token.tokenDigest })?.value)) return denied();
    }
    const view = openRoleActivityRead(db, { world }, { author: { ...world, kind: caller.principal, subjectId: caller.subjectId },
      trustedOwner: isLocalOwner(caller, world) });
    if (!view.canReadId(assignment.assignmentId) || !view.mailIsVisible(assignment.origin.messageId)) return denied();
    if (!('executionFile' in p)) {
      const state = tx.readRow({ domain: 'assignments.state', id: assignment.assignmentId })?.value as AssignmentState | undefined;
      if (!mayDeliver(assignment, readClaim(tx, assignment.assignmentId), state, role)) {
        throw { error: { ...localFailure('WRITE_CONFLICT', wire.commandId, 'assignment.assignee').error, retry: 'reconcileFirst' } };
      }
    }
    const request = { world, launch, assignmentId: assignment.assignmentId, commandId: wire.commandId, scope };
    const remoteSource = { origin: { round, execution, tree }, originalRequestId: wire.commandId, consumptionId: permit.consumptionId };
    const key = JSON.stringify([round.attemptId, wire.commandId]);
    const input = digest([wire, caller.principal, caller.subjectId, caller.source, caller.sourceGeneration, remoteSource]);
    if ('executionFile' in p) {
      const asset = { scope, version: { holder: host, artifactId: digest([scope, p.assignmentId, execution, p.executionFile]),
        version: 1, digest: p.executionFile.digest } };
      return { key, input, remoteSource, request: { ...request, file: p.executionFile }, attachments: [], legacy: [], expectedAsset: asset };
    }
    const files = attachmentFiles(view, p.attachments);
    const legacy = p.artifacts.map(ref => {
      const file = registered(tx, ref);
      if (!file || file.assignmentId !== p.assignmentId || !sameInstance(ref.holder, host) ||
          !view.canReadId(ref.artifactId) || !/^(?:world-)?[a-f0-9]{64}\/[a-f0-9]{64}$/.test(file.contentRef) ||
          !file.contentRef.endsWith('/' + ref.digest)) return conflict();
      return file;
    });
    let destination;
    if (p.reported?.commit || p.reported?.pullRequest) {
      const trees = db.prepare("SELECT value_json FROM current_rows WHERE domain='workspaces.worktree' AND value_json->>'$.assignmentId'=?")
        .all(assignment.assignmentId).map(r => JSON.parse(String(r.value_json)) as Worktree).filter(t => sameInstance(t.holder, host));
      const repos = new Map(trees.map(t => [canonicalJson(t.repository.workspace), t.repository.workspace]));
      if (repos.size > 1) return conflict();
      const repo = repos.values().next().value ?? assignment.workspace;
      if (repo.ownerDeviceId !== host.deviceId) return conflict();
      destination = { holder: host, rootId: repo.rootId, relativePath: repo.relativePath };
    }
    return { key, input, remoteSource, attachments: files, legacy, request: { ...request, destination,
      commit: p.reported?.commit, pullRequest: p.reported?.pullRequest } };
  }
  type Plan = NonNullable<ReturnType<typeof plan>>;
  const prepared = new Map<string, { plan: Plan; proof: Verified | GitReceipt | undefined }>();
  async function verifyFile(file: Verified) {
    if (!Number.isSafeInteger(file.byteLength) || file.byteLength < 0 || !/^chunks\/upload-[a-f0-9]{64}\/[a-f0-9]{64}$/.test(file.contentRef) ||
        !file.contentRef.endsWith('/' + file.asset.version.digest) || !sameInstance(file.asset.version.holder, host)) return conflict();
    await verifyBytes(file.contentRef, file.byteLength, file.asset.version.digest);
  }
  async function verifyBytes(contentRef: string, byteLength: number, expected: string) {
    const sha = createHash('sha256');
    let size = 0;
    try {
      for await (const bytes of createReadStream(join(root, contentRef))) { sha.update(bytes); size += bytes.length; }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return conflict();
      throw error;
    }
    if (size !== byteLength || sha.digest('hex') !== expected) return conflict();
  }
  function recheck(tx: TransactionReader, wire: WireCommandEnvelope, caller: Caller) {
    const current = plan(tx, wire, caller);
    if (!current) return conflict();
    const ready = prepared.get(current.key);
    if (!ready || !equal(current, ready.plan) || tx.readRow({ domain: 'execution.deliveryIntent', id: current.key })?.value.input !== current.input) return conflict();
    return ready;
  }
  function record(tx: TransactionReader, wire: WireCommandEnvelope, caller: Caller, delivery: Delivery): DomainChanges {
    const { plan: current, proof } = recheck(tx, wire, caller);
    const original = { domain: 'assignments.remoteDeliveryRequest', id: current.key };
    if (tx.readRow(original)) return conflict();
    const link = { deliveryId: delivery.deliveryId, assignmentId: delivery.assignmentId, remoteSource: current.remoteSource };
    const attachments = current.attachments.map(f => f.asset);
    const reviews = sourceReviews(current.attachments);
    return { rows: [...(current.remoteSource ? [row(original, { deliveryId: delivery.deliveryId }), row({ domain: 'assignments.remoteDelivery', id: delivery.deliveryId }, link)] : []),
      row({ domain: 'artifacts.deliveryReceipt', id: delivery.deliveryId },
        { deliveryId: delivery.deliveryId, assignmentId: delivery.assignmentId, attachments,
          ...(reviews.length && { sourceReviews: reviews }), ...(proof && { received: proof }) })] };
  }
  async function prepare(wire: WireCommandEnvelope, caller: Caller, run: () => Receipt) {
    const admitted = commit('execution.prepareDelivery', tx => {
      if (tx.findReceipt({ worldId: world.worldId, sourceDeviceId: caller.source.deviceId, principal: caller.principal,
        subjectId: caller.subjectId, sourceGeneration: caller.sourceGeneration, commandId: wire.commandId })) return;
      const current = plan(tx, wire, caller);
      if (!current) return;
      const ref = { domain: 'execution.deliveryIntent', id: current.key }, intent = tx.readRow(ref);
      if (intent && (intent.value.input !== current.input || digest(intent.value.request) !== digest(current.request))) return conflict();
      if (!intent) put(tx, ref, { input: current.input, ...(current.remoteSource && { remoteSource: current.remoteSource }), request: current.request });
      const existing = current.expectedAsset && tx.readRow(executionFileRef(current.expectedAsset))?.value as ExecutionFile | undefined;
      if (existing && existing.assignmentId !== current.request.assignmentId) return conflict();
      return { current, existing };
    });
    if (!admitted) return run();
    const { current, existing } = admitted, r = current.request;
    let proof;
    if ('file' in r || r.destination) {
      proof = existing ?? await transfer(r);
      if ('file' in r) {
        if (!('asset' in proof) || !equal(proof.asset, current.expectedAsset)) return conflict();
        await verifyFile(proof);
      } else if (!current.remoteSource || !('commit' in proof) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(proof.commit) ||
          r.commit && proof.commit !== r.commit || proof.ref !== 'refs/heads/rawdesk-delivery/' +
          digest([world, r.assignmentId, current.remoteSource.origin.round.attemptId, wire.commandId])) return conflict();
    }
    for (const file of current.legacy) await verifyBytes(file.contentRef, file.byteLength, file.ref.digest);
    for (const file of current.attachments) await verifyFile(file);
    prepared.set(current.key, { plan: current, proof });
    try { return run(); } finally { prepared.delete(current.key); }
  }
  async function register(wire: WireCommandEnvelope, caller: Caller) {
    const handler: CommandHandler = { decide(tx) {
      const { proof } = recheck(tx, wire, caller);
      if (!proof || !('asset' in proof)) return conflict();
      const ref = executionFileRef(proof.asset), saved = tx.readRow(ref);
      if (saved && (saved.value.assignmentId !== wire.params.assignmentId || !equal(saved.value.asset, proof.asset))) return conflict();
      return { status: 'applied', result: proof.asset, changes: { rows: saved ? [] : [row(ref, { ...proof, assignmentId: wire.params.assignmentId })] } };
    } };
    return prepare(wire, caller, () => execute(writer, wire, caller, handler));
  }
  return { record, prepare, register };
}
