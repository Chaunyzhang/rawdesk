import { expect, it } from 'vitest';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import type { SystemMessage } from '@rawdesk/contracts/owner';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { item, message, roundRef, worlds } from '../../src/ui/features/desk/fixtures.js';
import type { World } from '../../src/ui/features/desk/fixtures.js';
import { dispatchedIn } from '../../src/ui/features/desk/dispatch.js';
import { isSystemMessageOpen } from '../../src/ui/features/desk/system-item.js';
import { chatView, globalReminders, inboxItems } from '../../src/ui/features/desk/view.js';

const base = worlds.typical;
const roleId = base.chat.roleId;
const ref = roundRef(roleId, 91);
const leader = base.organization.worlds[0]!.roles.find((r) => r.address.roleId !== roleId)!;
let n = 0;
const at = (kind: RoundActivityItem['activity']['kind'], body: string, extra: Partial<RoundActivityItem['activity']> = {}) => item(ref, n++, kind, body, extra);

// 派单工具的一来一回：结果照 Claude Code 的样子包成 [{type:'text', text:'<回执>'}]
const receipt = (assignmentId: string) =>
  JSON.stringify([{ type: 'text', text: JSON.stringify({ commandId: 'c-1', commitSequence: 129, status: 'applied', result: { assignment: { assignmentId, offeredTo: leader.address }, version: 1, deliveries: [] } }) }]);
const dispatch = (toolCallId: string, assignmentId?: string, isError = false) => [
  at('toolCall', JSON.stringify({ target: {}, params: { offeredTo: leader.address, messageId: `m-${toolCallId}`, body: '【老板交办】调研' } }),
    { toolName: 'mcp__rawdesk__assignments_dispatch', toolCallId }),
  at('toolResult', assignmentId ? receipt(assignmentId) : '{"code":"CONFLICT"}', { toolName: 'mcp__rawdesk__assignments_dispatch', toolCallId, ...(isError ? { isError } : {}) }),
];

const assignment = (assignmentId: string, more: Partial<AssignmentView> = {}): AssignmentView => ({
  version: 1,
  assignment: {
    assignmentId, dispatchCommandId: 'c-1', scope: 'world', worldId: 'company-1', offeredTo: leader.address,
    origin: { role: base.organization.worlds[0]!.roles[0]!.address, conversationId: 'direct/x', messageId: 'm-1' },
    workspace: { ownerDeviceId: 'device-1', rootId: 'root-1', relativePath: '.' },
  },
  worktrees: [],
  deliveries: [],
  ...more,
});

const withRound = (items: RoundActivityItem[], extra: Partial<World> = {}): World => ({
  ...base,
  ...extra,
  chat: { ...base.chat, rounds: { ...base.chat.rounds, rounds: [{ round: ref, state: 'released', items, unavailable: [] } as RoundActivityView] } },
});
const work = (w: World) => chatView(w).rounds.find((r) => r.id === ref.roundId)!.work;

it('finds the assignment each dispatch made, from the receipt in its result', () => {
  const ok = dispatch('d-1', 'a-1');
  const failed = dispatch('d-2', undefined, true);
  const view = { round: ref, state: 'released', items: [...ok, ...failed], unavailable: [] } as RoundActivityView;
  expect([...dispatchedIn(view)]).toEqual([[ok[0]!.sourceId, 'a-1']]);
});

it('shows on the dispatch row how the assignment stands now', () => {
  const items = dispatch('d-3', 'a-3');
  const status = (a: AssignmentView, agent: 'missing' | 'explicit' = 'explicit') =>
    work(withRound(items, { dispatches: new Map([['a-3', a]]), agents: new Map([[leader.address.roleId, agent]]) }))[0]!.dispatch?.text;
  expect(work(withRound(items))[0]!.dispatch).toBeUndefined();
  expect(status(assignment('a-3'))).toBe('待领取');
  expect(status(assignment('a-3'), 'missing')).toBe('等待连接 Agent');
  const claimed = { assignmentId: 'a-3', status: 'claimed' as const, assignee: leader.address, version: 2 };
  expect(status(assignment('a-3', { state: claimed }))).toBe('进行中');
  const delivered = assignment('a-3', { state: claimed, deliveries: [{ artifacts: [], delivery: { assignmentId: 'a-3', deliveryId: 'x' } } as unknown as AssignmentView['deliveries'][number]] });
  expect(status(delivered)).toBe('已交货');
  expect(status(assignment('a-3', { state: { ...claimed, status: 'withdrawn' } }), 'missing')).toBe('已撤回');
});

