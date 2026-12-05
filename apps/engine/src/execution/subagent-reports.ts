import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import type { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { checkHarnessCaller, readCapability, readOpened, type HarnessEvidenceReader, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import { canonicalJson, readExecutionScope } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { checkExecutionFrame, commandForPeer, executionDigest, type ExecutionFrame, type SendEvidence, type SubagentStopReceipt } from '@rawdesk/contracts/harness';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { SessionToken } from '@rawdesk/contracts/work';
import { liveResourceDomain, readResource, recordResource, sameResourceRound, type ResourceEnd, type ResourceRecord } from '@rawdesk/occupancy/live-resources';
import { mapSubagent, readSubagent, type Subagent } from '@rawdesk/occupancy/subagents';
import { ingestReport, InvalidDriverReport } from './ingest.js';
import { currentProviderSession, currentRoundLink, takePermissionReply, witnessedProviderSession } from './provider-requests.js';
import { attemptRef, intentRef, put, type MailIntent } from './wake.js';

const validSubagent = getValidator('#/definitions/SubagentReport');
const vendorRound = (tx: TransactionReader, id: string) =>
  tx.readRow({ domain: 'execution.vendorRound', id })?.value as D.VendorRoundRef | undefined;
const savedHostSession = (tx: TransactionReader, id: string) =>
  tx.readRow({ domain: 'execution.hostSession', id })?.value as D.HostSession | undefined;
const treeExitRef = (sessionId: string, tree: D.TreeRef) => ({ domain: 'occupancy.resourceTreeExit',
  id: JSON.stringify([sessionId, tree.treeId, tree.treeGeneration, tree.launchId]) });
function verifiedExit(tx: TransactionReader, sessionId: string, tree: D.TreeRef): ResourceEnd | undefined {
  const sourceRef = tx.readRow(treeExitRef(sessionId, tree))?.value.sourceRef;
  if (typeof sourceRef === 'string') return { kind: 'verifiedExit', sourceRef };
}

function originalSend(tx: TransactionReader, link: AuthenticatedRoundLink, tree: D.TreeRef, round: D.RoundRef) {
  const id = round.attemptId;
  const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt<'wire'> | undefined;
  const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
  if (!intent || !attempt || attempt.state === 'released' || !equal(round, intent.round) ||
      !equal(attempt.binding.execution, link.peer) || !equal(tree, intent.tree)) return;
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value.permit as D.RoundPermit<'wire'> | undefined;
  if (!permit || !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId })) return;
  return { permit, scope: readExecutionScope(tx.company.companyId, attempt.binding) };
}

function sameVendorHost(a: D.HostSession, b: D.HostSession) {
  return equal(a.tree, b.tree) && a.vendorInstanceId === b.vendorInstanceId;
}

// A completed parent can still have children on the same vendor process.
// The current attempt supplies the live connection, while the child retains
// its own original round and permit.
function servingAttempt(tx: TransactionReader, target: D.VendorRoundRef, original: D.HostSession) {
  const { round } = target;
  const holder = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
  const id = holder?.attemptId;
  if (!holder || typeof id !== 'string' || !equal(holder.role, round.role) || holder.sessionId !== round.sessionId ||
      holder.occupancyGeneration !== round.occupancyGeneration) return;
  if (id === round.attemptId) return id;
  if (!tx.readRow(attemptRef(round.attemptId))?.value.terminalSourceId) return;
  const current = vendorRound(tx, id);
  const session = savedHostSession(tx, id);
  if (session && current && sameVendorHost(original, session) && current.vendorSessionId === target.vendorSessionId &&
      equal(current.round.role, round.role) && current.round.sessionId === round.sessionId &&
      current.round.occupancyGeneration === round.occupancyGeneration) return id;
}

