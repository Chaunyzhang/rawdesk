import { compareResumeEvidence, type ResumeComparisonInput } from '@rawdesk/contracts/session-resume';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { readExecutionScope } from '@rawdesk/contracts/base';
import type { CapabilityEvidence, HandoffStatus, LiveResource, RoundOpenedV2, RoundRef, StreamPosition, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { mailWakesRole } from '@rawdesk/sqlite-store/group-read';
import type { CarryTarget, HandoffEncoder } from '@rawdesk/occupancy/handoff-input';
import { currentRef, handoffInputRef } from '@rawdesk/occupancy/attempt';
import { matchesVersion, reserveSessionBoundary, sameSessionPositions, saveSessionTransfer, sessionBoundaryRef,
  sessionTransfer, sessionBoundarySuperseded, type BoundaryIntent, type RestoreClaim, type SessionConnection, type SessionCut,
  type SessionTransfer, type SessionVersion } from '@rawdesk/occupancy/session-handoff';
import type { Assignment } from '@rawdesk/contracts/work';
import type { Commit } from '../runtime/writer-commands.js';
import { sameVendorRound } from './ingest.js';
import { prepareHandoffMaterial } from './handoff-material.js';
import { currentProviderSession, abandonedRequest } from './provider-requests.js';
import { releaseExitedResources, sessionResources } from './subagent-reports.js';
import { attemptRef, available, deliveryRef, inputRef, intentRef, prepareMailWake, put, type MailIntent } from './wake.js';

export type BoundaryObservation = ResumeComparisonInput & { status: HandoffStatus; resume: CapabilityEvidence;
  loadedProgram: SessionVersion['executable'] };
type Release = { handoffId: string; target: VendorRoundRef; session: HandoffStatus['session']; positions: StreamPosition[] }
  & ({ state: 'released'; sourceRef: string; exited?: true } | { state: 'blocked'; blockers: LiveResource[]; reason: string });
export type ResumeSession = {
  handoffId: string;
  claim: RestoreClaim;
  original: SessionConnection;
  target: VendorRoundRef;
  positions: StreamPosition[];
};
type RestoreResult = { handoffId: string; tree: TreeRef } & (
  | { state: 'restored'; connection: SessionConnection; positions: StreamPosition[] }
  | { state: 'unconfirmed'; reason: string }
  // The supervisor has fenced this launch and confirmed it owns no native writer.
  | { state: 'vacant'; reason: 'missingSession' | 'incompatible' | 'unavailable'; sourceRef: string }
);
export interface BoundaryPorts {
  probe(version: SessionVersion, original: SessionConnection): Promise<{ compatible: boolean; sourceRef: string }>;
  observe(original: SessionConnection, target: VendorRoundRef): Promise<BoundaryObservation>;
  release(request: { handoffId: string; original: SessionConnection; target: VendorRoundRef; positions: StreamPosition[] }): Promise<Release>;
  released?(tx: WriteTransaction, record: SessionTransfer, sourceRef: string): void;
  restore(request: ResumeSession): Promise<RestoreResult>;
  carry(record: SessionTransfer, tx: TransactionReader): undefined | { target: CarryTarget; encoder?: HandoffEncoder; canReadArtifact(assignment: Assignment<'wire'>): boolean };
}

function checkObservation(record: BoundaryIntent, status: Pick<HandoffStatus, 'target' | 'session' | 'positions'>) {
  if (!equal(status.session, record.original.session) || !sameVendorRound(status.target, record.target) ||
      !sameSessionPositions(status.positions, status.positions)) throw new Error('Boundary does not identify the original session and streams');
}

export function sessionBoundaryBlockers(db: DatabaseSync, tx: TransactionReader, target: VendorRoundRef): LiveResource[] {
  const { sessionId } = target.round;
  const resources = sessionResources(db, sessionId);
  function vendor(round: RoundRef): VendorRoundRef {
    const observed = tx.readRow({ domain: 'execution.vendorRound', id: round.attemptId })?.value as VendorRoundRef | undefined;
    return observed ?? { round, vendorSessionId: target.vendorSessionId, vendorConnectionGeneration: target.vendorConnectionGeneration };
  }
  function abandonedRound(round: RoundRef) {
    const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
    return intent && abandonedRequest(tx, round, intent.intentId);
  }
  // Retained engines can have an accepted opening input but no execution.openInput index.
  const legacyOpening = db.prepare(`SELECT r.value_json ->> '$.fact.vendorRequestId' AS request
    FROM current_rows r, json_each(r.value_json, '$.fact.messageIds') m
    WHERE r.domain='execution.report' AND r.id>=? AND r.id<? AND m.value=?
    AND r.value_json ->> '$.fact.kind' IN ('driver.accepted','driver.consumed')`);
  const inputs = db.prepare(`SELECT value_json FROM current_rows WHERE domain='conversations.roundDelivery'
    AND value_json ->> '$.round.sessionId'=? AND value_json ->> '$.state' IN ('dispatching','vendorAccepted','needsReconciliation')`);
  for (const row of inputs.iterate(sessionId)) {
    const m = JSON.parse(String(row.value_json)) as MessageDelivery;
    const round = m.round!;
    const binding = tx.readRow(inputRef(deliveryRef(m.message.messageId, round.role.roleId)))?.value;
    const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
    const prompt = binding?.attemptId === round.attemptId ? binding.promptId : undefined;
    const initial = !prompt && intent?.messageIds.includes(m.message.messageId);
    const request = initial ? tx.readRow({ domain: 'execution.openInput', id: round.attemptId })?.value.vendorRequestId : prompt;
    if (abandonedRound(round) || (typeof request === 'string' && abandonedRequest(tx, round, request))) continue;
    if (initial && !request) {
      const key = JSON.stringify([round.attemptId]);
      if (legacyOpening.all(key.slice(0, -1) + ',', key, m.message.messageId)
        .some(r => abandonedRequest(tx, round, String(r.request)))) continue;
    }
    resources.push({ target: vendor(round), kind: 'queuedInput', state: 'unconfirmed',
      requestId: m.message.messageId, sourceRef: m.evidenceRef ?? m.commandId });
  }
  const approvals = db.prepare(`SELECT a.id, a.value_json -> '$.binding.originalAction.round' AS round,
    COALESCE(a.value_json ->> '$.binding.request.vendorRequestId', a.value_json ->> '$.binding.request.requestId') AS request,
    a.value_json ->> '$.binding.originalAction.originalRef' AS source, p.value_json ->> '$.consumptionId' AS used
    FROM current_rows a JOIN current_rows p ON p.domain='approvals.approval' AND p.value_json ->> '$.actionId'=a.id
    LEFT JOIN current_rows r ON r.domain='approvals.result' AND r.id=a.id
    WHERE a.domain='approvals.action' AND a.value_json ->> '$.binding.originalAction.round.sessionId'=?
    AND (p.value_json ->> '$.state' IN ('pending','approved') OR p.value_json ->> '$.consumptionId' IS NOT NULL)
    AND COALESCE(r.value_json ->> '$.state','unknown')='unknown'`);
  for (const action of approvals.iterate(sessionId)) {
    const round = JSON.parse(String(action.round)) as RoundRef;
    if (abandonedRound(round) || abandonedRequest(tx, round, String(action.request), String(action.id))) continue;
    resources.push({ target: vendor(round), kind: action.used ? 'unknownWrite' : 'approval',
      state: action.used ? 'unconfirmed' : 'live', requestId: String(action.id), sourceRef: String(action.source) });
  }
  return resources;
}

function boundaryCut(db: DatabaseSync, tx: TransactionReader, record: SessionTransfer, observation: BoundaryObservation) {
  const { target, original } = record;
  const { round } = target;
  const { status, resume } = observation;
  checkObservation(record, status);
  const blockers = [...sessionBoundaryBlockers(db, tx, target), ...status.blockers];
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent;
  const attempt = tx.readRow(attemptRef(round.attemptId))!.value as RoundAttempt<'wire'>;
  const terminal = attempt.terminalSourceId;
  let reason: string | undefined;
  if (!equal(currentProviderSession(tx, round.attemptId), original.session)) reason = 'holderChanged';
  else if (!equal(observation.runtime, original.runtime) || !equal(observation.resumeEvidence, original.resumeEvidence) ||
      compareResumeEvidence(original, observation) !== 'compatible' || !equal(observation.loadedProgram, original.version.executable)) reason = 'runtimeChanged';
  else if (!terminal) reason = 'roundInProgress';
  else if (resume.state !== 'supported' || !resume.sourceRef) reason = 'resumeUnverified';
  else if (!status.positions.some(p => p.stream === 'rawOutput' && p.consumer === 'driverHost')) reason = 'checkpointUnverified';
  else if (status.state !== 'active' || blockers.length) reason = 'liveResources';
  if (reason) return { blockers, reason, observedPositions: status.positions };
  const cut: SessionCut = { positions: status.positions, terminalSourceId: terminal!, sourceWatermark: tx.commitSequence,
    pendingMessageIds: available(db, round.role).map(m => m.messageId), pendingActionIds: [],
    workspace: intent.workspace, settingsVersion: attempt.binding.settingsVersion };
  return { blockers, cut };
}

function claim(record: SessionTransfer, destination: RestoreClaim['destination']): RestoreClaim {
  const id = randomUUID();
  return { tree: { launchId: id, treeId: id, treeGeneration: 1 }, destination,
    sessionId: destination === 'carry' ? randomUUID() : record.target.round.sessionId,
    version: destination === 'previous' ? record.original.version : record.candidate };
}

function verifiedResume(record: SessionTransfer, connection: SessionConnection, positions: StreamPosition[]) {
  const { original, claim, cut } = record;
  return claim && cut && matchesVersion(connection, claim.version) &&
    equal(connection.session.tree, claim.tree) && !equal(connection.session.tree, original.session.tree) &&
    connection.generation === original.generation + 1 && sameSessionPositions(cut.positions, positions) &&
    (claim.destination === 'carry' ? !!connection.vendorSessionId && connection.vendorSessionId !== original.vendorSessionId :
      connection.vendorSessionId === original.vendorSessionId) &&
    ((equal(claim.version.build, original.version.build) && claim.version.driverVersion === original.version.driverVersion) ||
      connection.session.driverLaunchId !== original.session.driverLaunchId) &&
    !(connection.bootId === original.bootId && connection.agent.pid === original.agent.pid &&
      connection.agent.startedAtUnixMicros === original.agent.startedAtUnixMicros) &&
    compareResumeEvidence(original, connection) === 'compatible';
}

function finishSuperseded(tx: WriteTransaction, record: SessionTransfer): SessionTransfer {
  const next: SessionTransfer = { ...record, phase: 'continued', reason: 'seatChanged' };
  tx.apply(saveSessionTransfer(tx, record, next));
  return next;
}

export function roundBoundaries(db: DatabaseSync, commit: Commit, ports: BoundaryPorts) {
  function register(intent: BoundaryIntent) {
    return commit('execution.sessionBoundary', tx => {
      const known = sessionTransfer(tx, intent.handoffId);
      if (known) {
        const observed = tx.readRow({ domain: 'execution.vendorRound', id: intent.target.round.attemptId })?.value as VendorRoundRef | undefined;
        if ((observed && !sameVendorRound(observed, intent.target)) || known.mode !== intent.mode || !sameVendorRound(known.target, intent.target) || !equal(known.original, intent.original) ||
            !equal(known.candidate, intent.candidate)) throw new Error('Handoff ID already addresses a different transition');
        return known;
      }
      const id = intent.target.round.attemptId;
      const vendor = tx.readRow({ domain: 'execution.vendorRound', id })?.value as VendorRoundRef | undefined;
      const identity = tx.readRow({ domain: 'execution.send', id })?.value.identity as TreeIdentityReport | undefined;
      if (!vendor || !sameVendorRound(vendor, intent.target) || !equal(currentProviderSession(tx, id), intent.original.session) ||
          !identity?.agent || identity.bootId !== intent.original.bootId || identity.agent.pid !== intent.original.agent.pid ||
          identity.agent.startedAtUnixMicros !== intent.original.agent.startedAtUnixMicros ||
          identity.agent.processGroupId !== intent.original.agent.processGroupId || !equal(identity.tree, intent.original.session.tree))
        throw new Error('Original session or process is unverified');
      tx.apply(reserveSessionBoundary(tx, { ...intent, target: vendor.vendorRoundId ? vendor : intent.target }));
      return sessionTransfer(tx, intent.handoffId)!;
    });
  }

  function update(prior: SessionTransfer, next: SessionTransfer, tx: WriteTransaction) {
    const current = sessionTransfer(tx, prior.handoffId)!;
    if (!equal(prior, current)) return current;
    if (sessionBoundarySuperseded(tx, current)) return finishSuperseded(tx, current);
    if (equal(prior, next)) return current;
    tx.apply(saveSessionTransfer(tx, prior, next));
    return next;
  }

  // One durable step at a time. The caller can resume by ID after either process
  // exits, including after an external effect but before its reply was committed.
  function read(id: string) {
    const r = commit('execution.readBoundary', tx => {
      const record = sessionTransfer(tx, id);
      return record && sessionBoundarySuperseded(tx, record) ? finishSuperseded(tx, record) : record;
    });
    if (!r) throw new Error('Unknown session handoff');
    return r;
  }
  async function drive(r: SessionTransfer, options: { wake?: boolean; chooseCarry?: boolean }) {
    const { handoffId: id, reason: _reason, ...rest } = r;
    const clean = { ...rest, handoffId: id };
    const save = (next: SessionTransfer) => commit('execution.advanceBoundary', tx => update(r, next, tx));
    if (r.phase === 'oldHeld') {
      if (!r.probe) {
        const probe = await ports.probe(r.candidate, r.original);
        if (!probe.sourceRef) throw new Error('Missing candidate probe evidence');
        return save({ ...r, probe, phase: probe.compatible ? 'oldHeld' : 'continued',
          ...(!probe.compatible && { reason: 'incompatibleCandidate' }) });
      }
      const observed = await ports.observe(r.original, r.target);
      return commit('execution.cutBoundary', tx => {
        const current = sessionTransfer(tx, id)!;
        if (!equal(current, r)) return current;
        if (sessionBoundarySuperseded(tx, r)) return finishSuperseded(tx, r);
        const vendor = tx.readRow({ domain: 'execution.vendorRound', id: r.target.round.attemptId })?.value as VendorRoundRef;
        const target = vendor.vendorRoundId ? vendor : r.target;
        if (!sameVendorRound(r.target, target)) throw new Error('Vendor round changed');
        const evidence = boundaryCut(db, tx, { ...r, target }, observed);
        // An optional idle eviction must not strand a working incumbent.
        const defer = r.mode === 'idle' || ['resumeUnverified', 'holderChanged', 'runtimeChanged'].includes(evidence.reason ?? '');
        return update(r, { ...clean, target: target.vendorRoundId ? target : observed.status.target, ...evidence, phase: evidence.cut ? 'releasing' : defer ? 'continued' : 'oldHeld' }, tx);
      });
    }
    if (r.phase === 'releasing') {
      const cut = r.cut!;
      const released = await ports.release({ handoffId: id, target: r.target, original: r.original, positions: cut.positions });
      checkObservation(r, released);
      if (released.handoffId !== id) throw new Error('Wrong release receipt');
      if (released.state === 'blocked') {
        const { cut: _cut, ...held } = r;
        return save({ ...held, phase: r.mode === 'idle' ? 'continued' : 'oldHeld', blockers: released.blockers, reason: released.reason });
      }
      if (!released.sourceRef || !sameSessionPositions(cut.positions, released.positions)) throw new Error('Unconfirmed session release');
      return commit('execution.releaseSession', tx => {
        if (!equal(r, sessionTransfer(tx, id))) return sessionTransfer(tx, id)!;
        ports.released?.(tx, r, released.sourceRef);
        if (released.exited) releaseExitedResources(db, tx, r.target.round.sessionId, r.original.session.tree, released.sourceRef);
        return update(r, { ...r, phase: 'released', releaseRef: released.sourceRef }, tx);
      });
    }
    if (r.phase === 'released') {
      const role = r.target.round.role;
      if (r.mode === 'idle' && !options.wake && !available(db, role).some(mail => mailWakesRole(db, role, mail))) return r;
      return save({ ...r, phase: 'restoring', claim: claim(r, 'candidate') });
    }
    if (r.phase === 'pendingRecovery') {
      const automaticCarry = r.mode === 'idle' && r.failure?.reason === 'missingSession' && r.claim?.destination !== 'carry';
      if (r.mode === 'upgrade' && r.claim?.destination === 'candidate' && r.reason !== 'previousIncompatible') {
        const probe = await ports.probe(r.original.version, r.original);
        if (!probe.sourceRef) throw new Error('Missing previous version probe');
        return probe.compatible ? save({ ...clean, phase: 'restoring', claim: claim(r, 'previous') }) :
          save({ ...r, reason: 'previousIncompatible' });
      }
      if (automaticCarry || options.chooseCarry) return commit('execution.prepareSessionCarry', tx => {
        if (!equal(r, sessionTransfer(tx, id))) return sessionTransfer(tx, id)!;
        const role = r.target.round.role;
        const attempt = tx.readRow(attemptRef(r.target.round.attemptId))!.value as RoundAttempt<'wire'>;
        const ref = handoffInputRef(id);
        if (!tx.readRow(ref)) {
          const profile = ports.carry(r, tx);
          if (!profile) return update(r, { ...r, reason: 'contextCapacityUnknown' }, tx);
          const material = prepareHandoffMaterial(db, tx, { ...profile, role, mode: 'carry', handoffId: id,
            selection: { scope: readExecutionScope(role.worldId, attempt.binding), workspace: r.cut!.workspace },
            sourceWatermark: r.cut!.sourceWatermark });
          if (!material.ok) return update(r, { ...r, reason: material.code }, tx);
          put(tx, ref, { input: material });
        }
        return update(r, { ...clean, phase: 'restoring', claim: claim(r, 'carry') }, tx);
      });
      return r;
    }
    if (r.phase !== 'restoring') return r;
    const request = { handoffId: id, original: r.original, target: r.target, claim: r.claim!, positions: r.cut!.positions };
    const result = await ports.restore(request);
    if (!equal(result.tree, request.claim.tree) || result.handoffId !== id) throw new Error('Wrong recovery receipt');
    if (result.state === 'unconfirmed') return save({ ...r, reason: result.reason });
    if (result.state === 'vacant') {
      if (!result.sourceRef) throw new Error('Missing candidate release evidence');
      return save({ ...r, phase: 'pendingRecovery', reason: result.reason,
        failure: { sourceRef: result.sourceRef, reason: result.reason } });
    }
    if (!verifiedResume(r, result.connection, result.positions)) throw new Error('Restored session differs from the verified version, account, or history');
    return commit('execution.commitSession', tx => {
      if (!equal(r, sessionTransfer(tx, id))) return sessionTransfer(tx, id)!;
      const next: SessionTransfer = { ...clean, phase: 'committed', restored: result.connection };
      return update(r, next, tx);
    });
  }

  async function advance(id: string, options: Parameters<typeof drive>[1] = {}) {
    let current = read(id);
    for (;;) {
      const next = await drive(current, options);
      if (next.phase === 'committed' || next.phase === 'continued') return next;
      const justProbed = !current.probe && next.probe;
      if (next.phase === current.phase && !justProbed) return next;
      if (current.phase === 'releasing' && next.phase === 'oldHeld') return next;
      if (next.claim?.destination === 'carry') options = { ...options, chooseCarry: false };
      current = next;
    }
  }
  return { register, step: (id: string, options: Parameters<typeof drive>[1] = {}) => drive(read(id), options), advance,
    pending: () => db.prepare(`SELECT h.id FROM current_rows h JOIN current_rows p ON p.domain='occupancy.placement'
      AND p.value_json ->> '$.sessionBoundaryId'=h.id WHERE h.domain='occupancy.sessionHandoff' ORDER BY h.id`).all().map(row => String(row.id)) };
}

export function boundaryServed(db: DatabaseSync, id: string) {
  return db.prepare(`SELECT 1 FROM current_rows v JOIN current_rows r
      ON r.domain='execution.report' AND r.id>=('[' || json_quote(v.id) || ',') AND r.id<json_array(v.id)
      WHERE v.domain='execution.sessionVersion' AND v.value_json ->> '$.handoffId'=?
      AND r.value_json ->> '$.fact.kind' IN ('driver.roundOpened','driver.roundOpenedV2') LIMIT 1`).get(id);
}

// Mail and Task-19 occurrences still acquire the ordinary permit. History and
// carry selection never become a second send of the previous attempt.
export function prepareBoundaryWake(...args: Parameters<typeof prepareMailWake>) {
  const [db, tx, , request] = args;
  const { round } = request;
  const id = tx.readRow(sessionBoundaryRef(round.role))?.value.handoffId;
  const record = typeof id === 'string' && sessionTransfer(tx, id);
  if (!record) return prepareMailWake(...args);
  if (sessionBoundarySuperseded(tx, record)) {
    finishSuperseded(tx, record);
    return prepareMailWake(...args);
  }
  if (record.phase === 'committed' && equal(request.tree, record.original.session.tree)) return;
  if (record.phase === 'continued' || record.target.round.occupancyGeneration !== round.occupancyGeneration)
    return prepareMailWake(...args);
  if (record.phase !== 'committed' || round.attemptId === record.target.round.attemptId) return;
  if (record.claim!.sessionId !== tx.readRow(currentRef(round.role))?.value.sessionId) return prepareMailWake(...args);
  if (round.sessionId !== record.claim!.sessionId) return;
  const replacement = equal(request.replacesPrepared, record.restored!.session.tree) &&
    (record.claim!.destination === 'carry' ? !request.resume :
      request.resume?.vendorSessionId === record.restored!.vendorSessionId && request.resume.generation === record.restored!.generation + 1);
  if (!replacement && !equal(request.tree, record.restored!.session.tree)) {
    // A reservation that never opened (including a released first attempt) is
    // not proof that the successor served. Its opened receipt survives reboot.
    return boundaryServed(db, record.handoffId) ? prepareMailWake(...args) : undefined;
  }
  const intent = prepareMailWake(...args);
  const ref = { domain: 'execution.sessionVersion', id: round.attemptId };
  if (intent && !tx.readRow(ref)) put(tx, ref, { handoffId: record.handoffId, ...(replacement && { replacementTree: request.tree }) });
  return intent;
}

// A reservation links to a selection, but only a durable opened report attests
// which versions actually served that round. Old rounds keep their own link.
export function boundaryRoundVersion(db: DatabaseSync, tx: TransactionReader, round: RoundRef) {
  const selected = tx.readRow({ domain: 'execution.sessionVersion', id: round.attemptId })?.value;
  const id = selected?.handoffId;
  const handoff = typeof id === 'string' ? sessionTransfer(tx, id) : undefined;
  if (!handoff?.restored) return;
  const connection = handoff.restored;
  const identity = tx.readRow({ domain: 'execution.send', id: round.attemptId })?.value.identity as
    TreeIdentityReport | undefined;
  const key = JSON.stringify([round.attemptId]);
  for (const row of db.prepare(`SELECT value_json -> '$.fact' AS fact FROM current_rows
    WHERE domain='execution.report' AND id>=? AND id<? AND value_json ->> '$.fact.kind'='driver.roundOpenedV2'
    ORDER BY (json_type(value_json, '$.fact.resumeEvidence') IS NOT NULL) DESC`)
    .iterate(key.slice(0, -1) + ',', key)) {
    const opened = JSON.parse(String(row.fact)) as Omit<RoundOpenedV2, 'header'>;
    if (!equal(opened.target.round, round)) continue;
    const replacement = !!identity?.agent && equal(identity.tree, opened.session.tree) && equal(opened.session.tree, selected?.replacementTree) &&
        (handoff.claim?.destination === 'carry'
          ? opened.target.vendorSessionId !== connection.vendorSessionId && opened.target.vendorSessionId !== handoff.original.vendorSessionId && opened.target.vendorConnectionGeneration === 1
          : opened.target.vendorSessionId === connection.vendorSessionId && opened.target.vendorConnectionGeneration === connection.generation + 1);
    const same = equal(opened.session, connection.session) && opened.target.vendorSessionId === connection.vendorSessionId &&
      opened.target.vendorConnectionGeneration === connection.generation;
    if (!replacement && !same) continue;
    // Prefer the evidence-bearing receipt for this serving generation. A replay to a
    // previous engine may also have committed the same open without its evidence.
    if (compareResumeEvidence(connection, opened) !== 'compatible') return;
    const { resumeEvidence: _preparedEvidence, ...prepared } = connection;
    const serving = { ...prepared, runtime: opened.runtime, ...(opened.resumeEvidence && { resumeEvidence: opened.resumeEvidence }),
      ...(replacement && identity?.agent && { session: opened.session, vendorSessionId: opened.target.vendorSessionId,
        generation: opened.target.vendorConnectionGeneration, bootId: identity.bootId, agent: identity.agent }) };
    if (!matchesVersion(serving, connection.version) || (same && !equal(opened.runtime, connection.runtime))) return;
    return { handoffId: handoff.handoffId, previous: handoff.original, round, connection: serving, sourceRef: opened.sourceRef,
      ...(handoff.cut && { sourceWatermark: handoff.cut.sourceWatermark, positions: handoff.cut.positions }) };
  }
}
