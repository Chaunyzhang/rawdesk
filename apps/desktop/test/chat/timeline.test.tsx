import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { item, message, reportTimeline, roundRef, sampleTimeline, worlds, type World } from '../../src/ui/features/desk/fixtures.js';
import { chatView, sidebarView } from '../../src/ui/features/desk/view.js';
import { ChatPage } from '../../src/ui/pages/ChatPage.js';
import { ChatPage as ProChatPage } from '../../src/ui/extensions/pro/views/chat/ChatPage.js';

function report(): World {
  const timeline = reportTimeline('raw');
  const items = timeline.entries.flatMap(e => e.kind === 'card' ? [e.value] : []);
  return { ...worlds.zero, chat: { roleId: 'raw', timeline }, inbox: { ...worlds.zero.inbox, items } };
}

it('keeps inserted delivery between speeches, settles the question and releases one card after the report', () => {
  const w = report();
  const { entries } = w.chat.timeline;
  const live = structuredClone(w);
  // 收件箱先刷到，时间线尚未放卡。
  live.chat.timeline.entries = live.chat.timeline.entries.slice(0, 6);
  for (const e of live.chat.timeline.entries) {
    if (e.kind === 'round') e.state = 'inRound';
    if (e.kind === 'action') e.value.askStatus = 'pending';
  }
  expect(chatView(live).rounds[0]!.work.at(-1)?.askStatus).toBe('等回复');
  expect(chatView(live).asks).toEqual([]);

  // 插信的发信序号早于首段，实际读入在首段之后。卡和末段同序时按引擎返回顺序。
  for (const e of entries) {
    if (e.kind === 'message' && e.readMode === 'insert') e.value.commitSequence = 1;
    if (e.kind === 'card') e.commitSequence = 8;
  }
  const view = chatView(w);
  expect(view.rounds).toHaveLength(1);
  const r = view.rounds[0]!;
  expect(r.segments.map(p => [
    p.asks.map(a => [a.side, a.from, a.text]),
    p.flow.map(f => f.kind === 'work' ? f.work.map(s => s.id) : f.reply.text),
  ])).toEqual([
    [[['owner', '老板', '为啥没汇报给我？']], ['我去确认测试进度。', ['raw-round-1-source-1', 'ask-leader']]],
    [[['agent', '测试 Leader', '测试通过，报告已提交。']], ['测试已完成，全部用例通过。']],
  ]);
  expect(r.work.at(-1)).toMatchObject({ text: '问 测试 Leader', original: '请确认测试结果。', askStatus: '已回复' });
  expect(r.cards).toEqual([]);
  entries.find(e => e.kind === 'action')!.value.askStatus = 'closed';
  expect(chatView(w).rounds[0]!.work.at(-1)?.askStatus).toBe('已关闭');
  expect(view.asks.map(c => [c.id, c.skippable])).toEqual([['report-question', true]]);
  Object.assign(w.inbox.items[0]!, { version: 3, status: 'resolved', questionState: 'withdrawn', withdrawalReason: '已补齐' });
  const done = chatView(w);
  expect(done.asks).toEqual([]);
  expect(done.rounds[0]!.cards.map(c => [c.id, c.outcome, c.withdrawalReason])).toEqual([['report-question', '已撤回', '已补齐']]);
});

it('keeps identical text from distinct speech sources while ignoring a replay of one source', () => {
  const w = report();
  const entries = w.chat.timeline.entries;
  const first = entries[2]!;
  if (first.kind !== 'speech') throw new Error('missing speech');
  entries.splice(3, 0, first, { ...first, value: { ...first.value, sourceId: 'another' } });
  expect(chatView(w).rounds[0]!.reply.map(r => r.id)).toEqual(['raw-round-1-source-0', 'another', 'raw-round-1-source-3']);
});

const greeting = '收到，老板。我在岗，随时跟进事项。';
const ref = roundRef('raw', 1);
function greetingWorld(): World {
  const timeline = sampleTimeline([{ round: ref, state: 'idle', unavailable: [], items: [
    item(ref, 0, 'thinking', ''),
    item(ref, 1, 'speech', greeting, { speechSource: 'action' }),
    item(ref, 2, 'thinking', ''),
    item(ref, 3, 'toolCall', '{"pattern":"项目"}', { toolName: 'Grep', toolCallId: 'search' }),
    item(ref, 4, 'toolResult', '', { toolCallId: 'search' }),
    item(ref, 5, 'speech', greeting + '\n', { speechSource: 'action' }),
  ] }]);
  timeline.entries.unshift({ kind: 'message', commitSequence: 0, readRound: ref, readMode: 'start',
    status: 'consumed', value: message('hi', 'owner/raw', 'hi', 'raw') });
  return { ...worlds.zero, chat: { roleId: 'raw', timeline } };
}

