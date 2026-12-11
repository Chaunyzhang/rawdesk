import { expect, it } from 'vitest';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import { item, roundRef, worlds } from '../../src/ui/features/desk/fixtures.js';
import type { World } from '../../src/ui/features/desk/fixtures.js';
import { chatView, workSummary } from '../../src/ui/features/desk/view.js';

// 一轮里做事和说话按先后交替、读写改分开、轮末列出改过的文件（老板 2026-12-08，照 Claude 桌面端）
const base = worlds.typical;
const roleId = base.chat.roleId;
const ref = roundRef(roleId, 91);
let n = 0;
const at = (kind: RoundActivityItem['activity']['kind'], body: string, extra: Partial<RoundActivityItem['activity']> = {}) => item(ref, n++, kind, body, extra);
const withRound = (items: RoundActivityItem[], state: RoundActivityView['state'] = 'released', draft?: string): World => ({
  ...base,
  chat: {
    ...base.chat,
    rounds: { ...base.chat.rounds, rounds: [{ round: ref, state, items, unavailable: [] }] },
    ...(draft !== undefined ? { drafts: { [ref.roundId]: draft } } : {}),
  },
});
const roundOf = (w: World) => chatView(w).rounds.find((r) => r.id === ref.roundId)!;
const shape = (w: World) => roundOf(w).segments.flatMap((s) => s.flow.map((p) => (p.kind === 'work' ? p.work.map((x) => x.kind).join('+') : `「${p.reply.text}」`)));

const bash = (command: string, id: string) => at('command', JSON.stringify({ command }), { toolName: 'Bash', toolCallId: id });
const read = (path: string, id: string) => at('toolCall', JSON.stringify({ file_path: path }), { toolName: 'Read', toolCallId: id });
const write = (path: string, content: string, id: string) => [
  at('toolCall', JSON.stringify({ file_path: path, content }), { toolName: 'Write', toolCallId: id }),
  at('toolResult', `File created successfully at: ${path}`, { toolName: 'Write', toolCallId: id, files: [path],
    vendorResult: JSON.stringify({ type: 'create', filePath: path, content, structuredPatch: [], originalFile: null }) }),
];
const edit = (path: string, lines: string[], id: string) => [
  at('toolCall', JSON.stringify({ file_path: path, old_string: 'a', new_string: 'b' }), { toolName: 'Edit', toolCallId: id }),
  at('toolResult', `The file ${path} has been updated successfully.`, { toolName: 'Edit', toolCallId: id, files: [path],
    vendorResult: JSON.stringify({ filePath: path, structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines }] }) }),
];

it('interleaves what the agent does with what it says, in the order it happened', () => {
  const items = [
    bash('git status', 'c1'),
    bash('git log', 'c2'),
    at('speech', '提交成功，修正一下格式：', { speechSource: 'action' }),
    bash('git commit --amend', 'c3'),
    at('speech', '提交完成。下面查运行中的 RawDesk。', { speechSource: 'action' }),
    read('/work/README.md', 'r1'),
    bash('ls', 'c4'),
    at('speech', '查完了。', { speechSource: 'reply' }),
  ];
  expect(shape(withRound(items))).toEqual([
    'command+command',
    '「提交成功，修正一下格式：」',
    'command',
    '「提交完成。下面查运行中的 RawDesk。」',
    'read+command',
    '「查完了。」',
  ]);
  // 整段合起来的照旧
  const round = roundOf(withRound(items));
  expect(round.work).toHaveLength(5);
  expect(round.reply).toHaveLength(3);
});

it('tells reads, writes and edits apart and words a group by kind', () => {
  const items = [read('/work/a.md', 'r1'), read('/work/a.md', 'r2'), ...write('/work/b.md', 'x\n', 'w1'), ...edit('/work/c.ts', [' k', '-a', '+b'], 'e1'), bash('pnpm test', 'c1'), at('speech', '好了。')];
  const round = roundOf(withRound(items));
  const group = round.segments[0]!.flow[0]!;
  expect(group.kind).toBe('work');
  if (group.kind !== 'work') return;
  expect(group.work.map((w) => [w.kind, w.text, w.path])).toEqual([
    ['read', '读取 a.md', '/work/a.md'],
    ['read', '读取 a.md', '/work/a.md'],
    ['write', '写入 b.md', '/work/b.md'],
    ['file', '修改 c.ts', '/work/c.ts'],
    ['command', '运行 pnpm test', undefined],
  ]);
  // 同一个文件读两遍算一个
  expect(workSummary(group.work)).toBe('读取 1 个文件、写入 1 个文件、修改 1 个文件、运行 1 个命令');
  expect(workSummary([{ kind: 'command' }, { kind: 'command' }])).toBe('运行 2 个命令');
  expect(workSummary([{ kind: 'search' }, { kind: 'send' }, { kind: 'tool' }])).toBe('搜索 1 次、发出 1 条消息、调用 1 次工具');
});

it('lists the files the round changed, with lines added and removed', () => {
  const items = [
    ...write('/work/notes.md', '# 标题\n\n第一行\n', 'w1'),
    ...edit('/work/src/app.ts', [' keep', '-old', '+new', '+more'], 'e1'),
    ...edit('/work/src/app.ts', ['-gone'], 'e2'),
    // 改失败的不算
    at('toolCall', '{"file_path":"/work/bad.ts"}', { toolName: 'Edit', toolCallId: 'e3' }),
    at('toolResult', 'String not found', { toolName: 'Edit', toolCallId: 'e3', isError: true }),
    // 读过的不算
    read('/work/README.md', 'r1'),
    at('toolResult', '1\t# RawDesk', { toolName: 'Read', toolCallId: 'r1' }),
    // 子代理改的也算
    ...edit('/work/sub.ts', ['+x'], 'e4').map((i) => ({ ...i, activity: { ...i.activity, parentToolCallId: 'agent-1' } })),
    // 别家只报了改了哪个文件、没给改动内容：不写行数
    at('fileChange', '{}', { toolCallId: 'f1', files: ['/work/codex.rs'] }),
    at('fileChange', '{}', { toolCallId: 'f1', files: ['/work/codex.rs'] }),
    at('speech', '改好了。'),
  ];
  expect(roundOf(withRound(items)).changes).toEqual([
    { path: '/work/notes.md', name: 'notes.md', created: true, added: 3, removed: 0 },
    { path: '/work/src/app.ts', name: 'app.ts', added: 2, removed: 2 },
    { path: '/work/sub.ts', name: 'sub.ts', added: 1, removed: 0 },
    { path: '/work/codex.rs', name: 'codex.rs' },
  ]);
});

it('keeps the speech being written after the latest group, and nothing changed means no file list', () => {
  const items = [bash('ls', 'c1'), at('speech', '先看一下。', { speechSource: 'action' }), bash('pwd', 'c2')];
  const round = roundOf(withRound(items, 'inRound', '看完了，'));
  expect(round.segments.at(-1)!.flow.map((p) => p.kind)).toEqual(['work', 'reply', 'work']);
  expect(round.draft).toBe('看完了，');
  expect(round.changes).toEqual([]);
});