function matchesProvider(tx: TransactionReader, link: AuthenticatedRoundLink, session: D.HostSession, target: D.VendorRoundRef) {
  const id = target.round.attemptId;
  const round = vendorRound(tx, id);
  const original = savedHostSession(tx, id);
  if (!round || !original || !sameResourceRound(round, target)) return false;
  if (equal(original, session)) return true;
  const serving = servingAttempt(tx, round, original);
  return serving !== undefined && currentRoundLink(tx, serving, link) &&
    (witnessedProviderSession(tx, id, session) || witnessedProviderSession(tx, serving, session));
}

function childResource(child: Subagent) {
  return { kind: 'subagent' as const, target: child.target, requestId: child.child.taskId,
    subagentId: child.subagentId, child: child.child };
}

const permissionResource = (child: Subagent, requestId: string) => ({
  kind: 'approval' as const, target: child.target, requestId, subagentId: child.subagentId,
});
const requestResolved = (outcome: unknown) => outcome === 'acknowledged' || outcome === 'rejected' || outcome === 'cancelled';

// Registers under the Task-11 report dispatcher on the company writer. A late
// fact can use the original child mapping even if the carrier addresses B.
export function ingestSubagentReport(db: DatabaseSync, tx: WriteTransaction, budget: ReturnType<typeof createBudgetPort>,
  link: AuthenticatedRoundLink, tree: D.TreeRef, report: D.SubagentReport, occurredAtMs = Date.now(), directChild = false): D.ReportACK {
  if (!validSubagent(report) || checkInboundHeader(link, report.header) || !equal(tree, report.session.tree) ||
      tx.company.deviceId !== link.local.deviceId || tx.company.instanceId !== link.local.instanceId)
    throw new InvalidDriverReport('Invalid child report');
  const { header, ...fact } = report;
  const ref = { domain: 'execution.subagentReceipt', id: JSON.stringify([report.target.round.attemptId, header.requestId]) };
  const fingerprint = createHash('sha256').update(canonicalJson(fact)).digest('hex');
  const previous = tx.readRow(ref)?.value;
  const ack = (commitSequence: number): D.ReportACK => ({ kind: 'driver.reportAck', commitSequence,
    header: { ...header, sender: link.local, receiver: link.peer } });
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw new InvalidDriverReport('Conflicting replayed child report');
    return ack(Number(previous.commitSequence));
  }
  const carrier = originalSend(tx, link, tree, report.target.round);
  if (!carrier) throw new InvalidDriverReport('Report does not address this original send');

  const mapped = matchesProvider(tx, link, report.session, report.target) ? mapSubagent(tx, report, carrier.scope, directChild) : undefined;
  const child = mapped?.subagent;
  const originalSession = child && savedHostSession(tx, child.target.round.attemptId);
  const original = child && originalSession && matchesProvider(tx, link, originalSession, child.target)
    ? originalSend(tx, link, tree, child.target.round) : undefined;
  const requestId = report.requestId;
  const providerRequest = child && requestId ? tx.readRow({ domain: 'execution.providerRequest',
    id: JSON.stringify([child.target.round.attemptId, requestId]) })?.value : undefined;
  const stop = child && readStop(tx, child.subagentId);
  const conflict = (report.event === 'approvalPending' && providerRequest && (providerRequest.form ||
    ((providerRequest.child || providerRequest.answer) && !equal(providerRequest.child, report.child)))) ||
    (report.event === 'stopReply' && (stop?.requestId !== requestId || stop?.send?.state === 'notSent'));
  const wrongUsage = report.event === 'usage' && report.usage?.reading.consumptionId !== original?.permit.consumptionId;
  const resource = child && readResource(tx, childResource(child));
  const conflictingEnd = report.event === 'terminal' && resource?.end?.kind === 'terminal' && resource.end.outcome !== report.terminal;
  if (!mapped || !child || !original || !originalSession || conflict || wrongUsage || conflictingEnd) {
    put(tx, ref, { fingerprint, commitSequence: tx.commitSequence, unpaired: fact, observedAtMs: occurredAtMs });
    return ack(tx.commitSequence);
  }

  const canonical: D.SubagentReport = { ...report, target: child.target, session: originalSession, header: { ...header,
    requestId: JSON.stringify(['subagent', header.requestId, report.target.round.attemptId]) } };
  ingestReport(db, tx, budget, link, tree, canonical, occurredAtMs);
  tx.apply({ rows: mapped.rows });
  const exit = verifiedExit(tx, child.target.round.sessionId, tree);
  const end = report.event === 'terminal' && report.terminal
    ? { kind: 'terminal' as const, sourceRef: report.sourceRef, outcome: report.terminal } : exit;
  // Output, pending callbacks and meter readings alone do not prove liveness.
  // They still occupy the original session until there is terminal/exit evidence.
  tx.apply(recordResource(tx, { ...childResource(child), sourceRef: report.sourceRef,
    state: report.event === 'start' ? 'live' : resource?.resource.state ?? 'unconfirmed' }, end));
  const closed = providerRequest?.closed as Pick<D.VendorReply, 'outcome' | 'sourceRef'> | undefined;
  if (report.event === 'approvalPending' && requestId && !requestResolved(closed?.outcome)) {
    tx.apply(recordResource(tx, { ...permissionResource(child, requestId), child: report.child, sourceRef: closed?.sourceRef ?? report.sourceRef,
      state: closed ? 'unconfirmed' : 'live' }, exit));
  }
  if (report.event === 'usage' && report.usage) tx.apply(budget.recordMeter(tx, { ...report.usage, child: true }, undefined));
  if (report.event === 'stopReply' && stop && report.stopOutcome &&
      (!stop.vendorReply || stop.vendorReply.outcome === 'unconfirmed')) {
    saveStop(tx, { ...stop, vendorReply: { outcome: report.stopOutcome, sourceRef: report.sourceRef } });
  }
  put(tx, ref, { fingerprint, commitSequence: tx.commitSequence, subagentId: child.subagentId,
    target: report.target, session: report.session });
  return ack(tx.commitSequence);
}

