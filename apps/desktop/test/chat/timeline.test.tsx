import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { item, message, reportTimeline, roundRef, worlds, type World } from '../../src/ui/features/desk/fixtures.js';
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