it('keeps the last answer and ordered work on refresh and reopen without rewriting evidence', () => {
  const w = greetingWorld();
  const snapshot = structuredClone(w.chat.timeline);
  const r = chatView(w).rounds[0]!;
  expect(r.reply).toEqual([{ id: 'raw-round-1-source-5', text: greeting + '\n' }]);
  expect(r.work.map(step => step.kind)).toEqual(['think', 'think', 'search']);
  expect(r.segments[0]!.reply).toEqual(r.reply);
  expect(r.segments[0]!.flow).toEqual([{ kind: 'work', work: r.work }, { kind: 'reply', reply: r.reply[0] }]);
  expect(w.chat.timeline).toEqual(snapshot);
  expect(chatView(structuredClone(w)).rounds).toEqual([r]);
});

it.each([
  [greeting, [greeting]],
  ['我先去查一下。', [greeting, '我先去查一下。', greeting]],
] as const)('only folds an uninterrupted run of final echoes, with middle speech %s', (middle, expected) => {
  const w = greetingWorld();
  const { entries } = w.chat.timeline;
  entries.splice(-1, 0,
    { kind: 'speech', commitSequence: 6, value: item(ref, 6, 'speech', middle) },
    { kind: 'activity', commitSequence: 6, value: item(ref, 7, 'thinking', '') });
  const r = chatView(w).rounds[0]!;
  expect(r.reply.map(p => p.text.trimEnd())).toEqual(expected);
  expect(r.segments[0]!.flow.flatMap(p => p.kind === 'work' ? p.work : [])).toEqual(r.work);
});

it('hides a matching draft only while it repeats the last reply in the current segment', () => {
  const w = greetingWorld();
  const { entries } = w.chat.timeline;
  const round = entries.find(e => e.kind === 'round')!;
  round.state = 'inRound';
  const final = entries.pop()!;
  const preview = () => chatView(w).rounds[0]!;
  w.chat.timeline.speechDraft = { roundId: ref.roundId, sequence: 10, text: greeting };
  expect(preview().draft).toBeUndefined();
  expect(preview().segments[0]!.flow.map(p => p.kind)).toEqual(['work', 'reply', 'work']);
  w.chat.timeline.speechDraft.text += '我先去查一下。';
  expect(preview().draft).toBe(greeting + '我先去查一下。');
  w.chat.timeline.speechDraft.text = greeting;
  entries.push(final);
  expect(preview().segments[0]!.flow.map(p => p.kind)).toEqual(['work', 'reply']);
  entries.push({ kind: 'message', commitSequence: 8, readRound: ref, readMode: 'insert', status: 'consumed',
    value: message('again', 'owner/raw', '还在吗？', 'raw') });
  expect(preview().draft).toBe(greeting);
});

it('keeps answers to new mail and different text even when the wording overlaps', () => {
  const w = greetingWorld();
  const { entries } = w.chat.timeline;
  entries.splice(4, 0, { kind: 'message', commitSequence: 3, readRound: ref, readMode: 'insert', status: 'consumed',
    value: message('again', 'owner/raw', '还在吗？', 'raw') });
  expect(chatView(w).rounds[0]!.segments.map(s => s.reply.length)).toEqual([1, 1]);
  entries.splice(4, 1);
  const final = entries.at(-1)!;
  if (final.kind !== 'speech') throw new Error('missing speech');
  final.value.body = greeting + '有新消息。';
  expect(chatView(w).rounds[0]!.reply.map(r => r.text)).toEqual([greeting, final.value.body]);
});

it.each([roundRef('raw', 2), roundRef('ceo', 1), { ...ref, attemptId: 'retry' }])('keeps a separate answer for $attemptId', next => {
  const w = greetingWorld();
  const { entries } = w.chat.timeline;
  entries.pop();
  entries.push(...sampleTimeline([{ round: next, state: 'idle', unavailable: [], items: [
    item(next, 1, 'speech', greeting),
  ] }]).entries);
  expect(chatView(w).rounds.map(r => r.reply.map(s => s.text))).toEqual([[greeting], [greeting]]);
});

it('leaves an interleaved round in place when the earlier attempt continues', () => {
  const w = report();
  const other = roundRef('raw', 2);
  w.chat.timeline.entries.splice(6, 0,
    { kind: 'round', commitSequence: 7, round: other, state: 'idle' },
    { kind: 'speech', commitSequence: 7, value: item(other, 0, 'speech', '另一轮的进展') },
  );
  expect(chatView(w).rounds.map(r => [r.asks.map(a => a.id), r.reply.map(s => s.text)])).toEqual([
    [['owner-question'], ['我去确认测试进度。']],
    [[], ['另一轮的进展']],
    [['delivery'], ['测试已完成，全部用例通过。']],
  ]);
});

