import type { SystemMessage } from '@rawdesk/contracts/owner';

/** 属于引擎自己发的系统消息种类（不进“找老板的事”，老板 2026-12-06） */
export const isSystemKind = (kind: string): boolean =>
  kind === 'organization.changed' ||
  kind.startsWith('execution.') ||
  kind.startsWith('runtime.') ||
  kind.startsWith('budget.');

/**
 * 引擎自己发给老板的系统消息（system.messages：报错、提醒、通知）当前是否仍需展示：
 * - organization.changed 不进提醒（改组织记录在修改记录里看）；
 * - reminder 按引擎给的 state（active 展示，cleared 自动消失）；
 * - error / notification 没有 state，默认展示，由老板在本机点关闭。
 * 不丢弃 sourceRole 为空的世界级系统消息（按开源仓 main owner.json，sourceRole 是可选字段）。
 */
export function isSystemMessageOpen(m: SystemMessage): boolean {
  if (m.kind === 'organization.changed') return false;
  return m.state !== undefined ? m.state === 'active' : true;
}