// The Task-11 report dispatcher invokes this after persisting the original
// VendorReply. The per-request pairing is authoritative for the child identity.
export function closeChildPermission(tx: WriteTransaction, report: D.VendorReply) {
  const { target, vendorRequestId, sourceRef } = report;
  const identity = { kind: 'approval' as const, target, requestId: vendorRequestId };
  const prior = readResource(tx, identity);
  if (!prior || prior.end || !sameResourceRound(prior.resource.target, target)) return;
  if (requestResolved(report.outcome)) tx.apply(recordResource(tx, prior.resource, { kind: 'terminal', sourceRef }));
  else tx.apply(recordResource(tx, { ...prior.resource, state: 'unconfirmed', sourceRef }));
}

export function takeChildPermissionReply(tx: WriteTransaction, subagentId: string, link: AuthenticatedRoundLink,
  session: D.HostSession, request: D.ApprovalPending, action: LiveManagedAction, childRef: D.SubagentRef, requestId: string, nowMs: number) {
  const child = readSubagent(tx, subagentId);
  const pending = child && readResource(tx, permissionResource(child, request.vendorRequestId));
  if (!child || !pending || pending.end || !equal(pending.resource.child, childRef) ||
      pending.resource.subagentId !== subagentId || !sameResourceRound(child.target, request.target))
    throw new Error('Permission does not belong to this child');
  return takePermissionReply(tx, link, session, request, action, childRef, requestId, nowMs);
}

// Adapters call this with an original target and a task identity they witnessed.
// A launch tool returning a background ID is separate from that task's exit.
export function observeBackgroundTool(tx: WriteTransaction, resource: D.LiveResource & { kind: 'tool' },
  terminalSourceRef?: string) {
  const { attemptId, sessionId } = resource.target.round;
  const original = vendorRound(tx, attemptId);
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  if (!intent || !original || !sameResourceRound(original, resource.target)) throw new Error('Unknown original tool round');
  const end = terminalSourceRef ? { kind: 'terminal' as const, sourceRef: terminalSourceRef } : verifiedExit(tx, sessionId, intent.tree);
  tx.apply(recordResource(tx, { ...resource, target: original }, end));
}

