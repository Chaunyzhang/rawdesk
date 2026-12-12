import { expect, it } from 'vitest';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import { sampleTimeline, item, roundRef, worlds } from '../../src/ui/features/desk/fixtures.js';
import type { World } from '../../src/ui/features/desk/fixtures.js';
import { chatView, roundStatus, workSummary } from '../../src/ui/features/desk/view.js';

// 引擎把模型的思考报上来以后（activity.kind 'thinking'），工作记录里出一条“思考”（老板 2026-12-10，照 Claude 桌面端）
const base = worlds.typical;
const roleId = base.chat.roleId;
const ref = roundRef(roleId, 94);
let n = 0;
const at = (kind: string, body: string, extra: Record<string, unknown> = {}) =>
  item(ref, n++, kind as RoundActivityItem['activity']['kind'], body, extra as Partial<RoundActivityItem['activity']>);
const withRound = (items: RoundActivityItem[], state: RoundActivityView['state'] = 'released'): World => ({
  ...base,
  chat: { ...base.chat, timeline: sampleTimeline([{ round: ref, state, items, unavailable: [] }]) },
});
const roundOf = (w: World) => chatView(w).rounds.find((r) => r.id === ref.roundId)!;
const think = (body: string, durationMs?: number) => at('thinking', body, durationMs === undefined ? {} : { durationMs });

it('shows a thought as one step that says how long the model thought, with its text to open', () => {
  const [step] = roundOf(withRound([think('先看 git 状态\n再跑测试', 3200)])).work;
  expect(step).toMatchObject({ kind: 'think', text: '思考了 3 秒', thought: '先看 git 状态\n再跑测试', failed: false });
  expect(step).not.toHaveProperty('running');
});

it('says only 思考 when the driver could not time it, and keeps no text when the vendor withheld it', () => {
  const [plain, hidden] = roundOf(withRound([think('想一想'), think('', 800)])).work;
  expect(plain).toMatchObject({ kind: 'think', text: '思考' });
  expect(hidden).toMatchObject({ kind: 'think', text: '思考了不到 1 秒' });
  expect(hidden).not.toHaveProperty('thought');
  expect(roundOf(withRound([think('', 125_000)])).work[0]?.text).toBe('思考了 2 分 5 秒');
  expect(roundOf(withRound([think('', 120_000)])).work[0]?.text).toBe('思考了 2 分钟');
});

it('groups a thought with the steps right after it and counts it as the model acting', () => {
  const round = roundOf(withRound([think('先看状态', 2000), at('command', JSON.stringify({ command: 'git status' }), { toolName: 'Bash', toolCallId: 'c1' })], 'inRound'));
  const flow = round.segments.flatMap((s) => s.flow);
  expect(flow).toHaveLength(1);
  expect(flow[0]?.kind === 'work' && workSummary(flow[0].work)).toBe('思考、运行 1 个命令');
  expect(round.acted).toBe(true);
  expect(roundStatus(round, [])).toBe('正在运行命令');
  expect(workSummary([{ kind: 'think' }, { kind: 'think' }])).toBe('思考 2 次');
});
