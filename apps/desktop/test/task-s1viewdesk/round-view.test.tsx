import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization, Receipt, RoleAddress, SentMessage } from '@rawdesk/contracts/base';
import type { ApprovalCard, OriginalSource } from '@rawdesk/contracts/approval';
import type {
  ActivityDetail, ReadRoundsParams, RoundActivityItem, RoundActivitySnapshot, RoundActivityView,
} from '@rawdesk/contracts/original';
import type { Draft } from '../../src/preload/mail.js';
import type { RoundsView } from '../../src/renderer/chat/Rounds.js';

vi.mock('electron', () => ({ contextBridge: {}, ipcRenderer: { invoke: async () => undefined } }));

const { sendRequest } = await import('../../src/main/shell.js');
const { ChatBody, correctDraft, draftFor, editDraft, emptyChat, outgoing } = await import('../../src/renderer/ChatBody.js');
const { RoundSection, RoundsBody, applyOlder, applyRound, applyRounds, emptyRounds, roundsSession, roundsPollMs } = await import('../../src/renderer/chat/Rounds.js');
const { DecisionCardBody, sendReply } = await import('../../src/renderer/approval/DecisionCard.js');

afterEach(() => {
  vi.useRealTimers();
});

const company = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const at = (roleId: string): RoleAddress => ({ ...company, roleId });
const worker = at('worker-7');
const roles = [{ address: at('ceo'), displayName: 'CEO' }, { address: worker, displayName: '临时 Worker' }];
const workspace = { ownerDeviceId: 'mac-1', rootId: 'root-1', relativePath: '.' };
const organization: CreatedOrganization = { world: company, roles, version: 1, workspace };
const holder = { deviceId: 'mac-1', instanceId: 'prod' };
const round = { role: worker, occupancyGeneration: 1, sessionId: 'session-1', roundId: 'round-3', attemptId: 'attempt-3' };

let sequence = 100;
const item = (activity: ActivityDetail, body: string): RoundActivityItem => {
  sequence += 1;
  return { round, holder, sourceId: `source-${sequence}`, recordId: `record-${sequence}`, commitSequence: sequence, activity, body };
};

const longOutput = Array.from({ length: 40 }, (_, line) => `line ${line + 1}`).join('\n');
const items = [
  item({ kind: 'speech' }, 'I will verify the two lines.'),
  item({ kind: 'command', toolName: 'Bash', toolCallId: 'bash-1' }, '{"command":"printf \'first\\\\nsecond\\\\n\'","description":"print"}'),
  item({ kind: 'toolResult', toolCallId: 'bash-1', vendorResult: '{"stdout":"first\\nsecond\\n","stderr":""}' }, 'first\nsecond\n'),
  item({ kind: 'toolCall', toolName: 'Write', toolCallId: 'write-1' }, '{"file_path":"verified.txt","content":"ok"}'),
  item({ kind: 'toolResult', toolCallId: 'write-1', files: ['verified.txt'] }, 'File created successfully'),
  item({ kind: 'fileChange', files: ['notes/a.md', 'notes/b.md'] }, 'two files changed'),
  item({ kind: 'subagent', toolName: 'Task', toolCallId: 'task-1' }, 'Check the tests'),
  item({ kind: 'speech', parentToolCallId: 'task-1' }, 'Subagent: tests pass'),
  item({ kind: 'backgroundTask', taskId: 'bg-1' }, '{"status":"running"}'),
  item({ kind: 'toolResult', toolCallId: 'bash-2', isError: true }, longOutput),
  item({ kind: 'approval', toolName: 'Bash', toolCallId: 'bash-3' }, '{"decision":"pending"}'),
  item({ kind: 'intervention' }, '{"body":"先别合并"}'),
  item({ kind: 'interrupt' }, '{"cancelState":"vendorAcknowledged"}'),
  item({ kind: 'message' }, '交货：verified.txt'),
  item({ kind: 'vendorEvent' }, '{"type":"rate_limit"}'),
  item({ kind: 'terminal' }, '{"kind":"driver.terminal","state":"completed"}'),
];

const view = (state: RoundActivityView['state'], shown: RoundActivityItem[], extra: Partial<RoundActivityView> = {}): RoundActivityView =>
  ({ round, state, items: shown, unavailable: [], ...extra });

