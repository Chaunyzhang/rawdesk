import { expect, it } from 'vitest';
import type { SystemMessage } from '@rawdesk/contracts/owner';
import { worlds } from '../../src/ui/features/desk/fixtures.js';
import type { World } from '../../src/ui/features/desk/fixtures.js';
import { openReminders } from '../../src/ui/features/desk/reminders.js';
import { chatView } from '../../src/ui/features/desk/view.js';

const base = worlds.typical;
const role = base.organization.worlds[0]!.roles.find((r) => r.address.roleId === base.chat.roleId)!.address;

// 引擎每一轮各发一条 execution.invalidReport（条目 id 带这一轮的 attemptId），正文是固定的三句之一
const report = (attempt: number, body: string): SystemMessage => ({
  itemId: JSON.stringify(['execution.invalidReport', `attempt-${attempt}`]),
  kind: 'execution.invalidReport',
  category: 'error',
  body,
  details: {},
  scope: 'world',
  worldId: 'company-1',
  createdAtMs: attempt,
  updatedAtMs: attempt,
  sourceRole: role,
});
const unsent = 'Worker-试跑 这一轮没能发出去，已放回队列。';
// 系统消息单独放在 world.systemMessages（不进“找老板的事”）
const withItems = (messages: SystemMessage[]): World => ({ ...base, systemMessages: messages });

it('folds the same notice from round after round into one banner that counts them', () => {
  // 老板 2026-12-09：Antigravity 开不了会话，引擎一轮轮放回队列重发，一个 Worker 顶上叠了 11 条一样的横幅
  const chat = chatView(withItems(Array.from({ length: 11 }, (_, i) => report(i, unsent))));
  expect(chat.reminders).toHaveLength(11);
  const open = openReminders(chat.reminders, []);
  expect(open).toHaveLength(1);
  expect(open[0]).toMatchObject({ kind: 'execution.invalidReport', variant: 'unsent', count: 11 });
  // 关上这一条就是关上合进来的全部
  expect(openReminders(chat.reminders, open[0]!.stamps)).toEqual([]);
});

it('keeps different notices apart and tells the three invalid-report cases apart', () => {
  const chat = chatView(withItems([
    report(1, unsent),
    report(2, 'Worker-试跑 交回的汇报格式不对，没能记下。'),
    report(3, 'Worker-试跑 这一轮的执行结果没能记下，还需要核对。'),
    report(4, unsent),
  ]));
  const open = openReminders(chat.reminders, []);
  expect(open.map((r) => [r.variant, r.count]).sort()).toEqual([['format', 1], ['unconfirmed', 1], ['unsent', 2]]);
  // 本机关上的那条不算：剩下的照样并
  const one = chat.reminders.find((r) => r.variant === 'unsent')!.stamp;
  expect(openReminders(chat.reminders, [one]).find((r) => r.variant === 'unsent')).toMatchObject({ count: 1 });
});

it('reads the count the engine keeps in one notice, and shows it again once the engine stops retrying', () => {
  // 引擎改了以后：一个岗位连续没发出去只留一条，原地写“连续第 N 次”；连续 3 次就停了重试
  const second = chatView(withItems([report(1, 'Worker-试跑 这一轮没能发出去，已放回队列（连续第 2 次）。')])).reminders;
  const held = chatView(withItems([report(1, 'Worker-试跑 连续 3 次没能发出去，已停止重试；给它发条消息会再试一次。')])).reminders;
  expect(openReminders(second, [])[0]).toMatchObject({ variant: 'unsent', count: 2 });
  expect(openReminders(held, [])[0]).toMatchObject({ variant: 'held', count: 3 });
  // 本机关上了“已放回队列”那条，变成“已停止重试”时再出来
  expect(openReminders(held, second.map((r) => r.stamp))).toHaveLength(1);
});
