import { budgetBody } from './system-messages.js';
import type { ActivityEvent } from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { LedgerScope } from '@rawdesk/contracts/round';

export function budgetAlert(event: Omit<ActivityEvent, 'commitSequence'>): InboxItem<'wire'> & { details: Record<string, unknown> } {
  const { target, data } = event;
  if (event.kind !== 'budget.threshold' || !target.companyId || !target.roleId ||
      (data.sourceScope === 'company' ? data.companyId !== target.companyId || data.businessId !== undefined :
        typeof data.businessId !== 'string') || (data.threshold !== 80 && data.threshold !== 100)) {
    throw new TypeError('Expected a budget threshold event with a source role');
  }
  const scope = data.scope as LedgerScope;
  const body = budgetBody(scope, data.threshold);
  const ownership = data.sourceScope === 'company' ? { scope: 'company' as const, companyId: target.companyId } :
    { businessId: data.businessId as string, ...(data.sourceScope === 'business' && { scope: 'business' as const, companyId: target.companyId }) };
  return {
    itemId: event.eventId, sourceId: event.eventId, kind: 'budget.alert', ...ownership,
    sourceRole: { ...target, companyId: target.companyId, roleId: target.roleId },
    conversationId: 'owner/' + target.roleId, body, details: data, status: 'open', visibility: ownership.scope === 'company' ? 'company' : 'business',
  };
}
