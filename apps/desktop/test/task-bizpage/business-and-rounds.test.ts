import { expect, it } from 'vitest';
import type { RoundActivityView } from '@rawdesk/contracts/original';
import { sampleTimeline, message, occupancy, position, roundRef, worlds } from '../../src/ui/features/desk/fixtures.js';
import type { World } from '../../src/ui/features/desk/fixtures.js';
import { entering, Levels } from '../../src/ui/features/desk/levels.js';
import type { Route } from '../../src/ui/features/desk/live.js';
import { chatView, sidebarView } from '../../src/ui/features/desk/view.js';

const base = worlds.typical;
const roleId = base.chat.roleId;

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
      timeline: { position: position('s'), entries: [{ kind: 'message', commitSequence: 1, value: said, status: 'pending' }] },
      deliveryStates: new Map([['g-1', { state: 'nextRound' }]]),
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
  const crashed: World = { ...base, chat: { ...base.chat, timeline: { ...base.chat.timeline,
    entries: [...sampleTimeline([empty(1), empty(2)]).entries, ...base.chat.timeline.entries.slice(0, -1), ...sampleTimeline([empty(3)]).entries, ...base.chat.timeline.entries.slice(-1)] } } };
  expect(chatView(crashed).rounds.map((r) => r.id)).toEqual(before);
});

it('shows queue status during startup before the engine chooses insertion or the next round', () => {
  const w = fromGroup(true);
  w.occupancy.set(roleId, occupancy(roleId, 'starting'));
  for (const [state, label] of [
    ['queued', 'queued'], ['dispatching', 'inject'], ['nextRound', 'afterRound'], ['vendorAccepted', undefined],
  ] as const) {
    w.chat.deliveryStates!.set('g-1', { state });
    expect(chatView(w).queued[0]?.delivery).toBe(label);
  }
});

it('does not leave an incoming pending bubble blank while fine-grained delivery is still loading', () => {
  const w = fromGroup(true);
  w.chat.deliveryStates!.clear();
  expect(chatView(w).queued[0]?.delivery).toBe('pending');
  w.chat.deliveryStates!.set('g-1', { state: 'queued' });
  expect(chatView(w).queued[0]?.delivery).toBe('queued');
  w.chat.deliveryStates!.set('g-1', { state: 'needsReconciliation' });
  expect(chatView(w).queued[0]?.delivery).toBe('unconfirmed');
});