const snapshot = (watermark: number, rounds: RoundActivityView[]): RoundActivitySnapshot => ({
  rounds, position: { target: worker, filter: {}, connectionGeneration: 1, complete: true, watermark, snapshotId: `s-${watermark}` },
});

type Button = { label: string; disabled: boolean; click: () => void };
// Expands components without hooks and collects every button with its text and handler.
function buttons(node: ReactNode): Button[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>(node)) return [];
  if (typeof node.type === 'function') return buttons((node.type as (props: unknown) => ReactNode)(node.props));
  const inner = buttons(node.props.children);
  if (node.type !== 'button') return inner;
  return [{ label: renderToStaticMarkup(<>{node.props.children}</>), disabled: node.props.disabled === true, click: node.props.onClick! }, ...inner];
}

const decode = (html: string) => html.replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

it('shows every kind of item in a round, whole, with what the vendor did not provide', () => {
  const loaded: RoundsView = {
    loaded: true, watermark: 120,
    rounds: [view('inRound', items, {
      unavailable: [{ field: 'fileChange', reason: '厂商未提供' }, { field: 'result', toolCallId: 'bash-3', reason: '厂商未提供' }],
    })],
  };
  const html = decode(renderToStaticMarkup(
    <RoundsBody view={loaded} locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}} />,
  ));
  for (const label of ['说的话', '命令', '工具结果', '工具调用', '改文件', '子代理', '后台任务', '审批', '插话', '打断', '消息', '厂商事件', '本轮结束']) {
    expect(html).toContain(`<strong>${label}</strong>`);
  }
  expect(html).toContain('轮 round-3');
  expect(html).toContain('状态 进行中');
  // The command as typed, its output with line breaks, and the vendor's structured result.
  expect(html).toContain("$ printf 'first\\nsecond\\n'");
  expect(html).toContain('first\nsecond\n');
  expect(html).toContain('{"stdout":"first\\nsecond\\n","stderr":""}');
  expect(html).toContain('改了文件：verified.txt');
  expect(html).toContain('改了文件：notes/a.md、notes/b.md');
  expect(html).toContain('属于 task-1');
  expect(html).toContain('任务 bg-1');
  expect(html).toContain('出错');
  // Long output starts folded, and every line is still there.
  expect(html).toContain('共 40 行，展开全部');
  expect(html).toContain(longOutput);
  expect(html).toContain('厂商未提供：改文件、工具调用 bash-3 的结果');
  // Every item has its own 纠正 and 查看原话.
  const all = buttons(<RoundsBody view={loaded} locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}} />);
  expect(all.filter(b => b.label === '纠正')).toHaveLength(items.length);
  expect(all.filter(b => b.label === '查看原话')).toHaveLength(items.length);
});

it('reads the rounds once, then polls after the watermark and replaces the changed round in place', async () => {
  vi.useFakeTimers();
  const asked: ReadRoundsParams[] = [];
  const replies = [
    snapshot(110, [view('inRound', items.slice(0, 2))]),
    snapshot(115, [view('inRound', items.slice(0, 4))]),
    snapshot(115, []),
    snapshot(130, [view('released', items, { terminalSourceId: 'terminal-1' }),
      { ...view('inRound', []), round: { ...round, roundId: 'round-4', attemptId: 'attempt-4' } }]),
  ];
  const api = { rounds: async (role: RoleAddress, params: ReadRoundsParams) => {
    expect(role).toEqual(worker);
    asked.push(params);
    return { ok: true as const, value: replies.shift()! };
  } };
  const shown: RoundsView[] = [];
  const session = roundsSession(api, worker, next => shown.push(next));
  await vi.advanceTimersByTimeAsync(0);
  expect(asked).toEqual([{}]);
  expect(shown.at(-1)!.rounds[0]!.items).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(roundsPollMs);
  expect(asked.at(-1)).toEqual({ afterSequence: 110 });
  expect(shown.at(-1)!.rounds).toHaveLength(1);
  expect(shown.at(-1)!.rounds[0]!.items).toHaveLength(4);

  // Nothing changed: nothing is shown again.
  const before = shown.length;
  await vi.advanceTimersByTimeAsync(roundsPollMs);
  expect(asked.at(-1)).toEqual({ afterSequence: 115 });
  expect(shown).toHaveLength(before);

  await vi.advanceTimersByTimeAsync(roundsPollMs);
  expect(asked.at(-1)).toEqual({ afterSequence: 115 });
  const last = shown.at(-1)!;
  expect(last.watermark).toBe(130);
  expect(last.rounds.map(r => [r.round.attemptId, r.state, r.items.length])).toEqual([['attempt-3', 'released', items.length], ['attempt-4', 'inRound', 0]]);

  // Closing the chat stops the reads.
  session.close();
  await vi.advanceTimersByTimeAsync(roundsPollMs * 3);
  expect(asked).toHaveLength(4);
});