it('treats a one-call delegate like a dispatch: names the task, shows how it stands and who took it', () => {
  // 引擎一步新建临时 Worker、派单、替它领单；回执里单号在 result.assignmentId
  const worker = { ...leader.address, roleId: 'worker-7' };
  const items = [
    at('toolCall', JSON.stringify({ params: { task: '查预设模板在哪调', prompt: '只读调查' } }), { toolName: 'mcp__rawdesk__assignments_delegate', toolCallId: 'g-1' }),
    at('toolResult', JSON.stringify([{ type: 'text', text: JSON.stringify({ status: 'applied', result: { worker, displayName: '查预设模板在哪调', created: true, assignmentId: 'a-7', claimed: true } }) }]),
      { toolName: 'mcp__rawdesk__assignments_delegate', toolCallId: 'g-1' }),
  ];
  const view = { round: ref, state: 'released', items, unavailable: [] } as RoundActivityView;
  expect([...dispatchedIn(view)]).toEqual([[items[0]!.sourceId, 'a-7']]);
  const claimed = assignment('a-7', { state: { assignmentId: 'a-7', status: 'claimed', assignee: worker, version: 2 } });
  const [row] = work(withRound(items, { dispatches: new Map([['a-7', claimed]]) }));
  expect(row).toMatchObject({ text: '派给 Worker：查预设模板在哪调', dispatch: { text: '进行中' }, roleId: 'worker-7' });
  // 单子还没读到：照样写派给谁，不给状态也不给点开
  expect(work(withRound(items))[0]).not.toHaveProperty('roleId');
});

// 写 undefined 的字段是“这条没有”：提醒类才有 state，出错、通知没有
const notice = (more: { [K in keyof SystemMessage]?: SystemMessage[K] | undefined }): SystemMessage => {
  const m: Record<string, unknown> = { ...defaults, ...more };
  for (const k of Object.keys(m)) if (m[k] === undefined) delete m[k];
  return m as SystemMessage;
};
const defaults: SystemMessage = {
  itemId: '["execution.accountMissing",null,"leader"]',
  kind: 'execution.accountMissing',
  category: 'reminder',
  body: 'Leader还没选 Agent。选好后就能开工。',
  details: {},
  scope: 'world',
  worldId: 'company-1',
  createdAtMs: 1,
  updatedAtMs: 2,
  sourceRole: leader.address,
  state: 'active',
};

it('tracks open vs cleared engine system messages without dropping role-less messages', () => {
  expect(isSystemMessageOpen(notice({}))).toBe(true);
  expect(isSystemMessageOpen(notice({ state: 'cleared' }))).toBe(false);
  // 出错类没有 state：一直开着，老板在本机关上
  expect(isSystemMessageOpen(notice({ kind: 'runtime.failed', category: 'error', state: undefined }))).toBe(true);
  expect(isSystemMessageOpen(notice({ kind: 'organization.changed', category: 'notification', state: undefined, details: { handled: true } }))).toBe(false);
  expect(isSystemMessageOpen(notice({ kind: 'runtime.buildFailed', category: 'error', state: undefined, sourceRole: undefined }))).toBe(true);
  // 引擎收掉的出错提醒（岗位后来发出去了）：details.handled
  expect(isSystemMessageOpen(notice({ kind: 'execution.invalidReport', category: 'error', state: undefined, details: { handled: true } }))).toBe(false);
  expect(isSystemMessageOpen(notice({ kind: 'execution.invalidReport', category: 'error', state: undefined, details: { handled: false } }))).toBe(true);
});