function resourceRecords(db: DatabaseSync, sessionId: string): ResourceRecord[] {
  const end = JSON.stringify([sessionId]);
  const begin = end.slice(0, -1) + ',';
  return db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id>=? AND id<? ORDER BY id')
    .all(liveResourceDomain, begin, end).map(row => JSON.parse(String(row.value_json)) as ResourceRecord);
}

export function sessionResources(db: DatabaseSync, sessionId: string): D.LiveResource[] {
  return resourceRecords(db, sessionId).filter(row => !row.end).map(row => row.resource);
}

// Called after the supervisor verifies the original process identity has exited.
// A disconnect, a timeout, and the end of a round do not call this entry point.
export function releaseExitedResources(db: DatabaseSync, tx: WriteTransaction, sessionId: string, tree: D.TreeRef, sourceRef: string) {
  if (!verifiedExit(tx, sessionId, tree)) put(tx, treeExitRef(sessionId, tree), { sourceRef });
  for (const { resource, end } of resourceRecords(db, sessionId)) {
    const intent = tx.readRow(intentRef(resource.target.round.attemptId))?.value;
    if (!end && equal(intent?.tree, tree)) tx.apply(recordResource(tx, resource, { kind: 'verifiedExit', sourceRef }));
  }
}

type Stop = { childId: string; frame: ExecutionFrame; requestId: string; send?: SendEvidence;
  vendorReply?: { outcome: NonNullable<D.SubagentReport['stopOutcome']>; sourceRef: string } };
const stopRef = (id: string) => ({ domain: 'occupancy.subagentStop', id });
const readStop = (tx: TransactionReader, id: string) => tx.readRow(stopRef(id))?.value as Stop | undefined;
const saveStop = (tx: WriteTransaction, stop: Stop) => put(tx, stopRef(stop.childId), stop);

function stopReceipt(child: Subagent, stop: Stop | undefined, end?: ResourceEnd): SubagentStopReceipt {
  const parent = child.target.vendorRoundId ? child.target : stop?.frame.target ?? child.target;
  const original = { parent, subagentId: child.subagentId };
  if (end?.kind === 'terminal' && end.outcome === 'stopped')
    return { ...original, impact: 'childOnly', state: 'stopped', sourceRef: end.sourceRef };
  const reply = stop?.vendorReply;
  const failure = end?.sourceRef ?? (reply && reply.outcome !== 'acknowledged' ? reply.sourceRef : undefined) ??
    (stop?.send?.state === 'notSent' ? stop.send.sourceRef : undefined);
  if (failure) return { ...original, impact: stop ? 'childOnly' : 'unknown', state: 'unconfirmed', sourceRef: failure };
  if (!stop) return { ...original, impact: 'unknown', state: 'unconfirmed' };
  return { ...original, impact: 'childOnly', state: 'requested', sourceRef: stop.vendorReply?.sourceRef ?? stop.send?.sourceRef ?? stop.requestId };
}

type StopHost = { link: AuthenticatedRoundLink; opened: D.RoundOpenedV2; session?: D.HostSession; child: D.SubagentRef;
  capabilities: D.HarnessCapabilities; evidence: HarnessEvidenceReader; commandVersions?: Readonly<Record<string, number>> };
export type StopMeasurement = { runtime: D.RuntimeIdentity; feature: 'subagent.independentStop'; state: 'supported' | 'unsupported'; sourceRef: string };