it('keeps the same view when a read changes no round, and moves only the watermark when other commits came in', () => {
  const loaded: RoundsView = { loaded: true, watermark: 120, rounds: [view('inRound', items)] };
  expect(applyRounds(loaded, snapshot(120, []))).toBe(loaded);
  const later = applyRounds(loaded, snapshot(140, []));
  expect(later.rounds).toBe(loaded.rounds);
  expect(later.watermark).toBe(140);
  // After an error, an empty read still clears it.
  expect(applyRounds({ ...loaded, error: { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'test', correlationId: 'c' } },
    snapshot(120, [])).error).toBeUndefined();
});

it('says a finished round ended once', () => {
  const html = (state: RoundActivityView['state']) => renderToStaticMarkup(<RoundsBody
    view={{ loaded: true, watermark: 1, rounds: [view(state, [], { terminalSourceId: 'terminal-1' })] }}
    locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}}
  />);
  expect(html('released')).toContain('状态 已结束</h4>');
  expect(html('terminated')).toContain('状态 已终止</h4>');
  expect(html('needsReconciliation')).toContain('状态 待核对 · 已结束</h4>');
});

it('sends 纠正 on any item as a correction whose cause is that item', () => {
  const loaded: RoundsView = { loaded: true, watermark: 120, rounds: [view('inRound', items)] };
  const picked: { sourceId: string; originalRef: string; round: { roundId: string } }[] = [];
  const opened: string[] = [];
  const all = buttons(<RoundsBody view={loaded} locale="zh" onCorrect={target => picked.push(target)} onOpenOriginal={id => opened.push(id)} />);
  all.filter(b => b.label === '纠正').forEach(b => b.click());
  all.filter(b => b.label === '查看原话').forEach(b => b.click());
  expect(picked.map(target => target.sourceId)).toEqual(items.map(i => i.sourceId));
  expect(opened).toEqual(items.map(i => i.recordId));
  expect(picked[1]).toEqual({ sourceId: items[1]!.sourceId, originalRef: '命令 Bash bash-1', round: { roundId: 'round-3' } });

  // The chat box shows the item, and the message it sends carries that item's source id.
  for (const [at, target] of picked.entries()) {
    const draft = editDraft(correctDraft(draftFor(''), target.sourceId), '这一步先停');
    const request = sendRequest(organization, outgoing(draft, worker));
    expect(request.params).toMatchObject({
      conversationId: 'owner/worker-7', recipients: [worker], mentions: [worker], body: '这一步先停',
      causeKind: 'correction', causeId: items[at]!.sourceId,
    });
  }
  const box = renderToStaticMarkup(
    <ChatBody
      role={roles[1]!} roles={roles} chat={emptyChat} draft="" sending={false} streamEnded={false} locale="zh"
      correcting={picked[1]} onCancelCorrecting={() => {}} onDraft={() => {}} onSend={() => {}} onReload={() => {}}
    />,
  );
  expect(box).toContain('纠正动作 命令 Bash bash-1 · 原轮 round-3');
});

// The card for a write the worker asked approval for.
const action: OriginalSource = {
  scope: 'world', worldId: company.worldId,
  sourceId: '["attempt-3","action","write-9","write-9"]', originalRef: 'write-9', commandId: 'command-0', causeId: 'cause-0',
  holder, round, settingsVersion: 'settings-1',
};
const card = (extra: Partial<ApprovalCard>): ApprovalCard => ({
  approval: { approvalId: 'approval-1', actionId: 'action-1', itemId: 'item-9', state: 'pending' },
  version: 4,
  round,
  action: {
    bindingDigest: 'd'.repeat(64), coverage: [],
    binding: {
      actionId: 'action-1', originalAction: action, scope: 'node', worldId: company.worldId, scopeId: 'business', execution: holder,
      mailbox: { conversationId: 'owner/worker-7', messageId: 'message-5', role: worker },
      request: { kind: 'vendor', vendorRequestId: 'vendor-req-1', toolCallId: 'write-9',
        target: { round, vendorConnectionGeneration: 1, vendorSessionId: 'claude-session-1' } },
      operation: 'file.write', parameterDigest: 'c'.repeat(64), grantVersion: 1, ruleVersion: 5, expiresAtMs: 0,
      target: { kind: 'object', objectId: 'verified.txt', version: '1' },
    },
  },
  ...extra,
} as unknown as ApprovalCard);