it('keeps system messages out of inboxItems, puts execution reminders in role chat and runtime/budget notices in globalReminders', () => {
  const mine = { ...leader.address, roleId };
  const own = notice({ sourceRole: mine });
  const failed = notice({ itemId: 'rt-1', kind: 'runtime.failed', category: 'error', state: undefined, body: 'RawDesk 换新版本没成功。' });
  const budget = notice({ itemId: 'b-1', kind: 'budget.alert', category: 'notification', state: undefined, body: '这个世界的预算已用到 80%。', sourceRole: undefined });
  const w: World = { ...base, inbox: { ...base.inbox, items: [] }, systemMessages: [own, failed, budget] };
  const chat = chatView(w);
  expect(chat.reminders.map((r) => r.body)).toEqual(['Leader还没选 Agent。选好后就能开工。']);
  expect(chat.asks.map((a) => a.id)).not.toContain(budget.itemId);
  expect(globalReminders(w).map((r) => r.body)).toEqual(['RawDesk 换新版本没成功。', '这个世界的预算已用到 80%。']);
  expect(inboxItems(w)).toHaveLength(0);
});

it('keeps an answered question in the round that asked it, and an open one at the end of the chat', () => {
  const ask = (itemId: string) => at('toolCall', JSON.stringify({ target: {}, params: { itemId, conversationId: `owner/${roleId}`, requestKind: 'decision', body: '留还是撤？' } }),
    { toolName: 'mcp__rawdesk__inbox_ask', toolCallId: `ask-${itemId}` });
  const question = (itemId: string, status: 'open' | 'resolved') => ({
    itemId, sourceId: itemId, kind: 'decision', body: '留还是撤？', status, options: ['保留', '归档'],
    sourceRole: { ...leader.address, roleId }, conversationId: `owner/${roleId}`, scope: 'world' as const, visibility: 'world' as const, worldId: 'company-1',
    ...(status === 'resolved' ? { responses: [{ kind: 'decision' as const, option: '归档' } as unknown as NonNullable<World['inbox']['items'][number]['responses']>[number]] } : {}),
  });
  const w = withRound([ask('q-1'), ask('q-2')], { inbox: { ...base.inbox, items: [question('q-1', 'resolved'), question('q-2', 'open')] } });
  const chat = chatView(w);
  const round = chat.rounds.find((r) => r.id === ref.roundId)!;
  expect(round.cards.map((c) => [c.id, c.status, c.answer])).toEqual([['q-1', 'resolved', '归档']]);
  expect(chat.asks.map((c) => c.id)).toEqual(['q-2']);
});

it('keeps the thinking dots under a message the engine just took while the role has not started its round yet', () => {
  const sent = message('m-new', `owner/${roleId}`, '帮我看看进度', roleId);
  const idle = (agent: 'explicit' | 'missing'): World => ({
    ...base,
    occupancy: new Map([[roleId, {} as never]]),
    agents: new Map([[roleId, agent]]),
    chat: {
      ...base.chat,
      rounds: { ...base.chat.rounds, rounds: [] },
      conversation: { ...base.chat.conversation, messages: [sent] },
      deliveries: { ...base.chat.deliveries, messages: [{ message: { role: leader.address, conversationId: `owner/${roleId}`, messageId: 'm-new' }, commandId: 'c', state: 'queued' }] },
    },
  });
  const ready = chatView(idle('explicit'));
  expect(ready.starting).toBe(true);
  expect(ready.queued.map((a) => [a.id, a.delivery])).toEqual([['m-new', undefined]]);
  // 没连 Agent：开不了轮，照旧写“未开始”，不出三个点
  const gated = chatView(idle('missing'));
  expect(gated.starting).toBe(false);
  expect(gated.queued.map((a) => a.delivery)).toEqual(['waitStart']);
});
