import type { ActivityEvent } from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { LedgerScope } from '@rawdesk/contracts/round';

export function budgetAlert(event: Omit<ActivityEvent, 'commitSequence'>): InboxItem<'wire'> {
  const { target, data } = event;
  if (event.kind !== 'budget.threshold' || !target.companyId || !target.roleId ||
      (data.sourceScope === 'company' ? data.companyId !== target.companyId || data.businessId !== undefined :
        typeof data.businessId !== 'string') || (data.threshold !== 80 && data.threshold !== 100)) {
    throw new TypeError('Expected a budget threshold event with a source role');
  }
  const scope = data.scope as LedgerScope;
  const label = {
    accountWindow: `账号 ${scope.scopeId} 的额度窗口 ${scope.windowId}`,
    accountMoney: `账号 ${scope.scopeId} 的金额预算`,
    accountCredits: `账号 ${scope.scopeId} 的 credits 预算`,
    business: `业务 ${scope.scopeId} 的预算`,
    company: `公司 ${scope.scopeId} 的预算`,
  }[scope.kind];
  const body = data.threshold === 80 ? `${label}已达限额的 80%。` : `${label}已用满，新派送已暂停。`;
  const ownership = data.sourceScope === 'company' ? { scope: 'company' as const, companyId: target.companyId } :
    { businessId: data.businessId as string, ...(data.sourceScope === 'business' && { scope: 'business' as const, companyId: target.companyId }) };
  return {
    itemId: event.eventId, sourceId: event.eventId, kind: 'budget.alert', ...ownership,
    sourceRole: { ...target, companyId: target.companyId, roleId: target.roleId },
    conversationId: 'owner/' + target.roleId, body, status: 'open', visibility: ownership.scope === 'company' ? 'company' : 'business',
  };
}