it('shows the Agent report on the card, or says there was none and shows its latest words', () => {
  const body = (shown: ApprovalCard) => renderToStaticMarkup(
    <DecisionCardBody card={shown} roles={roles} locale="zh" reason="" onReason={() => {}} onOpenMessage={() => {}} onOpenAction={() => {}} />,
  );
  const reported = body(card({ report: 'Wrote verified.txt. Both lines matched.', options: [] }));
  expect(reported).toContain('<h4>汇报</h4><p style="white-space:pre-wrap">Wrote verified.txt. Both lines matched.</p>');
  expect(reported).not.toContain('本轮没有汇报');

  const silent = body(card({ report: '', options: [], latestSpeech: 'The file is ready for review.' }));
  expect(silent).toContain('本轮没有汇报');
  expect(silent).toContain('这一轮最近说的话：The file is ready for review.');

  // 打开这一轮 opens the card's own round.
  const opened: unknown[] = [];
  buttons(
    <DecisionCardBody
      card={card({ report: '' })} roles={roles} locale="zh" reason="" onReason={() => {}} onOpenMessage={() => {}}
      onOpenAction={() => {}} onOpenRound={r => opened.push(r)}
    />,
  ).find(b => b.label === '打开这一轮')!.click();
  expect(opened).toEqual([round]);
});

it('sends an option or a free reply as a message to the Agent about the action, without approving', async () => {
  const options = ['Run the test again', 'Explain the change'];
  const shown = card({ report: 'Please review.', options });
  const sent: Draft[] = [];
  let fail = true;
  const mail = { send: async (draft: Draft): Promise<Receipt<SentMessage>> => {
    sent.push(draft);
    if (fail) return { commandId: draft.commandId, status: 'failed', error: { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'test', correlationId: 'c' } };
    return { commandId: draft.commandId, status: 'applied', commitSequence: 50, result: { messageId: draft.messageId, deliveries: [] } };
  } };
  const drafts = new Map();
  const decided: unknown[] = [];
  const sends: Promise<unknown>[] = [];
  let typed = '';
  const body = (
    <DecisionCardBody
      card={shown} roles={roles} locale="zh" reason="" onReason={() => {}} onDecide={decision => decided.push(decision)}
      onOpenMessage={() => {}} onOpenAction={() => {}}
      reply={{
        text: '请先说明改了什么', sending: false, onText: text => { typed = text; },
        onOption: option => sends.push(sendReply(mail, drafts, shown.action.binding.originalAction, option)),
        onSend: () => sends.push(sendReply(mail, drafts, shown.action.binding.originalAction, '请先说明改了什么')),
      }}
    />
  );
  const html = renderToStaticMarkup(body);
  expect(html).toContain('点选项或回复会发信给 临时 Worker，不算批准。');
  const all = buttons(body);
  expect(all.map(b => b.label)).toEqual(expect.arrayContaining([...options, '发送回复', '批准', '驳回']));

  // The first send fails; sending the same option again repeats the same command.
  all.find(b => b.label === options[0])!.click();
  await Promise.all(sends);
  fail = false;
  all.find(b => b.label === options[0])!.click();
  all.find(b => b.label === '发送回复')!.click();
  await Promise.all(sends);
  expect(sent.map(draft => draft.body)).toEqual([options[0], options[0], '请先说明改了什么']);
  expect(sent[1]!.commandId).toBe(sent[0]!.commandId);
  expect(sent[2]!.commandId).not.toBe(sent[0]!.commandId);
  for (const draft of sent) {
    expect(draft).toMatchObject({ recipient: worker, correctionOf: action.sourceId });
    expect(sendRequest(organization, draft).params).toMatchObject({
      conversationId: 'owner/worker-7', recipients: [worker], mentions: [worker], body: draft.body,
      causeKind: 'correction', causeId: action.sourceId,
    });
  }
  // After a committed send, the same option is a new message.
  expect(drafts.size).toBe(0);
  // A repeated option is its own button; a blank one cannot be pressed.
  const odd = buttons(
    <DecisionCardBody
      card={card({ options: ['再看看', '再看看', '  '] })} roles={roles} locale="zh" reason="" onReason={() => {}}
      onOpenMessage={() => {}} onOpenAction={() => {}}
      reply={{ text: '', sending: false, onText: () => {}, onOption: () => {}, onSend: () => {} }}
    />,
  );
  expect(odd.filter(b => b.label === '再看看').map(b => b.disabled)).toEqual([false, false]);
  expect(odd.find(b => b.label === '  ')!.disabled).toBe(true);
  // Nothing here decided the card.
  expect(decided).toEqual([]);
  expect(typed).toBe('');
});

