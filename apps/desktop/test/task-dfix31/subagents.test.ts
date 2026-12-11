import { expect, it } from 'vitest';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import { item, roundRef, worlds, type World } from '../../src/ui/features/desk/fixtures.js';
import { chatView } from '../../src/ui/features/desk/view.js';

const base = worlds.typical;
const roleId = base.chat.roleId;
const ref = roundRef(roleId, 320);
let n = 0;
const at = (kind: RoundActivityItem['activity']['kind'], body: string, extra: Partial<RoundActivityItem['activity']> = {}, sourceId?: string) => {
  const one = item(ref, n++, kind, body, extra);
  return sourceId ? { ...one, sourceId } : one;
};

const withRound = (
  items: RoundActivityItem[],
  opts: { state?: RoundActivityView['state']; latestProgress?: RoundActivityView['latestProgress']; draft?: string } = {},
): World => ({
  ...base,
  chat: {
    ...base.chat,
    rounds: {
      ...base.chat.rounds,
      rounds: [{ round: ref, state: opts.state ?? 'inRound', items, unavailable: [], ...(opts.latestProgress ? { latestProgress: opts.latestProgress } : {}) }],
    },
    ...(opts.draft !== undefined ? { drafts: { [ref.roundId]: opts.draft } } : {}),
  },
});

const roundOf = (w: World) => chatView(w).rounds.find((r) => r.id === ref.roundId)!;

it('absorbs running taskId-only subagent events before toolResult arrives and attaches taskId-only latestProgress as readable text', () => {
  const items = [
    at('subagent', JSON.stringify({ subagent_type: 'Explore', description: '查登录路径', prompt: '找登录脚本' }), {
      toolName: 'Agent',
      toolCallId: 'ag-run-1',
    }),
    // background_tasks_changed 和 driver.subagent 在运行中只有 taskId，没有 toolCallId
    at('subagent', JSON.stringify({ task_id: 'task-live-1', task_type: 'local_agent', description: '查登录路径' }), {
      taskId: 'task-live-1',
    }),
    at('subagent', JSON.stringify({ kind: 'driver.subagent', child: { taskId: 'task-live-1', taskGeneration: 1 }, event: 'start' }), {
      taskId: 'task-live-1',
    }),
    at('subagent', JSON.stringify({ kind: 'driver.subagent', child: { taskId: 'task-live-1', taskGeneration: 1 }, event: 'output', output: 'searching...' }), {
      taskId: 'task-live-1',
    }),
  ];
  const latestProgress = [
    {
      taskId: 'task-live-1',
      sourceSequence: 12,
      body: JSON.stringify({
        type: 'system',
        subtype: 'task_progress',
        task_id: 'task-live-1',
        description: '正在搜索 agents.ts',
        summary: '正在分析登录模块',
      }),
    },
  ];
  const round = roundOf(withRound(items, { latestProgress }));
  // 运行中不能画出一排光秃秃的“交给子代理”
  expect(round.work.map((w) => w.text)).toEqual(['交给子代理 查登录路径']);
  // 仅带 taskId 的 latestProgress 必须挂到对应子代理调用上，且提炼为可读文本而非原始 JSON
  expect(round.work[0]!.progress).toBe('正在分析登录模块');
});

it('preserves nested grandchild subagent records, filters inner process echoes, and keeps subagent conversation_send', () => {
  const leader = base.organization.worlds[0]!.roles.find((r) => r.address.roleId !== roleId)!;
  const items = [
    at('subagent', JSON.stringify({ description: '一层子代理', prompt: '协调调研' }), {
      toolName: 'Agent',
      toolCallId: 'sub-L1',
    }),
    // 子代理内部的嵌套子代理调用（parentToolCallId = sub-L1）
    at('subagent', JSON.stringify({ description: '二层孙代理', prompt: '查底层文件' }), {
      toolName: 'Agent',
      toolCallId: 'sub-L2',
      parentToolCallId: 'sub-L1',
    }),
    // 子代理内部的过程回声（应过滤，不进只读记录）
    at('subagent', JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 't-L2' }), {
      toolCallId: 'sub-L2',
      taskId: 't-L2',
      parentToolCallId: 'sub-L1',
    }),
    // 孙代理的步骤和发言（parentToolCallId = sub-L2）
    at('toolCall', JSON.stringify({ file_path: '/work/src/auth.ts' }), {
      toolName: 'Read',
      toolCallId: 'read-L2',
      parentToolCallId: 'sub-L2',
    }),
    at('speech', '孙代理查到了 auth.ts 的逻辑。', { parentToolCallId: 'sub-L2' }),
    // 子代理内部调用 conversation_send（不能被 isWork 静默吞掉）
    at(
      'toolCall',
      JSON.stringify({
        params: { messageId: 'm-sub-1', conversationId: 'direct/x', body: '同步进展', recipients: [leader.address] },
      }),
      { toolName: 'mcp__rawdesk__conversation_send', toolCallId: 'send-L1', parentToolCallId: 'sub-L1' },
    ),
  ];

  const round = roundOf(withRound(items, { state: 'released' }));
  expect(round.work).toHaveLength(1);
  const steps = round.work[0]!.record?.steps ?? [];
  expect(steps.map((s) => [s.kind, s.text])).toEqual([
    ['subagent', '交给子代理 二层孙代理'],
    ['read', '读取 auth.ts'], // 读文件单独算一种（读取、写入、修改分开，见 view.ts 的 WorkKind）
    ['speech', '孙代理查到了 auth.ts 的逻辑。'],
    ['tool', `发消息给 ${leader.displayName}：同步进展`],
  ]);
});