export function observedStopHost(db: DatabaseSync, tx: TransactionReader, childId: string, measured?: StopMeasurement): StopHost | undefined {
  const child = readSubagent(tx, childId);
  if (!child) return;
  const attempt = child.target.round.attemptId;
  const key = JSON.stringify([attempt]);
  const row = db.prepare(`SELECT value_json FROM current_rows WHERE domain='execution.report' AND id>=? AND id<?
    AND value_json->>'$.fact.kind'='driver.roundOpenedV2' AND value_json->>'$.fact.target.round.attemptId'=? LIMIT 1`).get(key.slice(0,-1) + ',', key, attempt);
  if (!row) return;
  const { fact, header } = JSON.parse(String(row.value_json));
  const opened: D.RoundOpenedV2 = { ...fact, header };
  const serving = servingAttempt(tx, child.target, opened.session);
  const session = serving && currentProviderSession(tx, serving);
  const peer = tx.readRow({ domain: 'execution.hostCommands', id: opened.session.tree.launchId })?.value;
  if (!session || !peer || !equal(peer.tree, session.tree)) return;
  const unknown = { state: 'unknown' as const };
  const match = measured?.feature === 'subagent.independentStop' && equal(measured.runtime, opened.runtime) && measured.sourceRef ? measured : undefined;
  const versions = peer.commandVersions as Record<string,number>;
  return { opened, session, child: child.child, link: peer.link as AuthenticatedRoundLink,
    commandVersions: versions['harness.stopSubagent'] ? versions : {},
    capabilities: { runtime: opened.runtime, runtimeSourceRef: opened.sourceRef, features: {}, subagents: { start: unknown, output: unknown,
      terminal: unknown, preExecutionApproval: unknown, independentStop: match ? { state: match.state, sourceRef: match.sourceRef } : unknown } },
    evidence: { runtime: ref => ref === opened.sourceRef ? { runtime: opened.runtime, opened } : undefined,
      capability: ref => match && ref === match.sourceRef ? match : undefined } };
}

export function issuedSubagentStop(tx: TransactionReader, id: string, carrier: D.RoundRef, link: AuthenticatedRoundLink) {
  const childId = tx.readRow({ domain: 'execution.childStopRequest', id })?.value.childId;
  if (typeof childId !== 'string') return;
  const stop = readStop(tx, childId);
  const child = readSubagent(tx, childId);
  if (!stop || !child || stop.requestId !== id || readResource(tx, childResource(child))?.end) return;
  const { frame } = stop;
  if (frame.header.engineLaunchId !== link.engineLaunchId || frame.header.connectionGeneration !== link.connectionGeneration ||
      servingAttempt(tx, child.target, frame.session) !== carrier.attemptId || !currentRoundLink(tx, carrier.attemptId, link) ||
      !equal(currentProviderSession(tx, carrier.attemptId), frame.session)) return;
  return frame;
}

type Caller = AuthenticatedCaller & { session?: SessionToken<'wire'> };

