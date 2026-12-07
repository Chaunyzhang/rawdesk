import type { DatabaseSync } from 'node:sqlite';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { InboxItem, SystemMessage } from '@rawdesk/contracts/owner';
import { watermark } from '@rawdesk/sqlite-store/company-db';

type Item = InboxItem<'wire'>;
type Views = {
  agent(item: Item): Item | undefined;
  system(item: Item, details?: Record<string, unknown>): SystemMessage | undefined;
};

export function inboxPage(db: DatabaseSync, company: CompanyAddress, request: WireCommandEnvelope, views: Views, after = 0) {
  const { cursor, ...filter } = request.params;
  const system = request.method.startsWith('system.');
  const subscription = request.method.endsWith('.subscribe');
  const current = watermark(db);
  const key = JSON.stringify([request.method, company.deviceId, company.instanceId, company.companyId, filter.scope, filter.businessId]);
  let through = current, lastSequence = after, lastId = '';
  if (cursor !== undefined) {
    try {
      const tuple = JSON.parse(String(cursor));
      if (!Array.isArray(tuple) || tuple.length !== 4 || tuple[0] !== key || !Number.isSafeInteger(tuple[1]) ||
        tuple[1] < 0 || tuple[1] > current || !Number.isSafeInteger(tuple[2]) || tuple[2] < 0 || tuple[2] > tuple[1] || typeof tuple[3] !== 'string') throw Error();
      [, through, lastSequence, lastId] = tuple;
    } catch { throw Object.assign(new Error('Invalid cursor'), { code: 'INVALID_ARGUMENT', location: 'params.cursor' }); }
  }
  const rows = db.prepare(`SELECT value_json,commit_sequence FROM current_rows
    WHERE domain='owner-inbox.item' AND commit_sequence>? AND commit_sequence<=?
      AND (commit_sequence,id)>(?,?) ORDER BY commit_sequence,id`);
  const event = db.prepare('SELECT event_json FROM events WHERE event_id=?');
  const messages: SystemMessage[] = [];
  const items: Item[] = [];
  let nextCursor: string | undefined;
  for (const row of rows.iterate(after, through, lastSequence, lastId)) {
    const item = JSON.parse(String(row.value_json)) as Item;
    if ((filter.businessId !== undefined && item.businessId !== filter.businessId) ||
      (filter.scope !== undefined && filter.scope !== (item.scope ?? (item.businessId === undefined ? 'company' : 'business')))) continue;
    let projected: SystemMessage | Item | undefined;
    if (system) {
      const fact = (item.kind === 'budget.alert' || item.kind === 'organization.changed') && event.get(item.sourceId);
      projected = views.system(item, fact ? JSON.parse(String(fact.event_json)).data : undefined);
    } else {
      projected = views.agent(item);
    }
    if (!projected) continue;
    if (!subscription && messages.length + items.length === 100) {
      nextCursor = JSON.stringify([key, through, lastSequence, lastId]);
      break;
    }
    if ('category' in projected) messages.push(projected);
    else items.push(projected);
    lastSequence = Number(row.commit_sequence);
    lastId = item.itemId;
  }
  const position = { snapshotId: request.commandId, target: company, filter, watermark: through,
    connectionGeneration: 1, complete: nextCursor === undefined, ...(nextCursor && { nextCursor }) };
  return system ? { position, messages } : { position, items };
}
