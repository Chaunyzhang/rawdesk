import type { RoleAddress } from '@rawdesk/contracts/base';
import type { AssignmentView } from '@rawdesk/contracts/work';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';

/** 契约 work.json 的 RoleNotReadyReason（派单/派活时目标岗位未就绪的原因） */
export type RoleNotReadyReason = 'notConnected' | 'agentUnavailable' | 'loginRequired' | 'quotaExhausted' | 'rateLimited';

const notReadyReasons = new Set<string>(['notConnected', 'agentUnavailable', 'loginRequired', 'quotaExhausted', 'rateLimited']);

/** 从派单（assignments.dispatch）或一步派活（assignments.delegate）的回执里解析出的结构化字段（按开源仓 main work.json） */
export interface DispatchReceipt {
  assignmentId: string;
  worker?: RoleAddress;
  displayName?: string;
  created?: boolean;
  claimed?: boolean;
  reasonCode?: RoleNotReadyReason;
  reason?: string;
  retryAtMs?: number;
}

/**
 * 岗位用派单工具派出去的单子（老板 2026-12-08：“你就先把这个界面做明白”）：工作现场里“派单给 X”那一行要带上这单现在怎么样了。
 * 兼容 Claude Code（mcp__rawdesk__assignments_dispatch / delegate）、Codex（裸名 assignments_dispatch / delegate）与 Antigravity。
 * 派单工具的结果里有引擎回的回执：Claude Code 把结果包成 [{type:'text', text:'<回执 JSON>'}]，
 * Codex 包在整条 item 的 result.content 里，Antigravity 包在 rawOutput/content 里，别的驱动可能直接给回执 JSON，全部兼容。报错的结果没有单号。
 * 一次派活（assignments_delegate：引擎替它新建临时 Worker、派单、领单，一步做完）也是派单，单号在 result.assignmentId，并带 worker/displayName/reasonCode 等。
 */
export const isDispatch = (i: RoundActivityItem) =>
  /^(?:(?:mcp__)?rawdesk(?:__|:))?assignments[._](dispatch|delegate)$/.test(i.activity.toolName ?? '');

/** 一轮里每次派单（按派单那次调用的 sourceId）对应的完整回执信息；还没出结果、出错的不在里面 */
export function dispatchReceiptsIn(view: RoundActivityView): Map<string, DispatchReceipt> {
  const results = new Map(
    view.items
      .filter((i) => i.activity.kind === 'toolResult' && i.activity.toolCallId && !i.activity.isError)
      .map((i) => [i.activity.toolCallId, i]),
  );
  const out = new Map<string, DispatchReceipt>();
  for (const i of view.items) {
    if (i.activity.kind !== 'toolCall' || !isDispatch(i) || !i.activity.toolCallId) continue;
    const result = results.get(i.activity.toolCallId);
    if (!result) continue;
    const receipt = receiptOf(result.body) ?? (result.activity.vendorResult ? receiptOf(result.activity.vendorResult) : undefined);
    if (receipt) out.set(i.sourceId, receipt);
  }
  return out;
}

/** 一轮里每次派单（按派单那次调用的 sourceId）派出去的单号；还没出结果、出错的不在里面 */
export function dispatchedIn(view: RoundActivityView): Map<string, string> {
  const out = new Map<string, string>();
  for (const [sourceId, receipt] of dispatchReceiptsIn(view)) out.set(sourceId, receipt.assignmentId);
  return out;
}

function receiptOf(body: string): DispatchReceipt | undefined {
  return extractReceipt(parse(body), 0);
}