it('does not let subagent process echoes break reply or streaming-draft retelling deduplication', () => {
  const original = '老板，我已经查完登录链路，结论是没有读取任何本地凭据文件，全部走官方命令行登录流程。';
  const retold = '老板，我已经查完登录链路了，结论是没有读取任何本地凭据文件，全部走官方命令行登录流程。';
  const items = [
    at('subagent', JSON.stringify({ description: '核查登录' }), { toolName: 'Agent', toolCallId: 'ag-d1' }),
    at(
      'toolCall',
      JSON.stringify({ params: { messageId: 'm-owner-1', conversationId: `owner/${roleId}`, body: original, recipients: [] } }),
      { toolName: 'mcp__rawdesk__conversation_send', toolCallId: 'send-o1' },
    ),
    // 子代理过程回声夹在 conversation_send 与轮末复述 / 草稿之间
    at('subagent', JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 't-d1' }), {
      toolCallId: 'ag-d1',
      taskId: 't-d1',
    }),
    at('speech', retold, { speechSource: 'reply' }),
  ];

  const round = roundOf(withRound(items, { state: 'released' }));
  expect(round.reply.map((r) => r.text)).toEqual([original]);

  // 正在说的草稿在过程回声之后复述同一段话时，仍被 retelling 去重隐藏
  const liveItems = items.slice(0, 3);
  const liveRound = roundOf(withRound(liveItems, { state: 'inRound', draft: retold.slice(0, 28) }));
  expect(liveRound.draft).toBeUndefined();
});

it('recognizes Antigravity invoke_subagent and deduplicates Codex nameless started/completed subagent pairs', () => {
  const agyCall = at(
    'toolCall',
    JSON.stringify({ sessionUpdate: 'tool_call', name: 'invoke_subagent', rawInput: { Role: 'Codebase Researcher', Prompt: '检查跨平台路径' } }),
    { toolName: 'invoke_subagent', toolCallId: 'agy-sub-1' },
  );
  const agyChild = at('toolCall', JSON.stringify({ file_path: '/repo/agents.ts' }), {
    toolName: 'read_file',
    toolCallId: 'agy-r1',
    parentToolCallId: 'agy-sub-1',
  });
  const codexStarted = at(
    'subagent',
    JSON.stringify({ type: 'collabAgentToolCall', id: 'cx-sub-1', description: '跑测试套件', status: 'inProgress' }),
    { toolCallId: 'cx-sub-1' },
  );
  const codexCompleted = at(
    'subagent',
    JSON.stringify({ type: 'collabAgentToolCall', id: 'cx-sub-1', description: '跑测试套件', status: 'failed' }),
    { toolCallId: 'cx-sub-1' },
  );

  const round = roundOf(withRound([agyCall, agyChild, codexStarted, codexCompleted], { state: 'released' }));
  expect(round.work).toHaveLength(2);
  expect(round.work[0]).toMatchObject({
    kind: 'subagent',
    text: '交给子代理 Codebase Researcher',
    record: { prompt: '检查跨平台路径', steps: [{ kind: 'read', text: '读取 agents.ts', failed: false }] },
  });
  expect(round.work[1]).toMatchObject({
    kind: 'subagent',
    text: '交给子代理 跑测试套件',
    failed: true,
  });
});
