import { expect, it } from 'vitest';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import { sampleTimeline, message, item, roundRef, worlds } from '../../src/ui/features/desk/fixtures.js';
import type { World } from '../../src/ui/features/desk/fixtures.js';
import { chatView, sidebarView } from '../../src/ui/features/desk/view.js';
import { workText } from '../../src/ui/features/desk/work-text.js';

const base = worlds.typical;
const roleId = base.chat.roleId;
const ref = roundRef(roleId, 90);
let n = 0;
const at = (kind: RoundActivityItem['activity']['kind'], body: string, extra: Partial<RoundActivityItem['activity']> = {}, sourceId?: string) => {
  const one = item(ref, n++, kind, body, extra);
  return sourceId ? { ...one, sourceId } : one;
};
const withRound = (items: RoundActivityItem[], state: RoundActivityView['state'] = 'released', draft?: string): World => ({
  ...base,
  chat: {
    ...base.chat,
    timeline: sampleTimeline([{ round: ref, state, items, unavailable: [] }], draft),
  },
});
const roundOf = (w: World) => chatView(w).rounds.find((r) => r.id === ref.roundId)!;

it('words each thing done as an action and what it acted on, never the raw input', () => {
  const call = (toolName: string, body: string, kind: RoundActivityItem['activity']['kind'] = 'toolCall', extra: Partial<RoundActivityItem['activity']> = {}) =>
    workText(item(ref, n++, kind, body, { toolName, ...extra }));
  expect(call('Bash', '{"command":"pnpm test\\necho done","description":"Run tests"}', 'command')).toBe('运行 pnpm test');
  expect(call('Write', '{"file_path":"/Users/someone/work/verified.txt","content":"ok"}')).toBe('写入 verified.txt');
  expect(call('Read', '{"file_path":"notes/a.md"}')).toBe('读取 a.md');
  expect(call('Grep', '{"pattern":"TODO","path":"src/ui"}')).toBe('搜索 “TODO” · ui');
  expect(call('Glob', '{"pattern":"**/*.ts"}')).toBe('查找文件 “**/*.ts”');
  expect(call('WebFetch', '{"url":"https://example.com/a?b=1","prompt":"summary"}')).toBe('打开网页 example.com');
  expect(call('Task', '{"description":"Check the tests","prompt":"long","subagent_type":"general"}', 'subagent')).toBe('交给子代理 Check the tests');
  expect(call('Task', 'Check the tests', 'subagent')).toBe('交给子代理 Check the tests');
  expect(call('ToolSearch', '{"query":"slack send"}')).toBe('查找工具 “slack send”');
  expect(call('mcp__github__create_issue', '{"title":"Crash on start"}')).toBe('github · create_issue Crash on start');
  expect(call('mcp__rawdesk__assignments_list', '{"target":{"worldId":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}')).toBe('查看任务单');
  expect(call('mcp__rawdesk__assignments_dispatch', '{"target":{},"params":{"title":"写周报"}}')).toBe('派单 写周报');
  expect(call('Mystery', '{"id":"00000000-0000-4000-8000-000000000001"}')).toBe('Mystery');
  expect(call('constructor', '{}')).toBe('constructor');
  expect(workText(item(ref, n++, 'fileChange', 'two files', { files: ['/w/notes/a.md', '/w/notes/b.md'] }))).toBe('修改 a.md 等 2 个文件');
});

it('does not show a letter sent with a dispatch as words to the owner, and names who the dispatch went to', () => {
  const leader = base.organization.worlds[0]!.roles.find((r) => r.address.roleId !== roleId)!;
  const dispatch = at('toolCall', JSON.stringify({ target: {}, params: { offeredTo: leader.address, messageId: 'm-9', body: '【老板交办】调研' } }),
    { toolName: 'mcp__rawdesk__assignments_dispatch', toolCallId: 'dispatch-1' });
  const items = [
    dispatch,
    at('toolResult', '{"status":"received"}', { toolName: 'mcp__rawdesk__assignments_dispatch', toolCallId: 'dispatch-1' }),
    at('speech', '老板，已经派出去了。', { speechSource: 'reply' }),
  ];
  const w = withRound(items);
  w.chat.timeline.entries.splice(2, 0, { kind: 'action', action: 'dispatch', commitSequence: 2,
    value: { ...message('m-9', 'direct/x', '【老板交办】调研', leader.address.roleId, roleId), round: ref } });
  const round = roundOf(w);
  expect(round.reply.map((r) => r.text)).toEqual(['老板，已经派出去了。']);
  expect(round.work.map((w) => w.text)).toEqual([`派单给 ${leader.displayName}`]);
});

it('lists a temporary worker once, under the workers, even when the engine also lists it among the roles', () => {
  const worker = base.workers.workers.find((x) => !x.worker.archived)!;
  const org = base.organization.worlds[0]!;
  const w: World = {
    ...base,
    organization: { ...base.organization, worlds: [{ ...org, roles: [...org.roles, { address: worker.worker.role, displayName: worker.displayName }] }, ...base.organization.worlds.slice(1)] },
  };
  const s = sidebarView(w);
  const everywhere = [...s.top, ...s.workers, ...s.orgs.flatMap((o) => [...o.roles, ...o.workers])].filter((x) => x.id === worker.worker.role.roleId);
  expect(everywhere).toHaveLength(1);
  expect(s.top.some((x) => x.id === worker.worker.role.roleId)).toBe(false);
});

