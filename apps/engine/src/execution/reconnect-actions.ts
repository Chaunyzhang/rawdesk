import { correctUnsentSettlement } from '@rawdesk/budget/settle';
import { sessionWorkspaceAuthority } from '../mcp/peer-rpc.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalJson } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import type { ControlResponse, RoundPermit, TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { SessionObservation } from '@rawdesk/contracts/harness';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type DriverReport } from '@rawdesk/command-runtime/round-ports';
import { abandonedRequest, publicForm } from './provider-requests.js';
import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import { registerSegment } from '@rawdesk/artifact-store/raw-segments';
import { sameInstance } from '@rawdesk/contracts/devices';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { createSessionIdentity } from '../mcp/identity.js';
import { createSessionServer, type createSessionTools } from '../mcp/server.js';
import { resumeCheckpoint } from '../runtime/handoff.js';
import type { WriterAction, Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import type { DraftSink } from '../runtime/round-updates.js';
import { checkIssuedPermission, closeAttemptApprovals, closePeerApprovals } from './peer-approval.js';
import { reportWithApprovals } from './approval-commands.js';
import { beginRoundReconnect, confirmRoundReconnect, localHostObservation, markUnconfirmed, requireReconnectedReport } from './dispatch.js';
import { handOverAttempt, type ReleaseTreePort } from './hand-over.js';
import { sameVendorRound, InvalidDriverReport } from './ingest.js';
import { ingestControlResponse, lookupIssuedIntervention, recordTreeControl } from './intervene.js';
import { budgetFor } from './round-config.js';
import { heldAttempts, holdsRound, type LiveControl, type roundControls } from './round-control.js';
import type { DriverCheckpoint } from '@rawdesk/contracts/driver';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { archiveRemote } from './peer-archive.js';
import { peerRoundAction } from './peer-round-actions.js';
import { attemptRef, openInputRef, put, reconnectRef, type MailIntent } from './wake.js';

const driverFrame: (value: unknown) => boolean = getValidator();

// Called inside the report transaction, after identifying the original remote send.
function abandonedReport(tx: WriteTransaction, budget: ReturnType<typeof budgetFor>, intent: MailIntent,
  link: AuthenticatedRoundLink, tree: TreeRef, report: Exclude<DriverReport, DriverCheckpoint> | SessionObservation | ControlResponse) {
  if (!abandonedRequest(tx, intent.round, intent.intentId)) return;
  const { header, ...fact } = report;
  const { attemptId } = intent.round;
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value.permit as RoundPermit | undefined;
  const vendor = tx.readRow({ domain: 'execution.vendorRound', id: attemptId })?.value as VendorRoundRef | undefined;
  if (!permit || !equal(permit.binding.round, intent.round) || !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }) ||
      !driverFrame(report) || checkInboundHeader(link, header) || !sameInstance(link.local, tx.world) ||
      !sameInstance(link.peer, intent.execution) || !equal(tree, intent.tree) ||
      ('target' in report && (!equal(intent.round, report.target.round) || (vendor && !sameVendorRound(vendor, report.target)))) ||
      ('session' in report && !equal(report.session.tree, tree))) throw new InvalidDriverReport('Wrong abandoned round');
  if (report.kind === 'driver.openRejected') {
    const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined;
    if (report.attemptId !== attemptId || report.permitId !== permit.permitId || header.requestId !== intent.intentId ||
        report.dispatch !== 'notSent' || !attempt || attempt.terminalSourceId || attempt.inputState === 'vendorAccepted' ||
        attempt.inputState === 'consumed' || tx.readRow(openInputRef(attemptId))) throw new InvalidDriverReport('Conflicting original refusal');
  }
  if ('session' in report) {
    const checkpoint = tx.readRow({ domain: 'execution.peerHandshake', id: attemptId })?.value.checkpoint as DriverCheckpoint | undefined;
    if (checkpoint?.driverLaunchId !== report.session.driverLaunchId) throw new InvalidDriverReport('Wrong original driver');
  }
  const child = fact.kind === 'driver.subagent';
  const ref = { domain: child ? 'execution.subagentReceipt' : 'execution.report', id: JSON.stringify([attemptId, header.requestId]) };
  if (tx.readRow({ domain: child ? 'execution.report' : 'execution.subagentReceipt', id: ref.id }))
    throw new InvalidDriverReport('Conflicting abandoned report');
  const previous = tx.readRow(ref)?.value;
  const fingerprint = createHash('sha256').update(canonicalJson(fact)).digest('hex');
  const ack = (commitSequence: number) => ({ kind: 'driver.reportAck' as const, commitSequence,
    header: { ...header, sender: link.local, receiver: link.peer } });
  const normalized = fact.kind === 'driver.approvalPending' ? { ...fact, kind: 'driver.toolRequest' } :
    fact.kind === 'driver.formPending' ? publicForm(fact) : fact;
  if (previous) {
    if (previous.fingerprint ? previous.fingerprint !== fingerprint : !equal(normalized, previous.fact))
      throw new InvalidDriverReport('Conflicting abandoned report');
    return ack(Number(previous.commitSequence));
  }
  const meter = report.kind === 'driver.meterReading' || (report.kind === 'driver.subagent' && report.event === 'usage') ? report.usage : undefined;
  const reading = meter?.reading ?? (report.kind === 'driver.usage' || report.kind === 'driver.terminal' ? report.reading : undefined);
  if (reading && reading.consumptionId !== permit.consumptionId) throw new InvalidDriverReport('Wrong original consumption');
  if (report.kind === 'driver.openRejected') tx.apply(correctUnsentSettlement(tx, permit, report));
  else if (report.kind === 'driver.terminal') tx.apply(budget.settle(tx, permit.consumptionId, report));
  else if (report.kind === 'driver.usage') tx.apply(budget.correct(tx, report.reading));
  else if (meter) tx.apply(budget.recordMeter(tx, child ? { ...meter, child: true } : meter, undefined));
  put(tx, ref, { fingerprint, header, ...(!child && { fact: normalized }), commitSequence: tx.commitSequence });
  return ack(tx.commitSequence);
}

