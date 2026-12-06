import { controlRoute, executeOnHost } from './host-control.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import { isLocalOwner, sameInstance } from '@rawdesk/command-runtime/session-caller';
import type { CompanyAddress, FailedReceipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ExecutionFrame, SendEvidence } from '@rawdesk/contracts/harness';
import { localFailure } from '@rawdesk/device-transport/local';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { broker, BrokerNotConnected } from './broker.js';
import { claimInboxForm, recordProviderReply } from './provider-requests.js';

export function inboxFormReplies(options: Start, company: CompanyAddress, db: DatabaseSync, writer: TransactionPort, commit: Commit, committed: BroadcastChannel) {
  const kind = db.prepare("SELECT value_json->>'$.kind' AS kind FROM current_rows WHERE domain='owner-inbox.item' AND id=?");
  return function reply(command: WireCommandEnvelope, caller: AuthenticatedCaller, ordinary: CommandHandler) {
    const itemId = command.params.itemId;
    if (typeof itemId !== 'string' || kind.get(itemId)?.kind !== 'execution.formPending') return;
    return submit();
    async function submit() {
      if (!sameInstance(command.target, company) || command.target.companyId !== company.companyId) {
        return { commandId: command.commandId, status: 'failed', error: { code: 'INSTANCE_MISMATCH',
          location: 'target', retry: 'correctInput', correlationId: command.commandId } } satisfies FailedReceipt;
      }
      let frame: ExecutionFrame | undefined;
      const receipt = writer.commit(command, caller, tx => execute({ commit: (_cmd, _caller, run) => run(tx) }, command, caller, {
        ...ordinary,
        decide() {
          if (!isLocalOwner(caller, tx.company)) return { commandId: command.commandId, status: 'failed', ...localFailure('ACCESS_DENIED', command.commandId) };
          const item = tx.readRow({ domain: 'owner-inbox.item', id: String(itemId) })!.value;
          const result = claimInboxForm(tx, command, item, randomUUID());
          if ('error' in result) return { commandId: command.commandId, status: 'failed', ...result };
          frame = result.frame;
          return { status: 'received', result: item, changes: {} };
        },
      }));
      if ('error' in receipt || !frame) return receipt;
      committed.postMessage(receipt.commitSequence);
      const issued = frame as ExecutionFrame;
      const evidence = await Promise.resolve().then(() => {
        const remote = commit('execution.formRoute', tx => controlRoute(tx, issued.target.round, issued.session.tree));
        return broker<SendEvidence>(options, executeOnHost(issued, remote));
      })
        .catch(error => ({ state: error instanceof BrokerNotConnected ? 'notSent' as const : 'possiblySent' as const, sourceRef: issued.header.requestId }));
      const sequence = commit('execution.formReplyReceipt', tx => {
        recordProviderReply(tx, issued, evidence);
        return tx.commitSequence;
      });
      committed.postMessage(sequence);
      return receipt;
    }
  };
}