// Paged reads (task-s1viewdesk round 3): the first read holds the latest rounds and a cursor to older ones.
const nth = (n: number, extra: Partial<RoundActivityView> = {}): RoundActivityView => {
  const ref = { ...round, roundId: `round-${n}`, attemptId: `attempt-${n}` };
  return {
    round: ref, state: 'released', unavailable: [], ...extra,
    items: [{ round: ref, holder, sourceId: `s-${n}`, recordId: `r-${n}`, commitSequence: n * 10, activity: { kind: 'speech' }, body: `第 ${n} 轮` }],
  };
};
const page = (watermark: number, rounds: RoundActivityView[], nextCursor?: string): RoundActivitySnapshot => ({
  rounds, position: { target: worker, filter: {}, connectionGeneration: 1, complete: nextCursor === undefined,
    ...(nextCursor === undefined ? {} : { nextCursor }), watermark, snapshotId: `p-${watermark}` },
});
const ids = (shown: RoundsView) => shown.rounds.map(r => r.round.attemptId);

it('loads earlier rounds page by page before the ones on screen, without moving the watermark', async () => {
  vi.useFakeTimers();
  const asked: ReadRoundsParams[] = [];
  const answers: Record<string, RoundActivitySnapshot> = {
    first: page(500, [nth(21), nth(22), nth(23)], 'attempt-21'),
    'attempt-21': page(510, [nth(19), nth(20)], 'attempt-19'),
    'attempt-19': page(520, [nth(18)]),
  };
  const api = { rounds: async (_: RoleAddress, params: ReadRoundsParams) => {
    asked.push(params);
    const key = params.cursor ?? (params.afterSequence === undefined ? 'first' : 'none');
    return { ok: true as const, value: answers[key] ?? page(500, []) };
  } };
  const shown: RoundsView[] = [];
  const session = roundsSession(api, worker, next => shown.push(next));
  await vi.advanceTimersByTimeAsync(0);
  expect(ids(shown.at(-1)!)).toEqual(['attempt-21', 'attempt-22', 'attempt-23']);
  expect(shown.at(-1)!.older).toBe('attempt-21');

  // The button at the top reads the next older page.
  const pressed: string[] = [];
  const body = <RoundsBody view={shown.at(-1)!} locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}} onOlder={() => pressed.push('older')} />;
  buttons(body).find(b => b.label === '加载更早的轮')!.click();
  expect(pressed).toEqual(['older']);

  session.older();
  await vi.advanceTimersByTimeAsync(0);
  expect(asked.at(-1)).toEqual({ cursor: 'attempt-21' });
  expect(ids(shown.at(-1)!)).toEqual(['attempt-19', 'attempt-20', 'attempt-21', 'attempt-22', 'attempt-23']);
  session.older();
  await vi.advanceTimersByTimeAsync(0);
  expect(asked.at(-1)).toEqual({ cursor: 'attempt-19' });
  expect(ids(shown.at(-1)!)[0]).toBe('attempt-18');
  // The first round is on screen: no more button, and the live reads go on from the first read's watermark.
  expect(shown.at(-1)!.older).toBeUndefined();
  expect(renderToStaticMarkup(<RoundsBody view={shown.at(-1)!} locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}} />))
    .not.toContain('加载更早的轮');
  await vi.advanceTimersByTimeAsync(roundsPollMs);
  expect(asked.at(-1)).toEqual({ afterSequence: 500 });
  session.close();
});

