import { expect, it } from 'vitest';
import type { RoundActivitySnapshot, RoundActivityView } from '@rawdesk/contracts/original';
import { item, message, occupancy, position, roundRef, worlds } from '../../src/ui/features/desk/fixtures.js';
import type { World } from '../../src/ui/features/desk/fixtures.js';
import { entering, Levels } from '../../src/ui/features/desk/levels.js';
import type { Route } from '../../src/ui/features/desk/live.js';
import { mergeRounds } from '../../src/ui/features/desk/rounds.js';
import { chatView, sidebarView } from '../../src/ui/features/desk/view.js';

const base = worlds.typical;
const roleId = base.chat.roleId;

// 一轮：几条记录，提交序号照给的写（排序看第一条的序号）
const round = (k: number, seqs: number[]): RoundActivityView => {
  const ref = roundRef(roleId, k);
  return { round: ref, state: 'released', items: seqs.map((s) => ({ ...item(ref, s, 'speech', `第 ${k} 轮 ${s}`), commitSequence: s })), unavailable: [] } as RoundActivityView;
};
const snapshot = (rounds: RoundActivityView[], watermark: number): RoundActivitySnapshot => ({ rounds, position: { ...position('s'), watermark } });
const order = (s: RoundActivitySnapshot) => s.rounds.map((r) => [r.round.attemptId.replace(`${roleId}-attempt-`, ''), r.items.length]);

it('reads only the rounds that changed and keeps them in start order', () => {
  const first = snapshot([round(1, [10, 11]), round(2, [20])], 30);
  // 没变：同一组轮（页面不重画），只记下新的 watermark
  const same = mergeRounds(first, snapshot([], 35));
  expect(same.rounds).toBe(first.rounds);
  expect(same.position.watermark).toBe(35);
  // 第 2 轮多了一条、第 3 轮开了：换掉第 2 轮，第 3 轮接在后面
  const next = mergeRounds(same, snapshot([round(2, [20, 31]), round(3, [32])], 40));
  expect(order(next)).toEqual([['1', 2], ['2', 2], ['3', 1]]);
  expect(next.position.watermark).toBe(40);
  // 一轮更早的（不在最近那页里）晚到的变化：排回它开始的位置，不排到最后
  const late = mergeRounds(next, snapshot([round(0, [5, 41])], 45));
  expect(order(late)).toEqual([['0', 2], ['1', 2], ['2', 2], ['3', 1]]);
});

// 别的岗位在群里发来、没 @ 它的话：引擎说下次开工再给它（nextRound）
const fromGroup = (busy: boolean): World => {
  const other = base.organization.worlds[0]!.roles.find((r) => r.address.roleId !== roleId)!.address.roleId;
  const said = message('g-1', 'group/fde', '今日已交付，暂无新任务，不用回复。', roleId, other);
  return {
    ...base,
    occupancy: new Map([[roleId, occupancy(roleId, busy ? 'inRound' : 'idle')]]),
    agents: new Map([[roleId, 'explicit']]),
    chat: {
      ...base.chat,
      rounds: { ...base.chat.rounds, rounds: [] },
      conversation: { ...base.chat.conversation, messages: [] },
      deliveries: { ...base.chat.deliveries, messages: [] },
      elsewhere: { messages: [said], deliveries: [{ message: { role: said.recipients[0]!, conversationId: 'group/fde', messageId: 'g-1' }, commandId: 'c', state: 'nextRound' }] },
    },
  };
};

it('says 未读, not 排队中, under a message the role will only read when it next starts work', () => {
  expect(chatView(fromGroup(false)).queued.map((a) => [a.id, a.side, a.delivery])).toEqual([['g-1', 'agent', 'unread']]);
  // 它正忙着别的轮：这才是排队中
  expect(chatView(fromGroup(true)).queued.map((a) => a.delivery)).toEqual(['afterRound']);
});

it('opens the business page when entering a business, and keeps the main area in that business when going back', () => {
  // 侧栏按组织分组（开源仓 d2）：进的是组织，业务页看它的主节点（见 view.ts 的 pageNodeOf）
  const business = sidebarView(base).orgs[0]!;
  const leader = business.roles[0]!.id;
  const route: Route = { page: 'chat', roleId: base.chat.roleId, inboxTab: 'pending', dock: false, sidebar: true, focus: 0 };
  // 点业务：侧栏到这一层，主区是业务页（不再直接进 Leader 的对话）
  const inside = { ...route, ...entering(route, business.id) };
  expect([inside.page, inside.level, inside.node, inside.roleId]).toEqual(['business', business.id, business.id, route.roleId]);
  // 在业务里和 Leader 对话，再返回：侧栏回首页，主区换成这个业务的业务页（不会还开着侧栏里已经看不见的 Leader）
  const talking = new Levels().follow(inside, { page: 'chat', roleId: leader }, base);
  expect(talking.level).toBe(business.id);
  const back = { ...talking, ...entering(talking, undefined) };
  expect([back.page, back.level, back.node]).toEqual(['business', undefined, business.id]);
  // 在架构页返回：只换侧栏
  const org = { ...inside, page: 'org' as const };
  expect(entering(org, undefined)).toEqual({ level: undefined });
});

it('leaves out rounds that left nothing behind, so the conversation does not open with a stack of empty gaps', () => {
  const empty = (k: number) => ({ round: roundRef(roleId, 100 + k), state: 'released', items: [], unavailable: [] }) as unknown as RoundActivityView;
  const before = chatView(base).rounds.map((r) => r.id);
  const crashed: World = { ...base, chat: { ...base.chat, rounds: { ...base.chat.rounds, rounds: [empty(1), empty(2), ...base.chat.rounds.rounds, empty(3)] } } };
  expect(chatView(crashed).rounds.map((r) => r.id)).toEqual(before);
});
