import { budgetBody } from './system-messages.js';
import type { ActivityEvent } from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { LedgerScope } from '@rawdesk/contracts/round';

export function budgetAlert(event: Omit<ActivityEvent, 'commitSequence'>): InboxItem<'wire'> & { details: Record<string, unknown> } {
  const { target, data } = event;
  if (event.kind !== 'budget.threshold' || !target.worldId || !target.roleId ||
      (data.sourceScope === 'world' ? data.worldId !== target.worldId || data.businessId !== undefined :
        typeof data.businessId !== 'string') || (data.threshold !== 80 && data.threshold !== 100)) {
    throw new TypeError('Expected a budget threshold event with a source role');
  }
  const scope = data.scope as LedgerScope;
  const body = budgetBody(scope, data.threshold);
  const ownership = data.sourceScope === 'world' ? { scope: 'world' as const, worldId: target.worldId } :
    { businessId: data.businessId as string, ...(data.sourceScope === 'business' && { scope: 'business' as const, worldId: target.worldId }) };
  return {
    itemId: event.eventId, sourceId: event.eventId, kind: 'budget.alert', ...ownership,
    sourceRole: { ...target, worldId: target.worldId, roleId: target.roleId },
    conversationId: 'owner/' + target.roleId, body, details: data, status: 'open', visibility: ownership.scope === 'world' ? 'world' : 'business',
  };
}
