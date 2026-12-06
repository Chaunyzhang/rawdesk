import type { BroadcastChannel } from 'node:worker_threads';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import { isDeepStrictEqual } from 'node:util';
import type { ExecutionFrame, SendEvidence } from '@rawdesk/contracts/harness';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { settleUnconfirmedAction, verifyApprovalLink } from './peer-approval.js';
import { launchRef, type Launch } from './peer-placement.js';
import { currentProviderSession, recordProviderReply, takeNativePermissions } from './provider-requests.js';
import type { InterruptRound, OpenRound } from '@rawdesk/contracts/driver';
import type { TreeControlEvidence } from '@rawdesk/contracts/intervention';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { broker } from './broker.js';
import {
  dispatchIntervention, finishTreeControl, interruptUnconfirmed, mailNotSent, mailUnconfirmed,
  recordTreeControl, recordMailSend, takeHarnessMail, takeHarnessInterrupt, takeInterrupt, takeInterventionMail,
} from './intervene.js';
import type { MailIntent } from './wake.js';

// A closed seat retains the previous attempt ID for history.
export const heldAttempts = `SELECT attempt.id, attempt.value_json, holder.id AS roleId FROM current_rows holder
  JOIN current_rows attempt ON attempt.domain='occupancy.attempt' AND attempt.id=holder.value_json->>'$.attemptId'
  WHERE holder.domain='occupancy.current' AND holder.value_json->>'$.sessionId'=attempt.value_json->>'$.binding.round.sessionId'
    AND holder.value_json->>'$.occupancyGeneration'=attempt.value_json->>'$.binding.round.occupancyGeneration'
    AND attempt.value_json->>'$.terminalSourceId' IS NULL AND attempt.value_json->>'$.state' NOT IN ('terminated','released')`;

export function holdsRound(db: DatabaseSync, round: MailIntent['round']) {
  return !!db.prepare(`SELECT 1 FROM (${heldAttempts}) WHERE roleId=? AND id=? AND value_json->>'$.binding.round.sessionId'=?
    AND value_json->>'$.binding.round.occupancyGeneration'=?`).get(round.role.roleId, round.attemptId, round.sessionId, round.occupancyGeneration);
}