// Write the intent before handing the frame to the independently validated host.
// Task-11's caller check uses the current organization control relation.
export function takeSubagentStop(tx: WriteTransaction, request: HarnessRequest<'occupancy.stopSubagent'>, caller: Caller,
  controlsChild: NonNullable<Parameters<typeof checkHarnessCaller>[2]>, host?: StopHost): { receipt: SubagentStopReceipt; frame?: ExecutionFrame } {
  const failure = checkHarnessCaller(request, caller, controlsChild);
  if (failure) throw Object.assign(new Error(failure), { code: failure });
  const mapped = readSubagent(tx, request.params.subagentId);
  const observed = mapped && vendorRound(tx, mapped.target.round.attemptId);
  const child = mapped && observed?.vendorRoundId && sameResourceRound(mapped.target, observed)
    ? { ...mapped, target: observed } : mapped;
  if (!child || !sameResourceRound(child.target, request.params.parent))
    throw Object.assign(new Error('Child does not belong to selected round'), { code: 'WRITE_CONFLICT' });
  const resource = readResource(tx, childResource(child));
  const stop = readStop(tx, child.subagentId);
  if (!resource || resource.end || (stop && stop.send?.state !== 'notSent') || !host)
    return { receipt: stopReceipt(child, stop, resource?.end) };
  const { link, opened, session = opened.session, capabilities, evidence, commandVersions } = host;
  const target = child.target.vendorRoundId ? child.target : opened.target;
  const id = child.target.round.attemptId;
  const context = originalSend(tx, link, opened.session.tree, child.target.round);
  const serving = servingAttempt(tx, child.target, opened.session);
  const runtime = capabilities.runtime;
  const native = host.child;
  const sameChild = native.taskId === child.child.taskId && native.taskGeneration === child.child.taskGeneration &&
    (native.parentTaskId === undefined || (child.parent.kind !== 'round' && (child.child.parentTaskId === undefined ||
      (native.parentTaskId === child.child.parentTaskId && native.parentTaskGeneration === child.child.parentTaskGeneration))));
  if (!context || !sameChild || !sameResourceRound(child.target, opened.target) || !witnessedProviderSession(tx, id, opened.session) ||
      !equal(readOpened(opened, evidence).verifiedRuntime, runtime) || serving === undefined ||
      !equal(currentProviderSession(tx, serving), session) || !currentRoundLink(tx, serving, link) ||
      link.local.deviceId !== tx.company.deviceId || link.local.instanceId !== tx.company.instanceId ||
      !equal(runtime.execution, link.peer) || runtime.accountRef !== context.permit.binding.accountRef ||
      runtime.accountConfigVersion !== context.permit.binding.accountConfigVersion) return { receipt: stopReceipt(child, stop) };
  const unavailable = { parent: target, subagentId: child.subagentId, state: 'cannotStopIndependently' as const };
  const capability = readCapability(capabilities, 'subagent.independentStop', evidence);
  if (capability === 'unsupported') return { receipt: { ...unavailable, impact: 'wholeRound',
    sourceRef: capabilities.subagents.independentStop.sourceRef! } };
  if (capability !== 'supported') return { receipt: { ...unavailable, impact: 'unknown' } };

  const requestId = randomUUID();
  const intent = { kind: 'stopSubagent' as const, child: native };
  const live = { header: { requestId }, session, target, permit: context.permit, intent,
    originalRequestId: child.child.taskId };
  const parameterDigest = executionDigest(live);
  const frame: ExecutionFrame = { kind: 'harness.execute', ...live, parameterDigest, header: { ...live.header, protocolMajor: 1,
    engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration, sender: link.local, receiver: link.peer } };
  const checked = checkExecutionFrame({ ...link, local: link.peer, peer: link.local }, frame, { ...live, parameterDigest });
  if (checked) throw new Error(checked);
  if (commandForPeer(frame, commandVersions).state !== 'ready')
    return { receipt: { ...unavailable, impact: 'unknown' } };
  const pending = { childId: child.subagentId, requestId, frame };
  saveStop(tx, pending);
  put(tx, { domain: 'execution.childStopRequest', id: requestId }, { childId: child.subagentId });
  return { receipt: stopReceipt(child, pending), frame };
}

export function recordSubagentStopSend(tx: WriteTransaction, subagentId: string, frame: ExecutionFrame, send: SendEvidence): SubagentStopReceipt {
  const child = readSubagent(tx, subagentId);
  const stop = readStop(tx, subagentId);
  if (!child || !stop || !equal(stop.frame, frame))
    throw new Error('Send result does not match child stop');
  const end = readResource(tx, childResource(child))?.end;
  if (equal(stop.send, send)) return stopReceipt(child, stop, end);
  if (stop.send?.state === 'notSent' || (stop.send && send.state === 'notSent'))
    throw new Error('Conflicting child stop send receipt');
  if (stop.send?.state === 'vendorAccepted') return stopReceipt(child, stop, end);
  const recorded = { ...stop, send };
  saveStop(tx, recorded);
  return stopReceipt(child, recorded, end);
}