it('words opening a temporary worker with its name', () => {
  expect(workText(item(ref, n++, 'toolCall', '{"target":{},"params":{"presetRoleKey":"leader","displayName":"Leader-FDE调研"}}', { toolName: 'mcp__rawdesk__organization_spawn_worker' })))
    .toBe('新建临时 Worker Leader-FDE调研');
});

it('keeps what a sub-agent says and does out of the role\'s own words and steps, but shows the hand-off', () => {
  const parent = { parentToolCallId: 'agent-1' };
  const items = [
    at('toolCall', '{"subagent_type":"Explore","description":"Find preset path","run_in_background":true}', { toolName: 'Agent', toolCallId: 'agent-1' }),
    at('speech', '老板，收到。我派了一个子代理去查，结果出来再跟您说。', { speechSource: 'action' }),
    at('toolCall', '{"file_path":"/work/apps/engine/src/main.ts"}', { toolName: 'Read', toolCallId: 'read-1', ...parent }),
    at('speech', 'Now engine loading.', { speechSource: 'action', ...parent }),
    at('speech', '这次只答了一部分。预设逻辑在 packages/domains/organization/src/preset.ts（第 49、65、92 行）。', { speechSource: 'action', ...parent }),
  ];
  const round = roundOf(withRound(items));
  expect(round.reply.map((r) => r.text)).toEqual(['老板，收到。我派了一个子代理去查，结果出来再跟您说。']);
  expect(round.work.map((w) => w.text)).toEqual(['交给子代理 Find preset path']);
  expect(round.segments.flatMap((s) => s.reply.map((r) => r.text))).toEqual(['老板，收到。我派了一个子代理去查，结果出来再跟您说。']);
  // 子代理那一步点开是它的只读记录：做的事、说的话按先后
  expect(round.work[0]).toMatchObject({ kind: 'subagent', record: { steps: [
    { kind: 'read', text: '读取 main.ts', failed: false },
    { kind: 'speech', text: 'Now engine loading.' },
    { kind: 'speech', text: '这次只答了一部分。预设逻辑在 packages/domains/organization/src/preset.ts（第 49、65、92 行）。' },
  ] } });
  expect(round.work[0]!.record).not.toHaveProperty('prompt');
});

it('counts a sub-agent once, not once per event Claude Code sends about it', () => {
  // 真实记录（RAW 2026-12-08）：派出那次调用本身是 subagent、带工具名；开始、进展、交回各是一条 subagent，不带工具名，挂在调用号或 taskId 上
  const items = [
    at('subagent', '{"subagent_type":"Explore","description":"Find preset path","prompt":"找预设"}', { toolName: 'Agent', toolCallId: 'agent-3' }),
    at('subagent', '{"type":"system","subtype":"task_started","task_id":"t-3"}', { toolCallId: 'agent-3', taskId: 't-3' }),
    at('subagent', '{"type":"system","subtype":"task_progress","task_id":"t-3"}', { taskId: 't-3' }),
    at('subagent', '{"kind":"driver.subagent"}', { taskId: 't-3' }),
    at('toolResult', '[{"type":"text","text":"Async agent launched successfully."}]', { toolName: 'Agent', toolCallId: 'agent-3', taskId: 't-3' }),
    at('subagent', '{"type":"system","subtype":"task_started","task_id":"other"}', { taskId: 'other' }),
  ];
  expect(roundOf(withRound(items)).work.map((w) => w.text)).toEqual(['交给子代理 Find preset path', '交给子代理']);
});

it('opens a sub-agent record with the task it was given', () => {
  const items = [
    at('toolCall', JSON.stringify({ subagent_type: 'Explore', description: 'Find preset path', prompt: '找到默认预设的提示词在哪个文件' }), { toolName: 'Agent', toolCallId: 'agent-2' }),
    at('toolResult', '查到了：presets/default/roles/raw.json', { toolName: 'Agent', toolCallId: 'agent-2' }),
  ];
  const [hand] = roundOf(withRound(items)).work;
  // 还没有子代理自己的记录时也算交给子代理，只是没有记录可点
  expect(hand).toMatchObject({ kind: 'subagent', text: '交给子代理 Find preset path' });
  expect(hand).not.toHaveProperty('record');
  const kid = at('toolCall', '{"pattern":"contextHint"}', { toolName: 'Grep', toolCallId: 'grep-1', parentToolCallId: 'agent-2' });
  expect(roundOf(withRound([...items, kid])).work[0]!.record).toEqual({ prompt: '找到默认预设的提示词在哪个文件',
    steps: [{ id: kid.sourceId, kind: 'search', text: '搜索 “contextHint”', failed: false }] });
});
