import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import { isLocalOwner, sameInstance } from '@rawdesk/command-runtime/session-caller';
import type { WorldAddress, FailedReceipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { localFailure } from '@rawdesk/device-transport/local';
import { answerInboxPermission } from './provider-requests.js';
import type { LiveControl } from './round-control.js';

// The owner answers a question the Agent asked under the permission mode its role chose.
// The answer is stored on the original request and the round's permission pass sends it to the Agent.
export function inboxPermissionAnswers(world: WorldAddress, db: DatabaseSync, writer: TransactionPort,
  liveControls: ReadonlyMap<string, LiveControl>, committed: BroadcastChannel, schedule?: (attemptId?: string) => void) {
  const kind = db.prepare("SELECT value_json->>'$.kind' AS kind FROM current_rows WHERE domain='owner-inbox.item' AND id=?");
  return function reply(command: WireCommandEnvelope, caller: AuthenticatedCaller, ordinary: CommandHandler) {
    const itemId = command.params.itemId;
    if (typeof itemId !== 'string' || kind.get(itemId)?.kind !== 'execution.permissionPending') return;
    if (!sameInstance(command.target, world) || command.target.worldId !== world.worldId) {
      return { commandId: command.commandId, status: 'failed', error: { code: 'INSTANCE_MISMATCH',
        location: 'target', retry: 'correctInput', correlationId: command.commandId } } satisfies FailedReceipt;
    }
    let wake: { roleId: string; attemptId: string } | undefined;
    let resolvedStale = false;
    const receipt = writer.commit(command, caller, tx => execute({ commit: (_cmd, _caller, run) => run(tx) }, command, caller, {
      ...ordinary,
      decide() {
        if (!isLocalOwner(caller, tx.world)) return { commandId: command.commandId, status: 'failed', ...localFailure('ACCESS_DENIED', command.commandId) };
        const item = tx.readRow({ domain: 'owner-inbox.item', id: itemId })!.value;
        const answered = answerInboxPermission(tx, command, item);
        if ('error' in answered) {
          if (item.status === 'open' && tx.readRow({ domain: 'owner-inbox.item', id: itemId })?.value.status === 'resolved')
            resolvedStale = true;
          return { commandId: command.commandId, status: 'failed', ...answered };
        }
        wake = { roleId: answered.role.roleId, attemptId: answered.attemptId };
        return { status: 'applied', result: answered.item, changes: {} };
      },
    }));
    if ('error' in receipt || !wake) {
      if (resolvedStale) committed.postMessage(watermark(db));
      return receipt;
    }
    committed.postMessage(receipt.commitSequence);
    const control = liveControls.get(wake.roleId);
    if (control?.attemptId === wake.attemptId) control.permissions?.();
    else schedule?.(wake.attemptId);
    return receipt;
  };
}