it('reads a round outside the loaded pages by its id, once, and shows it in start order', async () => {
  vi.useFakeTimers();
  const asked: ReadRoundsParams[] = [];
  const api = { rounds: async (_: RoleAddress, params: ReadRoundsParams) => {
    asked.push(params);
    if (params.attemptId === 'attempt-5') return { ok: true as const, value: page(700, [nth(5)]) };
    return { ok: true as const, value: params.afterSequence === undefined ? page(600, [nth(21), nth(22)], 'attempt-21') : page(600, []) };
  } };
  const shown: RoundsView[] = [];
  const session = roundsSession(api, worker, next => shown.push(next));
  await vi.advanceTimersByTimeAsync(0);
  session.open('attempt-5', 1);
  session.open('attempt-5', 1);
  await vi.advanceTimersByTimeAsync(0);
  expect(asked.filter(params => params.attemptId !== undefined)).toEqual([{ attemptId: 'attempt-5' }]);
  expect(ids(shown.at(-1)!)).toEqual(['attempt-5', 'attempt-21', 'attempt-22']);
  // Still a gap before attempt-21: the older pages stay reachable, and the watermark is the first read's.
  expect(shown.at(-1)!.older).toBe('attempt-21');
  expect(shown.at(-1)!.watermark).toBe(600);
  session.open('attempt-22', 2);
  await vi.advanceTimersByTimeAsync(roundsPollMs);
  expect(asked.filter(params => params.attemptId !== undefined)).toHaveLength(1);
  session.close();
});

it('keeps an old round that changed late in its place, and a new round without items last', () => {
  const loaded = applyRounds(emptyRounds, page(300, [nth(21), nth(22)], 'attempt-21'));
  // A background task of round 4 ended, and round 23 has just started.
  const started = { ...nth(23), items: [], state: 'starting' as const };
  const next = applyRounds(loaded, page(320, [nth(4, { state: 'released' }), started]));
  expect(ids(next)).toEqual(['attempt-4', 'attempt-21', 'attempt-22', 'attempt-23']);
  // Once the new round has items it stays last.
  expect(ids(applyRounds(next, page(330, [nth(23)])))).toEqual(['attempt-4', 'attempt-21', 'attempt-22', 'attempt-23']);
});

it('shows the latest progress of a round in flight', () => {
  const live = nth(30, {
    state: 'inRound',
    latestProgress: [
      { toolCallId: 'bash-9', sourceSequence: 301, body: 'Running 12/40 tests…' },
      { taskId: 'bg-2', sourceSequence: 305, body: 'still building' },
    ],
  });
  const html = renderToStaticMarkup(
    <RoundsBody view={{ loaded: true, watermark: 305, rounds: [live] }} locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}} />,
  );
  expect(html).toContain('<strong>最近进度</strong>');
  expect(html).toContain('工具调用 bash-9 · 输出序号 301');
  expect(html).toContain('Running 12/40 tests…');
  expect(html).toContain('任务 bg-2 · 输出序号 305');
  expect(html).toContain('still building');
  expect(renderToStaticMarkup(
    <RoundsBody view={{ loaded: true, watermark: 305, rounds: [nth(31)] }} locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}} />,
  )).not.toContain('最近进度');
});

// Neon re-review (task-s1viewdesk round 4).
const failed = { code: 'HOST_OFFLINE' as const, retry: 'sameCommand' as const, location: 'test', correlationId: 'c' };

it('reads a round by its id once per 打开这一轮, and does not repeat a failed read on its own', async () => {
  vi.useFakeTimers();
  const asked: ReadRoundsParams[] = [];
  const api = { rounds: async (_: RoleAddress, params: ReadRoundsParams) => {
    asked.push(params);
    // A fresh error object each time, as the IPC hands it over.
    if (params.attemptId !== undefined) return { ok: false as const, error: { ...failed } };
    return { ok: true as const, value: params.afterSequence === undefined ? page(600, [nth(21)], 'attempt-21') : page(600, []) };
  } };
  const shown: RoundsView[] = [];
  const session = roundsSession(api, worker, next => shown.push(next));
  await vi.advanceTimersByTimeAsync(0);
  // The chat asks again on every render while the round is missing; the failure itself renders again.
  for (let render = 0; render < 5; render++) {
    session.open('attempt-9', 1);
    await vi.advanceTimersByTimeAsync(0);
  }
  await vi.advanceTimersByTimeAsync(roundsPollMs * 2);
  session.open('attempt-9', 1);
  expect(asked.filter(params => params.attemptId !== undefined)).toHaveLength(1);
  expect(shown.some(view => view.error?.code === 'HOST_OFFLINE')).toBe(true);
  // Pressing 打开这一轮 again tries once more.
  session.open('attempt-9', 2);
  await vi.advanceTimersByTimeAsync(0);
  expect(asked.filter(params => params.attemptId !== undefined)).toHaveLength(2);
  session.close();
});

