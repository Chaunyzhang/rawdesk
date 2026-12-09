import type { InboxItem, SystemMessage } from '@rawdesk/contracts/owner';

/**
 * 引擎自己发给老板的提醒（system.messages：岗位没连 Agent、运行时换版失败、预算到线……）换成收件箱条目的样子，
 * 和 Agent 找老板的事放在一处，页面照旧按 kind 分：execution.* 出对话横幅，runtime.* 出右下角的卡，都列在“找老板的事”里。
 * 开没开着：提醒类按引擎给的 state（cleared 就是处理完了）；出错、通知没有 state，一直算开着，老板在本机关上；
 * 组织变更按 details.handled。没写哪个岗位发的不收（页面每处都要按岗位放）。
 */
export function systemItem(m: SystemMessage): InboxItem | undefined {
  if (!m.sourceRole) return undefined;
  const handled = m.kind === 'organization.changed' && m.details['handled'] === true;
  const open = m.state ? m.state === 'active' : !handled;
  const sourceId = typeof m.details['sourceId'] === 'string' ? m.details['sourceId'] : m.itemId;
  return {
    itemId: m.itemId,
    sourceId,
    kind: m.kind,
    body: m.body,
    status: open ? 'open' : 'resolved',
    sourceRole: m.sourceRole,
    conversationId: `owner/${m.sourceRole.roleId}`,
    scope: m.scope,
    ...(m.scopeId !== undefined ? { scopeId: m.scopeId } : {}),
    visibility: m.scope,
    worldId: m.worldId,
    createdAtMs: m.createdAtMs,
    updatedAtMs: m.updatedAtMs,
  };
}