afterEach(() => vi.unstubAllGlobals());

it.each([['basic', ChatPage], ['Pro', ProChatPage]] as const)('%s shows the repeated final only once with a copy button', (_, Page) => {
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, rawdeskFiles: {}, rawdeskAgents: { icons: async () => ({}) } });
  const w = greetingWorld();
  const html = renderToStaticMarkup(<Page sidebar={sidebarView(w)} chat={chatView(w)} focus={0} />);
  expect(html.split(greeting)).toHaveLength(2);
  expect(html.match(/aria-label="复制(?:这段)?回复"/g)).toHaveLength(1);
});

it.each([['basic', ChatPage], ['Pro', ProChatPage]] as const)('%s renders the report, delivery and question once, keeping outgoing mail inside the collapsed process', (_, Page) => {
  vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {}, rawdeskFiles: { pick: async () => [] }, rawdeskAgents: { icons: async () => ({}) } });
  const w = report();
  const html = renderToStaticMarkup(<Page sidebar={sidebarView(w)} chat={chatView(w)} focus={0} />);
  const text = html.replace(/<[^>]+>/g, '');
  let previous = -1;
  for (const body of ['为啥没汇报给我？', '我去确认测试进度。', '测试通过，报告已提交。', '测试已完成，全部用例通过。', '需要附上测试明细吗？']) {
    expect(text.split(body).length, body).toBe(2);
    expect(text.indexOf(body)).toBeGreaterThan(previous);
    previous = text.indexOf(body);
  }
  expect(text).not.toContain('请确认测试结果。');
  expect(html.indexOf('<textarea')).toBeGreaterThan(html.indexOf('需要附上测试明细吗？'));
  Object.assign(w.inbox.items[0]!, { version: 3, status: 'resolved', questionState: 'withdrawn', withdrawalReason: '已补齐' });
  const settled = renderToStaticMarkup(<Page sidebar={sidebarView(w)} chat={chatView(w)} focus={0} />).replace(/<[^>]+>/g, '');
  expect(settled.split('需要附上测试明细吗？')).toHaveLength(2);
  expect(settled).toMatch(/测试已完成，全部用例通过。.*需要附上测试明细吗？.*已撤回.*已补齐/s);
  expect(settled).not.toContain('跳过');

  const answered = report();
  const card = answered.inbox.items[0]!;
  const reply = message('owner-answer', 'owner/raw', '附上明细', 'raw');
  card.status = 'resolved';
  card.questionState = 'answered';
  card.responses = [{ kind: 'answer', author: reply.sender, body: reply.body,
    causeKind: 'message', causeId: card.sourceId, receipt: { commitSequence: 10, commandId: reply.commandId },
    mail: { conversationId: reply.conversationId, role: card.sourceRole, messageId: reply.messageId } }];
  answered.chat.timeline.entries.push({ kind: 'message', commitSequence: 10, status: 'pending', value: reply });
  const result = renderToStaticMarkup(<Page sidebar={sidebarView(answered)} chat={chatView(answered)} focus={0} />);
  expect(result.split(reply.body)).toHaveLength(2);
});

it.each([['basic', ChatPage], ['Pro', ProChatPage]] as const)('%s shows the blocked recipient outside collapsed outgoing activity until recovery', (_, Page) => {
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, rawdeskFiles: {}, rawdeskAgents: { icons: async () => ({}) } });
  const w = report();
  const outgoing = w.chat.timeline.entries.find(e => e.kind === 'action')!;
  const render = () => renderToStaticMarkup(<Page sidebar={sidebarView(w)} chat={chatView(w)} focus={0} />).replace(/<[^>]+>/g, '');
  outgoing.action = 'dispatch';
  outgoing.reasonCode = 'workspaceUnavailable';
  outgoing.reason = '工作目录不可用，请检查岗位设置。';
  expect(render()).toContain('派单给 测试 Leader · 工作目录不可用，请检查岗位设置。');
  expect(render()).not.toContain(outgoing.value.body);
  outgoing.action = 'send';
  expect(render()).toContain('发消息给 测试 Leader · 工作目录不可用');
  outgoing.value.recipients.push(ref.role);
  expect(render()).not.toContain('工作目录不可用');
  outgoing.value.recipients.pop();
  delete outgoing.reasonCode;
  delete outgoing.reason;
  expect(render()).not.toContain('工作目录不可用');
});
