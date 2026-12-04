import { isDeepStrictEqual } from 'node:util';
import type { InboxItem } from '@rawdesk/contracts/owner';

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
