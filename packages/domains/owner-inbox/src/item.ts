import { isDeepStrictEqual } from 'node:util';
import { agentName, budgetBody, detailsRef, organizationName } from './system-messages.js';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { grantQuestion } from './questions.js';
import type { MailboxRef } from '@rawdesk/contracts/work';
import { scopeGrantKeys, type ScopeGrant, type InboxItem } from '@rawdesk/contracts/owner';

type Reader = {
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};

// Inbox queries select this row by business/visibility; the source chat selects it by conversationId.
export function record(tx: Reader, input: InboxItem<'wire'> & { details?: Record<string, unknown> }) {
  const { details, ...item } = input;
  if (item.kind === 'budget.alert' && details?.scope) {
    const scope = details.scope as LedgerScope;
    item.body = budgetBody(scope, Number(details.threshold), scope.kind === 'business' ?
      organizationName(tx, 'business', scope.scopeId) : agentName(tx, scope.scopeId));
  }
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
  const rows = [{ ref, expectedVersion: 0, next: { version: 1, value: item as Record<string, unknown> } }];
  if (details) rows.push({ ref: detailsRef(item.itemId), expectedVersion: 0, next: { version: 1, value: details } });
  return { rows };
}

type GrantScope = Omit<ScopeGrant, 'granted'>;
function pendingGrantsRef(scope: GrantScope) {
  const { domain, id } = scopeGrantKeys(scope).row;
  return { domain: 'owner-inbox.pendingGrant', id: JSON.stringify([domain, id]) };
}

export function requestGrantItem(tx: Reader, scope: GrantScope, version: number, source: MailboxRef, unavailable: boolean) {
  const ref = pendingGrantsRef(scope);
  const key = [scope.resourceKind ?? 'credential', scope.businessId, scope.execution.deviceId,
    scope.execution.instanceId, scope.credentialRef, version, source.role.roleId, source.conversationId];
  const idForSource = (messageId: string) => 'grant/' + JSON.stringify([...key, messageId]);
  const itemId = idForSource(source.messageId);
  if (tx.readRow({ domain: 'owner-inbox.item', id: itemId })) return { itemId, rows: [] };
  // Earlier builds used one ID per chat. Preserve a replay of its original trigger.
  const legacyId = 'grant/' + JSON.stringify(key);
  if (tx.readRow({ domain: 'owner-inbox.item', id: legacyId })?.value.sourceId === source.messageId)
    return { itemId: legacyId, rows: [] };

  // Remember when a second trigger shares an open item, so replaying it after
  // a chat reply still identifies the original decision.
  const sharedRef = { domain: 'owner-inbox.grantSource', id: itemId };
  const shared = tx.readRow(sharedRef);
  if (shared) return { itemId: String(shared.value.itemId), rows: [] };

  const hasMessage = tx.readRow({ domain: 'conversations.message', id: source.messageId })?.value.conversationId === source.conversationId;
  const index = tx.readRow(ref);
  const ids: string[] = [];
  for (const id of (index?.value.itemIds ?? []) as string[]) {
    const current = tx.readRow({ domain: 'owner-inbox.item', id })?.value as InboxItem<'wire'> | undefined;
    if (current?.status !== 'open') continue;
    // Match the version as well as the role and chat, including pending rows
    // left over from a grant change by an older writer.
    if ((id === legacyId || id === idForSource(current.sourceId)) && (!hasMessage || current.origin)) {
      return { itemId: id, rows: [{ ref: sharedRef, expectedVersion: 0, next: { version: 1, value: { itemId: id } } }] };
    }
    ids.push(id);
  }
  const item = grantQuestion(scope, itemId, source, hasMessage, unavailable);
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
