import type { SystemMessage } from '@rawdesk/contracts/owner';

/**
 * 引擎自己发给老板的系统消息种类（不进“找老板的事”，老板 2026-12-06）。
 * 按开源仓 main `packages/contracts/schema/owner.json` 的 `SystemMessageKind` 枚举逐个列出；
 * 不按 `execution.*` 前缀判断：`execution.formPending` 是 Agent 发给老板的表单卡
 * （见 `packages/domains/owner-inbox/src/system-messages.ts` `agentItem`），必须留在“找老板的事”和对话卡里。
 */
export const SYSTEM_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  'runtime.failed',
  'runtime.buildFailed',
  'execution.VENDOR_ERROR',
  'execution.invalidReport',
  'execution.accountMissing',
  'execution.ACCOUNT_LOGIN_REQUIRED',
  'execution.ACCOUNT_QUOTA_EXHAUSTED',
  'budget.alert',
  'organization.changed',
]);

const ROLE_SYSTEM_KINDS: ReadonlySet<string> = new Set([
  'execution.VENDOR_ERROR',
  'execution.invalidReport',
  'execution.accountMissing',
  'execution.ACCOUNT_LOGIN_REQUIRED',
  'execution.ACCOUNT_QUOTA_EXHAUSTED',
]);

const GLOBAL_SYSTEM_KINDS: ReadonlySet<string> = new Set([
  'runtime.failed',
  'runtime.buildFailed',
  'budget.alert',
]);

export const isSystemKind = (kind: string): boolean => SYSTEM_MESSAGE_KINDS.has(kind);
export const isRoleSystemKind = (kind: string): boolean => ROLE_SYSTEM_KINDS.has(kind);
export const isGlobalSystemKind = (kind: string): boolean => GLOBAL_SYSTEM_KINDS.has(kind);

/**
 * 引擎自己发给老板的系统消息（system.messages：报错、提醒、通知）当前是否仍需展示：
 * - organization.changed 不进提醒（改组织记录在修改记录里看）；
 * - reminder 按引擎给的 state（active 展示，cleared 自动消失）；
 * - error / notification 没有 state，默认展示，由老板在本机点关闭；
 * - 引擎标了 details.handled 的算处理完了（比如岗位连续没发出去，后来发出去了，引擎自己收掉那条出错提醒）。
 * 不丢弃 sourceRole 为空的世界级系统消息（按开源仓 main owner.json，sourceRole 是可选字段）。
 */
export function isSystemMessageOpen(m: SystemMessage): boolean {
  if (m.kind === 'organization.changed') return false;
  if (m.details['handled'] === true) return false;
  return m.state !== undefined ? m.state === 'active' : true;
}