export interface LiveControl {
  attemptId: string;
  remote?: import('./peer-placement.js').PeerRoute;
  permissions?(): void;
  closePermissions?(): void;
  drive(): Promise<TreeControlEvidence | undefined> | undefined;
}
export function roundControls(deps: {
  options: Start; db: DatabaseSync; commit: Commit; state: WriterState; committed: BroadcastChannel;
  liveControls: Map<string, LiveControl>; schedule(): void;
}) {
  const { options, db, commit, state, committed, liveControls, schedule } = deps;
  return function controlForRound(round: MailIntent['round'], tree: OpenRound['tree'], link: AuthenticatedRoundLink, remote?: import('./peer-placement.js').PeerRoute) {
    function capabilities(tx: TransactionReader) {
      const peer = tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value;
      if (peer && isDeepStrictEqual(peer.tree, tree) && isDeepStrictEqual(peer.link, link))
        return peer.commandVersions as Record<string, number>;
    }
    let expiry: NodeJS.Timeout | undefined;
    function permissions() {
      clearTimeout(expiry);
      if (state.closing || !state.active || liveControls.get(round.role.roleId)?.attemptId !== round.attemptId) return;
      const pending = commit('execution.takePermissions', tx => {
        if (!capabilities(tx)?.['harness.permissionReply']) return;
        if (remote) {
          const original = tx.readRow(launchRef(round.attemptId))?.value as Launch | undefined;
          if (!original || !remote.commandVersions?.['execution.approval'] || original.header.connectionGeneration !== remote.connectionGeneration ||
              original.header.engineLaunchId !== remote.engineLaunchId) return;
          try { verifyApprovalLink(tx, original, remote, true); } catch { return; }
        }
        return takeNativePermissions(db, tx, round, link);
      });
      if (!pending) return;
      if (pending.frames.length || pending.deadline) committed.postMessage(watermark(db));
      if (pending.deadline) expiry = setTimeout(permissions, Math.max(0, pending.deadline - Date.now())).unref();
      for (const frame of pending.frames) {
        void broker<SendEvidence>(options, remote
          ? { peerExecution: { method: 'control', link: remote, tree, round, action: 'execute', frame, requestId: frame.header.requestId } }
          : { control: { launchId: tree.launchId, message: { method: 'execute', frame } } })
          .then(receipt => {
            if (state.closing) return;
            commit('execution.providerReceipt', tx => {
              recordProviderReply(tx, frame, receipt);
              if (remote && frame.intent.kind === 'permissionReply' && frame.intent.decision === 'allow' && receipt.state === 'notSent')
                settleUnconfirmedAction(tx, frame.intent.actionId, '原权限答复未送达厂商。', true);
            });
            committed.postMessage(watermark(db));
          })
          .catch(error => {
            if (remote && !state.closing && frame.intent.kind === 'permissionReply') {
              const { actionId } = frame.intent;
              commit('execution.unconfirmedPermission', tx => settleUnconfirmedAction(tx, actionId, '未能确认原权限答复是否送达。'));
              committed.postMessage(watermark(db));
            }
            else console.error('Provider permission', round.attemptId, error);
          });
      }
    }
    let stopping: Promise<TreeControlEvidence | undefined> | undefined;
    async function interrupt(command: InterruptRound | ExecutionFrame) {
      const requestId = command.header.requestId;
      let evidence: TreeControlEvidence;
      try {
        if (command.kind === 'harness.execute') {
          const result = await broker<SendEvidence>(options, remote
            ? { peerExecution: { method: 'control', link: remote, tree, round, action: 'execute', frame: command, requestId } }
            : { control: { launchId: tree.launchId, message: { method: 'execute', frame: command } } });
          if (result.state === 'notSent' && !state.closing) commit('execution.cancelUnknown', tx => interruptUnconfirmed(tx, command));
          return;
        }
        evidence = await broker<TreeControlEvidence>(options, remote ? { peerExecution: { method: 'control', link: remote, tree, round, requestId, action: 'interrupt' } } : { treeControl: { action: 'interrupt', tree, round, requestId } });
      } catch (error) {
        if (!state.closing) commit('execution.cancelUnknown', tx => interruptUnconfirmed(tx, command));
        throw error;
      }
      if (state.closing) return evidence;
      return finishTreeControl(evidence, entry => commit('execution.treeControlReceipt', tx => recordTreeControl(tx, entry)));
    }
    async function driveInterrupt() {
      if (stopping) return stopping;
      const command = commit('execution.takeInterrupt', tx => {
        const commands = capabilities(tx);
        // A host that advertised on the previous link will renegotiate. Legacy
        // hosts without any advertisement keep their native tree control path.
        if (remote && !commands && tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })) return;
        return commands?.['harness.interrupt'] ? takeHarnessInterrupt(tx, round, link) : takeInterrupt(tx, round, link);
      });
      if (!command) return;
      stopping = interrupt(command).finally(() => { stopping = undefined; });
      return stopping;
    }
    function driveControl() {
      if (!state.active || state.closing) return;
      if (remote) {
        if (liveControls.get(round.role.roleId) !== control) return;
        if (!holdsRound(db, round)) {
          liveControls.delete(round.role.roleId);
          return;
        }
      }
      const interrupt = driveInterrupt().catch(error => {
        console.error('Interrupt', round.attemptId, error.message);
        return undefined;
      });
      if (remote) return interrupt;
      void dispatchIntervention(
        async () => commit('execution.takeMail', tx => {
          const commands = capabilities(tx);
          if (commands?.['harness.interrupt'] && !commands['harness.intervene']) return takeInterventionMail(db, tx, round, 'nextRound');
          if (commands?.['harness.execute'] && currentProviderSession(tx, round.attemptId))
            return takeHarnessMail(db, tx, round, link, 'inRound');
          return takeInterventionMail(db, tx, round, 'inRound');
        }),
        async batch => {
          if ('kind' in batch) {
            const evidence = await broker<SendEvidence>(options, { control: { launchId: tree.launchId, message: { method: 'execute', frame: batch } } });
            if (!state.closing) {
              commit('execution.mailEvidence', tx => recordMailSend(tx, batch, evidence));
              if (evidence.state === 'notSent' && liveControls.get(round.role.roleId)?.attemptId !== round.attemptId)
                setImmediate(schedule);
            }
            return;
          }
          const inputs = batch.inputs.toSorted((a, b) => Number(b.sender.kind === 'owner') - Number(a.sender.kind === 'owner'));
          const message = { method: 'mail', header: { protocolMajor: 1, sender: link.local, receiver: link.peer,
            engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration, requestId: batch.promptId },
            batch: { ...batch, inputs } };
          const reply = await broker<{ notSent: true } | undefined>(options, { control: { launchId: tree.launchId, message } });
          if (reply?.notSent === true && !state.closing) {
            commit('execution.mailNotSent', tx => mailNotSent(tx, batch.promptId));
            if (liveControls.get(round.role.roleId)?.attemptId !== round.attemptId) setImmediate(schedule);
          }
        },
        async batch => { if (!state.closing) commit('execution.mailUnknown', tx => mailUnconfirmed(tx, 'kind' in batch ? batch.header.requestId : batch.promptId)); }
      ).catch(error => console.error('Round mail', round.attemptId, error.message));
      return interrupt;
    }
    const control: LiveControl = { attemptId: round.attemptId, drive: driveControl, ...(remote && { remote, closePermissions: () => clearTimeout(expiry) }), permissions };
    return control;
  };
}
