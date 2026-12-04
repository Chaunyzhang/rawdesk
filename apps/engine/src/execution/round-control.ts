import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { InterruptRound, OpenRound } from '@rawdesk/contracts/driver';
import type { TreeControlEvidence } from '@rawdesk/contracts/intervention';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { broker } from './broker.js';
import {
  dispatchIntervention, finishTreeControl, interruptUnconfirmed, mailNotSent, mailUnconfirmed,
  recordTreeControl, takeInterrupt, takeInterventionMail,
} from './intervene.js';
import type { MailIntent } from './wake.js';

export interface LiveControl {
  attemptId: string;
  drive(): Promise<TreeControlEvidence | undefined> | undefined;
}
export function roundControls(deps: {
  options: Start; db: DatabaseSync; commit: Commit; state: WriterState;
  liveControls: Map<string, LiveControl>; schedule(): void;
}) {
  const { options, db, commit, state, liveControls, schedule } = deps;
  return function controlForRound(round: MailIntent['round'], tree: OpenRound['tree'], link: AuthenticatedRoundLink) {
    let stopping: Promise<TreeControlEvidence> | undefined;
    async function interrupt(command: InterruptRound) {
      const requestId = command.header.requestId;
      let evidence: TreeControlEvidence;
      try {
        evidence = await broker<TreeControlEvidence>(options, { treeControl: { action: 'interrupt', tree, round, requestId } });
      } catch (error) {
        if (!state.closing) commit('execution.cancelUnknown', tx => interruptUnconfirmed(tx, command));
        throw error;
      }
      if (state.closing) return evidence;
      return finishTreeControl(evidence, entry => commit('execution.treeControlReceipt', tx => recordTreeControl(tx, entry)));
    }
    async function driveInterrupt() {
      if (stopping) return stopping;
      const command = commit('execution.takeInterrupt', tx => takeInterrupt(tx, round, link));
      if (!command) return;
      stopping = interrupt(command).finally(() => { stopping = undefined; });
      return stopping;
    }
    function driveControl() {
      if (!state.active || state.closing) return;
      const interrupt = driveInterrupt().catch(error => {
        console.error('Interrupt', round.attemptId, error.message);
        return undefined;
      });
      void dispatchIntervention(
        async () => commit('execution.takeMail', tx => takeInterventionMail(db, tx, round, 'inRound')),
        async batch => {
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
        async batch => { if (!state.closing) commit('execution.mailUnknown', tx => mailUnconfirmed(tx, batch.promptId)); }
      ).catch(error => console.error('Round mail', round.attemptId, error.message));
      return interrupt;
    }
    return { attemptId: round.attemptId, drive: driveControl };
  };
}