export function roundWriterActions(deps: {
  drafts?: DraftSink;
  db: DatabaseSync; commit: Commit; identity: WriterIdentity; root: string; liveControls: Map<string, LiveControl>;
  controlForRound: ReturnType<typeof roundControls>; tools: ReturnType<typeof createSessionTools>;
  observeAccount?(session: import('@rawdesk/contracts/driver').VendorRoundRef): void;
  sessions: ReturnType<typeof createSessionIdentity>; committed: BroadcastChannel; schedule(): void;
  options?: Start; state?: Pick<WriterState, 'closing' | 'relinquished'>; releaseTree?: ReleaseTreePort;
}): Record<string, WriterAction> {
  const { db, commit, identity, root, liveControls, controlForRound, tools, sessions, committed, schedule } = deps;
  const checkpoints = new Map<string, DriverCheckpoint>();
  const inFlight = db.prepare(`SELECT attempt.id, attempt.value_json->'$.binding.execution' AS execution,
    max(json_extract(launch.value_json,'$.header.connectionGeneration'),
        coalesce(json_extract(reconnect.value_json,'$.identity.header.connectionGeneration'),0)) AS generation
    FROM (${heldAttempts}) attempt
    JOIN current_rows launch ON launch.domain='execution.remoteLaunch' AND launch.id=attempt.id
    LEFT JOIN current_rows reconnect ON reconnect.domain='execution.reconnect' AND reconnect.id=attempt.id
    WHERE attempt.value_json->>'$.inputState' != 'intentRecorded' AND attempt.value_json->>'$.state' != 'needsReconciliation'`);
  function remoteAttempts() {
    return inFlight.all().map(row => ({ attemptId: String(row.id), execution: JSON.parse(String(row.execution)),
      connectionGeneration: Number(row.generation) }));
  }
  function report(value: any, reconnect: boolean) {
    const { report, tree, link } = value;
    if (report.kind === 'driver.speechDraft') {
      if (!deps.drafts) throw new InvalidDriverReport('Draft reader unavailable');
      return deps.drafts({ report, tree, link, attemptId: value.attemptId, reconnect });
    }
    const source = report.target?.round.attemptId ?? report.attemptId ?? value.attemptId;
    const stored = typeof source === 'string' && db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent' AND id=?").get(source);
    const intent = stored ? JSON.parse(String(stored.value_json)) as MailIntent : undefined;
    const remote = intent && !sameInstance(intent.execution, identity.world);
    const budget = budgetFor();
    let ignored = false;
    const result = commit('execution.report', tx => {
      if (value.observation && !equal(value.observation, localHostObservation(tx, source)))
        return { outcome: 'stale' as const };
      if (reconnect) requireReconnectedReport(tx, value.attemptId, link, tree, report);
      const abandoned = intent && (remote || report.kind === 'driver.openRejected')
        ? abandonedReport(tx, budget, intent, link, tree, report) : undefined;
      ignored = !!abandoned;
      const receipt = abandoned ?? (report.kind === 'driver.controlResponse'
        ? ingestControlResponse(db, tx, budget, link, tree, value.attemptId, report)
        : reportWithApprovals(db, tx, budget, link, tree, report));
      if (remote && intent && report.kind === 'driver.openRejected') {
        const ref = { domain: 'execution.peerReceipt', id: intent.round.attemptId };
        if (tx.readRow(ref)?.value.state !== 'rejected') put(tx, ref, { state: 'rejected', requestId: intent.intentId });
      }
      return receipt;
    });
    if (result && 'outcome' in result && result.outcome === 'stale') return result;
    committed.postMessage(result);
    if (report.kind === 'driver.openRejected' && intent) {
      const control = liveControls.get(intent.round.role.roleId);
      if (control?.attemptId === intent.round.attemptId) {
        control.closePermissions?.();
        liveControls.delete(intent.round.role.roleId);
      }
      if (!ignored) setImmediate(schedule);
    }
    if (ignored) return result;
    if (report.kind === 'driver.roundOpenedV2' || report.kind === 'driver.accountState') deps.observeAccount?.(report.target);
    const round = report.target?.round;
    if (round && report.kind === 'driver.roundOpenedV2' &&
        (!remote || value.remoteControl) && holdsRound(db, round))
      liveControls.set(round.role.roleId, controlForRound(round, tree, link, value.remoteControl));
    const controls = round && liveControls.get(round.role.roleId);
    if (controls && controls.attemptId === round.attemptId) {
      if (report.kind === 'driver.terminal') { controls.closePermissions?.(); liveControls.delete(round.role.roleId); }
      else if (report.kind === 'driver.approvalPending') controls.permissions?.();
      else if (['driver.roundOpenedV2', 'driver.cancelReady', 'driver.toolResult'].includes(report.kind)) controls.drive();
    }
    if (report.kind === 'driver.terminal' || report.kind === 'driver.approvalPending' || report.kind === 'driver.vendorReply' || report.kind === 'driver.subagent' ||
      report.kind === 'driver.vendorTurn' || (report.kind === 'driver.activity' && report.activity.kind === 'backgroundTask')) setImmediate(schedule);
    return result;
  }
  return {
    peerRound(value) {
      if (value.peer.engineLaunchId !== identity.engineLaunchId) throw Error('World writer replaced');
      if (['report', 'reconnectReport'].includes(value.method) && value.params?.kind === 'driver.speechDraft') {
        if (!deps.drafts) throw new InvalidDriverReport('Draft reader unavailable');
        const { peer, launch, params } = value;
        return deps.drafts({ report: params, tree: launch.tree, attemptId: launch.permit.binding.round.attemptId,
          link: { local: launch.header.sender, peer: peer.execution, engineLaunchId: peer.engineLaunchId, connectionGeneration: peer.connectionGeneration },
          reconnect: value.method === 'reconnectReport', launch, peer });
      }
      if (value.method === 'peerDisconnected') {
        for (const [role, control] of liveControls) {
          const remote = control.remote;
          if (!remote || remote.connectionGeneration > value.peer.connectionGeneration ||
              !sameInstance(remote.execution, value.peer.execution)) continue;
          control.closePermissions?.();
          liveControls.delete(role);
        }
        const lost = remoteAttempts().filter(a => sameInstance(a.execution, value.peer.execution) &&
          a.connectionGeneration <= value.peer.connectionGeneration);
        commit('execution.disconnected', tx => {
          closePeerApprovals(db, tx, value.peer.execution, value.peer.connectionGeneration);
          for (const { attemptId } of lost) markUnconfirmed(tx, { attemptId, reason: '与原执行机的连接已断开，等待核对原轮' });
        });
        committed.postMessage(watermark(db));
        setImmediate(schedule);
        return {};
      }
      if (value.method === 'archiveSegment') {
        const result = commit('execution.remoteArchive', tx => archiveRemote(tx, value.peer, value.params.segment, value.params.archived));
        committed.postMessage(watermark(db));
        return result;
      }
      const result = commit('execution.peerRound', tx => {
        const response = peerRoundAction(tx, db, value.peer, value.launch, value.method, value.params);
        if (value.method === 'issuedIntervention' && response && typeof response === 'object' && 'intent' in response &&
            response.intent.kind === 'permissionReply') checkIssuedPermission(tx, value.launch, value.peer, response);
        if (value.method === 'failed' && value.params.uncertain)
          closeAttemptApprovals(db, tx, value.launch.permit.binding.round.attemptId, value.peer.connectionGeneration);
        return response;
      });
      if (result && typeof result === 'object' && 'forward' in result) return report({ ...result, remoteControl: value.method !== 'retainedReport' && value.peer }, value.method === 'reconnectReport');
      if (value.method === 'reconnectCheckpoint' && value.params.checkpoint.liveRound) {
        const { round } = value.launch.permit.binding;
        if (holdsRound(db, round)) liveControls.set(round.role.roleId, controlForRound(round, value.launch.tree, { local: value.launch.header.sender,
          peer: value.peer.execution, engineLaunchId: value.peer.engineLaunchId, connectionGeneration: value.peer.connectionGeneration }, value.peer));
      }
      if (value.method === 'reconnectCheckpoint') {
        const { round } = value.launch.permit.binding;
        const control = liveControls.get(round.role.roleId);
        if (control && control.attemptId === round.attemptId) control.drive();
      }
      if (value.method === 'failed') {
        if (value.params.uncertain) committed.postMessage(watermark(db));
        setImmediate(schedule);
      }
      return result;
    },
    issuedIntervention(value) {
      return commit('execution.lookupIntervention', tx => lookupIssuedIntervention(tx, value.id, value.round, value.link));
    },
    treeControlReceipt(value) {
      commit('execution.treeControlReceipt', tx => recordTreeControl(tx, value));
      return {};
    },
    registerHostObservation(value) {
      return commit('execution.originalHost', tx => {
        const observation = localHostObservation(tx, value.round.attemptId);
        if (observation && equal(observation.identity.round, value.round) && equal(observation.identity.tree, value.tree) &&
            observation.generation === value.connectionGeneration && observation.identity.engineLaunchId === value.engineLaunchId)
          return observation;
      });
    },
    markUnconfirmed({ observation, reason }) {
      if (!observation) throw new InvalidDriverReport('Missing original host observation');
      const id = observation.originalId;
      const outcome = commit('execution.unconfirmed', tx => {
        if (!equal(observation, localHostObservation(tx, id))) return 'stale';
        const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt | undefined;
        if (!attempt || attempt.terminalSourceId || attempt.state === 'released' || attempt.state === 'terminated' ||
            attempt.state === 'needsReconciliation' && tx.readRow(reconnectRef(id))?.value.hostLost) return 'unchanged';
        markUnconfirmed(tx, { attemptId: id, reason, hostLost: true });
        return 'applied';
      });
      if (outcome === 'applied') {
        const role = observation.identity.round.role.roleId;
        const control = liveControls.get(role);
        if (control?.attemptId === id) { control?.closePermissions?.(); liveControls.delete(role); }
        committed.postMessage(watermark(db));
        if (deps.options && deps.state) {
          const handOverCommit: Commit = (method, decide, caller) => {
            const before = watermark(db);
            const result = commit(method, decide, caller);
            const after = watermark(db);
            if (after > before) committed.postMessage(after);
            return result;
          };
          void handOverAttempt({ db, options: deps.options, state: deps.state, commit: handOverCommit, schedule,
            releaseTree: deps.releaseTree }, id).catch(error => {
            if (!deps.state?.closing && !deps.state?.relinquished) console.error('Hand-over failed', id, error);
          });
        } else {
          setImmediate(schedule);
        }
      }
      return { outcome };
    },
    reconnectRounds() {
      const rows = db.prepare(`SELECT send.id FROM current_rows holder JOIN current_rows send ON send.domain='execution.send'
          AND send.id=holder.value_json->>'$.attemptId'
        WHERE NOT EXISTS (SELECT 1 FROM current_rows remote WHERE remote.domain='execution.remoteLaunch' AND remote.id=send.id)
          AND holder.domain='occupancy.current' AND holder.value_json->>'$.sessionId' IS NOT NULL
          AND send.value_json->>'$.identity.agent.pid' IS NOT NULL`).all();
      const rounds = rows.length ? commit('execution.originalHosts', tx => rows.flatMap(row => {
        const observation = localHostObservation(tx, String(row.id));
        return observation ? [{ id: observation.originalId, tree: observation.identity.tree, observation }] : [];
      })) : [];
      return { remoteAttempts: remoteAttempts(), rounds };
    },
    beginReconnect(value) {
      return commit('execution.beginReconnect', tx => {
        if (value.observation && !equal(value.observation, localHostObservation(tx, value.attemptId)))
          throw new InvalidDriverReport('Original host observation superseded');
        return beginRoundReconnect(tx, value.attemptId, identity.engineLaunchId);
      });
    },
    reconnectCheckpoint(value) {
      const { round, observation } = commit('execution.confirmReconnect', tx => confirmRoundReconnect(tx, value.attemptId,
        value.link, value.identity, value.checkpoint));
      checkpoints.set(value.checkpoint.tree.launchId, value.checkpoint);
      if (value.checkpoint.liveRound) {
        liveControls.set(round.role.roleId, controlForRound(round, value.identity.tree, value.link));
        liveControls.get(round.role.roleId)?.permissions?.();
      }
      return { observation };
    },
    checkpoint(value) {
      const resumed = commit('execution.reattach', tx => {
        const result = resumeCheckpoint(tx, identity, value.link, value.challenge, value.checkpoint, value.proxy);
        put(tx, { domain: 'execution.hostCommands', id: value.proxy.tree.launchId }, {
          tree: value.proxy.tree, link: value.link, driverLaunchId: value.checkpoint.driverLaunchId, capabilities: value.checkpoint.capabilities,
        });
        return { ...result, observation: localHostObservation(tx, value.attemptId) };
      });
      if (resumed.liveRound) {
        const round = resumed.liveRound.target.round;
        liveControls.set(round.role.roleId, controlForRound(round, value.proxy.tree, value.link));
        liveControls.get(round.role.roleId)?.permissions?.();
      }
      checkpoints.set(value.checkpoint.tree.launchId, value.checkpoint);
      return resumed;
    },
    archive(value) {
      return commit('execution.archive', tx => registerSegment(tx, value));
    },
    async mcp(value) {
      const { request, digest, link } = value;
      const session = sessions.authenticate(digest, link.peer);
      return await createSessionServer(tools, sessions, link, sessionWorkspaceAuthority(commit)).forward(request, session);
    },
    report: value => report(value, false),
    reconnectReport: value => report(value, true),
  };
}
