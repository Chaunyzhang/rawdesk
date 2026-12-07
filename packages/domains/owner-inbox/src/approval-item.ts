import type { ActionBinding } from '@rawdesk/contracts/approval';
import type { InboxItem } from '@rawdesk/contracts/owner';
import { record } from './item.js';

export function approvalItem({ actionId, mailbox, scopeId, scope, worldId, operation, target }: ActionBinding): InboxItem & { kind: 'approval' } {
  return {
    itemId: 'approval.item/' + actionId, sourceId: actionId, kind: 'approval', scope, worldId, ...(scopeId !== undefined && { scopeId }),
    sourceRole: mailbox.role, conversationId: mailbox.conversationId,
    body: target.kind === 'pullRequestMerge' && target.pullRequest
      ? `申请批准 ${operation} · ${target.pullRequest.repository} PR #${target.pullRequest.number} → ${target.targetBranch}`
      : '申请批准 ' + operation, visibility: scope, status: 'open',
  };
}

export function setApprovalItemStatus(tx: Parameters<typeof record>[0], itemId: string, status: InboxItem['status'], reason?: string) {
  const ref = { domain: 'owner-inbox.item', id: itemId };
  const row = tx.readRow(ref);
  if (!row || row.value.kind !== 'approval') throw new Error('Missing approval item ' + itemId);
  if (row.value.status === status) return [];
  return [{ ref, expectedVersion: row.version, next: { version: row.version + 1, value: { ...row.value, status, ...(reason && { body: row.value.body + '\n' + reason }) } } }];
}
