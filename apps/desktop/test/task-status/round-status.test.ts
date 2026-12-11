import { expect, it } from 'vitest';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import { item, roundRef, worlds } from '../../src/ui/features/desk/fixtures.js';
import type { World } from '../../src/ui/features/desk/fixtures.js';
import { chatView, roundStatus, startingStatus, type CardView } from '../../src/ui/features/desk/view.js';

// 三个点前面写模型这会儿在干什么（老板 2026-12-10：“三个点加载时期没显示状态，比如思考，命令等”）
const base = worlds.typical;
const roleId = base.chat.roleId;
const ref = roundRef(roleId, 93);
let n = 0;
const at = (kind: RoundActivityItem['activity']['kind'], body: string, extra: Partial<RoundActivityItem['activity']> = {}) => item(ref, n++, kind, body, extra);
const withRound = (items: RoundActivityItem[], state: RoundActivityView['state'] = 'inRound', draft?: string): World => ({
  ...base,
  chat: {
    ...base.chat,
    rounds: { ...base.chat.rounds, rounds: [{ round: ref, state, items, unavailable: [] }] },
    ...(draft !== undefined ? { drafts: { [ref.roundId]: draft } } : {}),
  },
});
const roundOf = (w: World) => chatView(w).rounds.find((r) => r.id === ref.roundId)!;
const statusOf = (w: World, asks: CardView[] = []) => roundStatus(roundOf(w), asks);

const bash = (command: string, id: string) => at('command', JSON.stringify({ command }), { toolName: 'Bash', toolCallId: id });
const done = (id: string, name = 'Bash') => at('toolResult', 'ok', { toolName: name, toolCallId: id });
const read = (path: string, id: string) => at('toolCall', JSON.stringify({ file_path: path }), { toolName: 'Read', toolCallId: id });

it('says 思考中 while the round is open and the model has not done anything yet', () => {
  expect(statusOf(withRound([]))).toBe('思考中');
  expect(startingStatus).toBe('思考中');
});

it('says what the model is doing while its latest step has no result yet', () => {
  expect(statusOf(withRound([bash('npm test', 'c1')]))).toBe('正在运行命令');
  expect(statusOf(withRound([read('/work/a.md', 'r1')]))).toBe('正在读取文件');
  // 前一件做完了、后一件还在做：看最近那件
  expect(statusOf(withRound([bash('ls', 'c1'), done('c1'), read('/work/a.md', 'r1')]))).toBe('正在读取文件');
});

it('goes back to 思考中 once the step has its result or after the model has spoken', () => {
  expect(statusOf(withRound([bash('ls', 'c1'), done('c1')]))).toBe('思考中');
  expect(statusOf(withRound([bash('ls', 'c1'), done('c1'), at('speech', '看完了，再查一下。', { speechSource: 'action' })]))).toBe('思考中');
});

it('marks only steps without a result as running', () => {
  const work = roundOf(withRound([bash('ls', 'c1'), done('c1'), bash('pwd', 'c2')])).work;
  expect(work.map((w) => w.running ?? false)).toEqual([false, true]);
});

it('hides while the model is speaking and once the round is over', () => {
  expect(statusOf(withRound([], 'inRound', '我先看'))).toBeUndefined();
  expect(statusOf(withRound([bash('ls', 'c1')], 'released'))).toBeUndefined();
});

it('says 等你批准 while a permission request from this role waits for the owner', () => {
  const ask = { status: 'open', kind: 'execution.permissionPending' } as CardView;
  expect(statusOf(withRound([bash('rm -rf build', 'c1')]), [ask])).toBe('等你批准');
  // 别的找老板的事不算
  expect(statusOf(withRound([]), [{ status: 'open', kind: 'decision' } as CardView])).toBe('思考中');
});
