import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import { registerSegment } from '@rawdesk/artifact-store/raw-segments';
import { sameInstance } from '@rawdesk/contracts/devices';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { createSessionIdentity } from '../mcp/identity.js';
import { createSessionServer, type createSessionTools } from '../mcp/server.js';
import { resumeCheckpoint } from '../runtime/handoff.js';
import type { WriterAction, Commit } from '../runtime/writer-commands.js';
import { reportWithApprovals } from './approval-commands.js';
import { beginRoundReconnect, confirmRoundReconnect, markUnconfirmed, requireReconnectedReport } from './dispatch.js';
import { harnessHandshakeAck, hostCommandVersions, InvalidDriverReport } from './ingest.js';
import { ingestControlResponse, lookupIssuedIntervention, recordTreeControl } from './intervene.js';
import { executionConfig, budgetFor } from './round-config.js';
import type { LiveControl, roundControls } from './round-control.js';
import type { DriverCheckpoint } from '@rawdesk/contracts/driver';
import { archiveRemote } from './peer-archive.js';
import { peerRoundAction } from './peer-round-actions.js';
import { put, type MailIntent } from './wake.js';

export function roundWriterActions(deps: {
  db: DatabaseSync; commit: Commit; identity: WriterIdentity; root: string; liveControls: Map<string, LiveControl>;
  controlForRound: ReturnType<typeof roundControls>; tools: ReturnType<typeof createSessionTools>;
  observeAccount?(session: import('@rawdesk/contracts/driver').VendorRoundRef): void;
  sessions: ReturnType<typeof createSessionIdentity>; committed: BroadcastChannel; schedule(): void;
}): Record<string, WriterAction> {
  const { db, commit, identity, root, liveControls, controlForRound, tools, sessions, committed, schedule } = deps;
  const checkpoints = new Map<string, DriverCheckpoint>();
  const current = db.prepare("SELECT 1 FROM current_rows WHERE domain='occupancy.current' AND id=? AND value_json->>'$.attemptId'=?");
  function report(value: any, reconnect: boolean) {
    const { report, tree, link } = value;
    if (report.kind === 'driver.commandCapabilities') {
      const checkpoint = checkpoints.get(tree.launchId);
      if (!checkpoint) throw new InvalidDriverReport('No checkpoint on this connection');
      const commandVersions = hostCommandVersions(link, checkpoint, report);
      commit('execution.hostCommands', tx => put(tx, { domain: 'execution.hostCommands', id: tree.launchId },
        { tree, link, driverLaunchId: checkpoint.driverLaunchId, commandVersions }));
      liveControls.get(checkpoint.liveRound?.target.round.role.roleId ?? '')?.permissions?.();
      return {};
    }
    const source = report.target?.round.attemptId ?? report.attemptId ?? value.attemptId;
    const stored = typeof source === 'string' && db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent' AND id=?").get(source);
    const intent = stored ? JSON.parse(String(stored.value_json)) as MailIntent : undefined;
    const remote = intent && !sameInstance(intent.execution, identity.company);
    const budget = budgetFor(remote ? undefined : intent?.launchProfile ?? executionConfig(root), db);
    const result = commit('execution.report', tx => {
      if (reconnect) requireReconnectedReport(tx, value.attemptId, link, tree, report);
      if (report.kind === 'driver.controlResponse') return ingestControlResponse(db, tx, budget, link, tree, value.attemptId, report);
      return reportWithApprovals(db, tx, budget, link, tree, report);
    });
    committed.postMessage(result);
    if (report.kind === 'driver.roundOpenedV2' || report.kind === 'driver.accountState') deps.observeAccount?.(report.target);
    const round = report.target?.round;
    if (round && (report.kind === 'driver.roundOpened' || report.kind === 'driver.roundOpenedV2') &&
        (!remote || value.remoteControl && current.get(round.role.roleId, round.attemptId)))
      liveControls.set(round.role.roleId, controlForRound(round, tree, link, value.remoteControl));
    const controls = round && liveControls.get(round.role.roleId);
    if (controls && controls.attemptId === round.attemptId) {
      if (report.kind === 'driver.terminal') liveControls.delete(round.role.roleId);
      else if (report.kind === 'driver.approvalPending') controls.permissions?.();
      else if (['driver.roundOpened', 'driver.roundOpenedV2', 'driver.cancelReady', 'driver.toolResult'].includes(report.kind)) controls.drive();
    }
    if (report.kind === 'driver.terminal' || report.kind === 'driver.approvalPending' || report.kind === 'driver.vendorReply' || report.kind === 'driver.subagent' ||
      (report.kind === 'driver.activity' && report.activity.kind === 'backgroundTask')) setImmediate(schedule);
    return result;
  }
  return {
    peerRound(value) {
      if (value.peer.engineLaunchId !== identity.engineLaunchId) throw Error('Company writer replaced');
      if (value.method === 'peerDisconnected') {
        for (const [role, control] of liveControls) {
          const remote = control.remote;
          if (!remote || remote.connectionGeneration !== value.peer.connectionGeneration ||
              !sameInstance(remote.execution, value.peer.execution)) continue;
          liveControls.delete(role);
          commit('execution.disconnected', tx => {
            const attempt = tx.readRow({ domain: 'occupancy.attempt', id: control.attemptId })?.value;
            if (attempt && !attempt.terminalSourceId && attempt.state !== 'terminated')
              markUnconfirmed(tx, { attemptId: control.attemptId, reason: '与原执行机的连接已断开，等待核对原轮' });
          });
        }
        setImmediate(schedule);
        return {};
      }
      if (value.method === 'archiveSegment') return commit('execution.remoteArchive', tx =>
        archiveRemote(tx, value.peer, value.params.segment, value.params.archived));
      const result = commit('execution.peerRound', tx => peerRoundAction(tx, db, value.peer, value.launch, value.method, value.params));
      if (result && typeof result === 'object' && 'forward' in result) return report({ ...result, remoteControl: value.method !== 'retainedReport' && value.peer.commandVersions?.['execution.control'] && value.peer }, value.method === 'reconnectReport');
      if (value.method === 'reconnectCheckpoint' && value.params.checkpoint.liveRound && value.peer.commandVersions?.['execution.control']) {
        const { round } = value.launch.permit.binding;
        if (current.get(round.role.roleId, round.attemptId)) liveControls.set(round.role.roleId, controlForRound(round, value.launch.tree, { local: value.launch.header.sender,
          peer: value.peer.execution, engineLaunchId: value.peer.engineLaunchId, connectionGeneration: value.peer.connectionGeneration }, value.peer));
      }
      if (value.method === 'failed') setImmediate(schedule);
      return result;
    },
    issuedIntervention(value) {
      return commit('execution.lookupIntervention', tx => lookupIssuedIntervention(tx, value.id, value.round, value.link));
    },
    treeControlReceipt(value) {
      commit('execution.treeControlReceipt', tx => recordTreeControl(tx, value));
      return {};
    },
    markUnconfirmed(value) {
      const { round, reason } = value as { round: MailIntent['round']; reason: string };
      commit('execution.unconfirmed', tx => markUnconfirmed(tx, { attemptId: round.attemptId, reason, hostLost: true }));
      if (liveControls.get(round.role.roleId)?.attemptId === round.attemptId) liveControls.delete(round.role.roleId);
      setImmediate(schedule);
      return {};
    },
    reconnectRounds() {
      return { rounds: db.prepare(`SELECT send.id, send.value_json -> '$.identity.tree' AS tree
        FROM current_rows holder JOIN current_rows send ON send.domain='execution.send'
          AND send.id=holder.value_json->>'$.attemptId'
        WHERE NOT EXISTS (SELECT 1 FROM current_rows remote WHERE remote.domain='execution.remoteLaunch' AND remote.id=send.id)
          AND holder.domain='occupancy.current' AND holder.value_json->>'$.sessionId' IS NOT NULL
          AND send.value_json->>'$.identity.agent.pid' IS NOT NULL`).all()
        .map(row => ({ id: String(row.id), tree: JSON.parse(String(row.tree)) })) };
    },
    beginReconnect(value) {
      return commit('execution.beginReconnect', tx => beginRoundReconnect(tx, value.attemptId, identity.engineLaunchId));
    },
    reconnectCheckpoint(value) {
      const { round } = commit('execution.confirmReconnect', tx => confirmRoundReconnect(tx, value.attemptId,
        value.link, value.identity, value.checkpoint));
      checkpoints.set(value.checkpoint.tree.launchId, value.checkpoint);
      const result = { handshake: harnessHandshakeAck };
      if (value.checkpoint.liveRound) liveControls.set(round.role.roleId,
        controlForRound(round, value.identity.tree, value.link));
      return result;
    },
    checkpoint(value) {
      const resumed = commit('execution.reattach', tx => resumeCheckpoint(tx, identity, value.link,
        value.challenge, value.checkpoint, value.proxy));
      if (resumed.liveRound) {
        const round = resumed.liveRound.target.round;
        liveControls.set(round.role.roleId, controlForRound(round, value.proxy.tree, value.link));
      }
      checkpoints.set(value.checkpoint.tree.launchId, value.checkpoint);
      return { ...resumed, handshake: harnessHandshakeAck };
    },
    archive(value) {
      return commit('execution.archive', tx => registerSegment(tx, value));
    },
    async mcp(value) {
      const { request, digest, link } = value;
      const session = sessions.authenticate(digest, link.peer);
      return await createSessionServer(tools, sessions, link).forward(request, session);
    },
    report: value => report(value, false),
    reconnectReport: value => report(value, true),
  };
}
