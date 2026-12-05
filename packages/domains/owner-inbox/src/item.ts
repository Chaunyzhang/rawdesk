import { isDeepStrictEqual } from 'node:util';
import { grantQuestion } from './questions.js';
import type { MailboxRef } from '@rawdesk/contracts/work';
import { scopeGrantKeys, type ScopeGrant, type InboxItem } from '@rawdesk/contracts/owner';

type Reader = {
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};

// Inbox queries select this row by business/visibility; the source chat selects it by conversationId.
export function record(tx: Reader, item: InboxItem<'wire'>) {
  const ref = { domain: 'owner-inbox.item', id: item.itemId };
  const existing = tx.readRow(ref);
  if (existing) {
    if (!isDeepStrictEqual(existing.value, item)) {
      throw Object.assign(new Error('Conflicting inbox item'), {
        code: 'WRITE_CONFLICT', location: 'owner-inbox.item', retry: 'reconcileFirst',
      });
    }
    return { rows: [] };
  }
  return { rows: [{ ref, expectedVersion: 0, next: { version: 1, value: item } }] };
}

type GrantScope = Omit<ScopeGrant, 'granted'>;
function pendingGrantsRef(scope: GrantScope) {
  const { domain, id } = scopeGrantKeys(scope).row;
  return { domain: 'owner-inbox.pendingGrant', id: JSON.stringify([domain, id]) };
}

export function requestGrantItem(tx: Reader, scope: GrantScope, version: number, source: MailboxRef, unavailable: boolean) {
  const ref = pendingGrantsRef(scope);
  const itemId = 'grant/' + JSON.stringify([scope.resourceKind ?? 'credential', scope.businessId, scope.execution.deviceId,
    scope.execution.instanceId, scope.credentialRef, version, source.role.roleId, source.conversationId]);
  if (tx.readRow({ domain: 'owner-inbox.item', id: itemId })) return { itemId, rows: [] };
  const message = tx.readRow({ domain: 'conversations.message', id: source.messageId });
  const item = grantQuestion(scope, itemId, source, message?.value.conversationId === source.conversationId, unavailable);
  const index = tx.readRow(ref);
  const ids = (index?.value.itemIds ?? []) as string[];
  const expectedVersion = index?.version ?? 0;
  return { itemId, rows: [...record(tx, item).rows, { ref, expectedVersion,
    next: { version: expectedVersion + 1, value: { itemIds: [...ids, itemId] } } }] };
}

// Return conditional updates to the writer that also consumes the signed owner decision.
export function resolveGrantItems(tx: Reader, grant: ScopeGrant, previouslyGranted: boolean) {
  const ref = pendingGrantsRef(grant);
  const index = tx.readRow(ref);
  const ids = index?.value.itemIds as string[] | undefined;
  if (!index || !ids?.length) return [];
  const outcome = grant.granted ? '本人已授权' : previouslyGranted ? '本人已撤销授权' : '本人已拒绝授权';
  const rows = ids.flatMap(id => {
    const ref = { domain: 'owner-inbox.item', id };
    const row = tx.readRow(ref);
    if (!row || row.value.status !== 'open') return [];
    const item = row.value as InboxItem<'wire'>;
    return [{ ref, expectedVersion: row.version, next: { version: row.version + 1, value: { ...item,
      version: (item.version ?? 1) + 1, status: 'resolved', resolution: 'answered',
      body: item.body + '（' + outcome + '）' } } }];
  });
  return [...rows, { ref, expectedVersion: index.version, next: { version: index.version + 1, value: { itemIds: [] } } }];
}