function extractReceipt(value: unknown, depth: number): DispatchReceipt | undefined {
  if (depth > 6 || value === undefined || value === null) return undefined;
  if (typeof value === 'string') return extractReceipt(parse(value), depth + 1);
  if (Array.isArray(value)) {
    for (const part of value) {
      if (part && typeof part === 'object') {
        const text = (part as { text?: unknown }).text;
        if (typeof text === 'string') {
          const found = extractReceipt(parse(text), depth + 1);
          if (found) return found;
        }
      }
      const found = extractReceipt(part, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  if (obj['status'] === 'failed' || obj['isError'] === true || obj['error'] !== undefined) return undefined;
  // 先看嵌套包装（CommandReceipt.result、Codex mcpToolCall item.result.content、Antigravity rawOutput/content）
  for (const key of ['result', 'structuredContent', 'content', 'rawOutput', 'output']) {
    if (obj[key] !== undefined) {
      const found = extractReceipt(obj[key], depth + 1);
      if (found) return found;
    }
  }
  return parsePayload(obj);
}

function parsePayload(obj: Record<string, unknown>): DispatchReceipt | undefined {
  const assignment = asObject(obj['assignment']);
  const id = nonEmpty(assignment?.['assignmentId']) ?? nonEmpty(obj['assignmentId']);
  if (!id) return undefined;
  const state = asObject(obj['state']);
  const claim = asObject(obj['claim']);
  const claimant = asObject(claim?.['claimant']);
  const worker =
    asRoleAddress(obj['worker']) ??
    asRoleAddress(state?.['assignee']) ??
    asRoleAddress(claimant?.['role']) ??
    asRoleAddress(assignment?.['offeredTo']);
  const displayName = nonEmpty(obj['displayName']);
  const rawCode = nonEmpty(obj['reasonCode']);
  const reasonCode = rawCode && notReadyReasons.has(rawCode) ? (rawCode as RoleNotReadyReason) : undefined;
  const reason = nonEmpty(obj['reason']);
  const rawRetry = obj['retryAtMs'];
  const retryAtMs = typeof rawRetry === 'number' && Number.isFinite(rawRetry) && rawRetry >= 0 ? rawRetry : undefined;
  return {
    assignmentId: id,
    ...(worker ? { worker } : {}),
    ...(displayName ? { displayName } : {}),
    ...(typeof obj['created'] === 'boolean' ? { created: obj['created'] } : {}),
    ...(typeof obj['claimed'] === 'boolean' ? { claimed: obj['claimed'] } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(reason ? { reason } : {}),
    ...(retryAtMs !== undefined ? { retryAtMs } : {}),
  };
}

const asObject = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function asRoleAddress(v: unknown): RoleAddress | undefined {
  const o = asObject(v);
  if (!o) return undefined;
  const deviceId = nonEmpty(o['deviceId']);
  const instanceId = nonEmpty(o['instanceId']);
  const worldId = nonEmpty(o['worldId']);
  const roleId = nonEmpty(o['roleId']);
  return deviceId && instanceId && worldId && roleId ? { deviceId, instanceId, worldId, roleId } : undefined;
}

const parse = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

/** 验收只对这一次交付生效。旧版验收留在原单的 todos 里。 */
export function acceptedDeliveryId(a: AssignmentView) {
  const last = a.lastDelivery;
  // Match the writer's revision token. Older writers return the historical
  // acceptance id even after rework. dispatchDelivery checks its currency.
  if (last?.review && last.review !== 'accepted') return;
  const id = last?.deliveryId ?? a.deliveries.at(-1)?.delivery.deliveryId;
  return id && a.todos?.some(t => t.assignmentId === a.assignment.assignmentId && t.todoId === `accept:${id}` && t.status === 'accepted')
    ? id : undefined;
}

// Old hosts omit both pointers. A local withdrawal or transfer also changes
// ownership. If only the task advanced on the exact same delivery, keep the
// return visible until a new delivery arrives, without inventing a receipt.
type CachedDispatch = AssignmentView & { returnedDeliveryId?: string };
export function reconcileDispatch(prior: CachedDispatch | undefined, next: AssignmentView, invalidated: boolean): CachedDispatch {
  if (!prior || next.lastDelivery || next.lastRework || prior.state?.version !== next.state?.version) return next;
  const id = next.deliveries.at(-1)?.delivery.deliveryId;
  if (!id || prior.deliveries.at(-1)?.delivery.deliveryId !== id) return next;
  if (prior.returnedDeliveryId === id || next.version > prior.version || (invalidated && prior.version === undefined))
    return { ...next, returnedDeliveryId: id };
  return next;
}

/** 归属和交付各自推进。交付序号来自交付历史，任务版本还会因领单、返工而增长。 */
export function dispatchDelivery(a: CachedDispatch) {
  const last = a.lastDelivery;
  const delivery = last ? a.deliveries.find(d => d.delivery.deliveryId === last.deliveryId)?.delivery : a.deliveries.at(-1)?.delivery;
  if (!delivery) return;
  if (last?.review === 'superseded') return;
  if (last?.review === 'returned') return 'returned';
  if (a.returnedDeliveryId && a.returnedDeliveryId === delivery.deliveryId) return 'returned';
  const returned = a.lastRework;
  if (returned && returned.deliveryId === delivery.deliveryId && (!last || returned.assignmentVersion > last.assignmentVersion)) return 'returned';
  const stateVersion = last?.stateVersion ?? delivery.stateVersion;
  if (stateVersion !== undefined && stateVersion !== (a.state?.version ?? 0)) return;
  // Before explicit rework links, only a return can advance the task past
  // its last delivery without also changing the winning claim.
  if (last && last.assignmentVersion < a.version) return 'returned';
  if (last && last.assignmentVersion !== a.version) return;
  const to = a.state?.assignee ?? a.claim?.claimant.role;
  const from = delivery.sender?.role;
  if (to && from && (to.roleId !== from.roleId || to.worldId !== from.worldId ||
      to.deviceId !== from.deviceId || to.instanceId !== from.instanceId)) return;
  if (stateVersion === undefined && a.actions?.some(action => action.kind === 'transfer')) return;
  return acceptedDeliveryId(a) ? 'accepted' : 'delivered';
}
