import type { CommandEnvelope, RoleAddress } from '@rawdesk/contracts/base';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import { executionScope } from '@rawdesk/occupancy/close-worker';
import { roleScope } from '@rawdesk/organization/workers';
import { record } from '@rawdesk/owner-inbox/item';
import type { mailHandlers } from '../server.js';

export function failureNotice(tx: WriteTransaction, mail: ReturnType<typeof mailHandlers>, actor: AuthenticatedCaller,
  updateId: string, role: RoleAddress, itemId: string, body: string, details: Record<string, unknown> = {}) {
  if (tx.readRow({ domain: 'owner-inbox.item', id: itemId })) return;
  const scope = roleScope(tx, role, executionScope(tx, role));
  const conversationId = 'owner/' + role.roleId;
  const changes = record(tx, { itemId, sourceId: updateId, kind: 'runtime.failed', body, details: { updateId, ...details }, ...scope,
    sourceRole: role, conversationId, status: 'open', visibility: scope.scope });
  const message: CommandEnvelope<'conversation.send'> = { protocolMajor: 1, method: 'conversation.send',
    commandId: itemId, target: tx.world, params: { ...scope, messageId: itemId, conversationId,
      workspace: workDirectory(tx, scope, role).workspace, recipients: [role], mentions: [role], body, causeKind: 'action', causeId: updateId } };
  const decision = mail(message.method, true).decide(tx, message, { ...actor, subjectId: 'runtime' });
  if ('error' in decision || !('changes' in decision) || !decision.changes) throw new Error('Failure notification was rejected');
  tx.apply(changes);
  tx.apply(decision.changes);
}