const empty = (n: number): RoundActivityView => ({ ...nth(n), items: [], state: 'terminated' });

it('places rounds without items inside an older page, before what is already on screen', () => {
  const first = applyRounds(emptyRounds, page(300, [nth(21), nth(22)], 'attempt-21'));
  // A page of only rounds without items (the first round's open was rejected) goes before the loaded ones.
  expect(ids(applyOlder(first, page(300, [empty(1), empty(2)])))).toEqual(['attempt-1', 'attempt-2', 'attempt-21', 'attempt-22']);

  // Round 21 came in by its id before its page: the page's empty round 20 still lands before it, not after.
  const latest = applyRounds(emptyRounds, page(300, [nth(30), nth(31)], 'attempt-30'));
  const opened = applyRound(latest, page(300, [nth(21)]));
  expect(ids(applyOlder(opened, page(300, [empty(20), nth(21)], 'attempt-20'))))
    .toEqual(['attempt-20', 'attempt-21', 'attempt-30', 'attempt-31']);

  // Round 20 came in by its id with no items, so it went last; its page puts it back between 19 and 21.
  const early = applyRound(latest, page(300, [empty(20)]));
  expect(ids(early)).toEqual(['attempt-30', 'attempt-31', 'attempt-20']);
  const paged = applyOlder(early, page(300, [nth(19), empty(20), nth(21)], 'attempt-19'));
  expect(ids(paged)).toEqual(['attempt-19', 'attempt-20', 'attempt-21', 'attempt-30', 'attempt-31']);
  // A later page with more rounds without items keeps them in their order too.
  expect(ids(applyOlder(paged, page(300, [empty(17), empty(18)])))).toEqual(
    ['attempt-17', 'attempt-18', 'attempt-19', 'attempt-20', 'attempt-21', 'attempt-30', 'attempt-31']);
});

it('does not let an older page or a read by id replace a round the live reads already brought further', () => {
  const two = { ...nth(21), items: [nth(21).items[0]!, { ...nth(21).items[0]!, recordId: 'r-21b', sourceId: 's-21b', commitSequence: 505 }] };
  const live = applyRounds(applyRounds(emptyRounds, page(500, [nth(22)], 'attempt-22')), page(510, [two]));
  expect(live.watermark).toBe(510);
  // Both reads were taken at 505, before the live read at 510.
  const fromPage = applyOlder(live, page(505, [nth(20), nth(21)]));
  expect(ids(fromPage)).toEqual(['attempt-20', 'attempt-21', 'attempt-22']);
  expect(fromPage.rounds.find(r => r.round.attemptId === 'attempt-21')!.items).toHaveLength(2);
  const byId = applyRound(live, page(505, [nth(21)]));
  expect(byId.rounds.find(r => r.round.attemptId === 'attempt-21')!.items).toHaveLength(2);
  // A read at a newer watermark does replace it.
  expect(applyRound(live, page(520, [nth(21)])).rounds.find(r => r.round.attemptId === 'attempt-21')!.items).toHaveLength(1);
});

it('labels progress by its output sequence and keeps each reading the same element as it moves on', () => {
  const keys = (node: ReactNode): string[] => {
    if (Array.isArray(node)) return node.flatMap(keys);
    if (!isValidElement<{ children?: ReactNode }>(node) || typeof node.type === 'function') return [];
    return [...(node.type === 'li' && node.key !== null ? [node.key] : []), ...keys(node.props.children)];
  };
  const section = (sequence: number) => RoundSection({
    round: nth(30, { state: 'inRound', latestProgress: [
      { toolCallId: 'bash-9', sourceSequence: sequence, body: 'running' }, { taskId: 'bg-2', sourceSequence: sequence + 1, body: 'building' },
    ] }),
    locale: 'zh', focused: false, onCorrect: () => {}, onOpenOriginal: () => {},
  });
  expect(keys(section(301))).toEqual(['bash-9\n', '\nbg-2']);
  expect(keys(section(340))).toEqual(keys(section(301)));
  const html = renderToStaticMarkup(section(301));
  expect(html).toContain('输出序号 301');
  expect(html).not.toContain('提交 301');
});
