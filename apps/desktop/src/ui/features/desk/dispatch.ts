import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';

/**
 * 岗位用派单工具派出去的单子（老板 2026-12-08：“你就先把这个界面做明白”）：工作现场里“派单给 X”那一行要带上这单现在怎么样了。
 * 派单工具的结果里有引擎回的回执，单号在 result.assignment.assignmentId；Claude Code 把结果包成 [{type:'text', text:'<回执 JSON>'}]，
 * 别的驱动可能直接给回执 JSON，两种都认。报错的结果没有单号。
 * 一次派活（assignments_delegate：引擎替它新建临时 Worker、派单、领单，一步做完）也是派单，单号在 result.assignmentId。
 */
export const isDispatch = (i: RoundActivityItem) => /^mcp__rawdesk__assignments_(dispatch|delegate)$/.test(i.activity.toolName ?? '');

/** 一轮里每次派单（按派单那次调用的 sourceId）派出去的单号；还没出结果、出错的不在里面 */
export function dispatchedIn(view: RoundActivityView): Map<string, string> {
  const results = new Map(view.items.filter((i) => i.activity.kind === 'toolResult' && i.activity.toolCallId && !i.activity.isError).map((i) => [i.activity.toolCallId, i]));
  const out = new Map<string, string>();
  for (const i of view.items) {
    if (i.activity.kind !== 'toolCall' || !isDispatch(i) || !i.activity.toolCallId) continue;
    const result = results.get(i.activity.toolCallId);
    const id = result && assignmentIdOf(result.body);
    if (id) out.set(i.sourceId, id);
  }
  return out;
}

function assignmentIdOf(body: string): string | undefined {
  const parsed = parse(body);
  const receipts = Array.isArray(parsed) ? parsed.map((part) => (part && typeof part === 'object' ? parse(String((part as { text?: unknown }).text ?? '')) : undefined)) : [parsed];
  for (const r of receipts) {
    const result = (r as { result?: { assignmentId?: unknown; assignment?: { assignmentId?: unknown } } } | undefined)?.result;
    const id = result?.assignment?.assignmentId ?? result?.assignmentId;
    if (typeof id === 'string' && id) return id;
  }
  return undefined;
}

const parse = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
