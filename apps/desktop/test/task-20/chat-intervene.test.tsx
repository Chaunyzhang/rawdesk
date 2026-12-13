import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { WorldAddress, Receipt, RoleAddress, RoleSummary, SentMessage } from '@rawdesk/contracts/base';
import type { InterruptReceipt, MessageDelivery, RoundRef } from '@rawdesk/contracts/intervention';
import type { GraphParams, GraphResult, OriginalRecord } from '@rawdesk/contracts/original';
import type { OccupancyStatus } from '@rawdesk/contracts/round';
import type { Draft, MailApi, MailUpdate } from '../../src/preload/mail.js';
import {
  InterruptBar, Intervene, interruptAction, interruptCommandId, interveneSession, watchedMail,
  type InterveneView,
  type InterruptAction, type InterventionApi,
} from '../../src/renderer/chat/Intervene.js';
import { InterruptLine, TurnStatus, deliveryPhase } from '../../src/renderer/chat/TurnStatus.js';
import { OriginalsBody, loadOriginal, type OriginalApi, type OriginalLink } from '../../src/renderer/chat/Originals.js';

// Expands plain function components and collects every button with its label and click handler.
function buttons(node: ReactNode): { label: string; disabled: boolean; click: () => void }[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>(node)) return [];
  if (typeof node.type === 'function') return buttons((node.type as (props: unknown) => ReactNode)(node.props));
  const inner = buttons(node.props.children);
  return node.type === 'button'
    ? [{ label: renderToStaticMarkup(<>{node.props.children}</>), disabled: !!node.props.disabled, click: node.props.onClick! }, ...inner]
    : inner;
}

const company: WorldAddress = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const at = (roleId: string): RoleAddress => ({ ...company, roleId });
const worker: RoleSummary = { address: at('worker-a'), displayName: 'Worker' };
const pm: RoleSummary = { address: at('pm'), displayName: 'PM' };

const round = (roundId: string, attemptId: string, occupancyGeneration = 3): RoundRef =>
  ({ role: at('worker-a'), occupancyGeneration, sessionId: 's-worker-a', roundId, attemptId });
const r1 = round('r1', 'attempt-1');
const r2 = round('r2', 'attempt-2');

const status = (current: RoundRef | undefined, state: 'inRound' | 'idle' = 'inRound', terminalSourceId?: string): OccupancyStatus => ({
  role: at('worker-a'), paused: false, commitSequence: 20,
  ...(current ? {
    attempt: {
      state, ...(terminalSourceId ? { terminalSourceId } : {}),
      binding: {
        accountConfigVersion: 'a1', accountRef: 'acct', accountWindowIds: [], scope: 'node', worldId: company.worldId, scopeId: 'business', driverVersion: 'd1',
        execution: { deviceId: 'mac-1', instanceId: 'prod' }, grantVersion: 1, model: 'm', relationVersion: 1,
        ruleVersion: 1, settingsVersion: 'settings-7', round: current,
      },
    },
  } : {}),
});

// Two projections of an interrupt on r1: one where the original round reported its end, one with only the cancel reply.
const withTerminal: InterruptReceipt = {
  commandId: 'interrupt-1', round: r1, cancelState: 'vendorAcknowledged', replyRef: 'reply-1',
  terminal: { state: 'interrupted', sourceRef: 'terminal-r1' },
};
const replyOnly: InterruptReceipt = { commandId: 'interrupt-1', round: r1, cancelState: 'vendorAcknowledged', replyRef: 'reply-1' };

it('points the interrupt button at the round that was read, and only at a round that can still run', () => {
  const pressed: InterruptAction[] = [];
  const bar = InterruptBar({ status: status(r2), locale: 'zh', onInterrupt: action => pressed.push(action) });
  const [button, ...rest] = buttons(bar);
  expect(rest).toEqual([]);
  expect(button!.label).toBe('打断这一轮 · 轮 r2 · 代次 3 · 会话 s-worker-a · 尝试 attempt-2');
  button!.click();
  expect(pressed).toEqual([{ method: 'occupancy.interrupt', target: at('worker-a'), params: { round: r2 } }]);

  // An idle role, a round with its end recorded, no attempt, or an unread status offer no interrupt.
  for (const projection of [status(r2, 'idle'), status(r2, 'inRound', 'terminal-r2'), status(undefined)]) {
    expect(interruptAction(projection)).toBeUndefined();
    expect(buttons(InterruptBar({ status: projection, locale: 'zh', onInterrupt: () => {} }))).toEqual([]);
  }
  expect(renderToStaticMarkup(InterruptBar({ status: undefined, locale: 'zh', onInterrupt: () => {} }))).toContain('轮状态未读出');

  // The same round keeps one command id; another attempt of the same round id gets its own.
  const ids = new Map<string, string>();
  expect(interruptCommandId(ids, r2)).toBe(interruptCommandId(ids, { ...r2 }));
  expect(interruptCommandId(ids, round('r2', 'attempt-3'))).not.toBe(interruptCommandId(ids, r2));
  expect(interruptCommandId(ids, round('r2', 'attempt-2', 4))).not.toBe(interruptCommandId(ids, r2));
});

it('shows the cancel reply and the original round end as separate reports', () => {
  const full = renderToStaticMarkup(<InterruptLine receipt={withTerminal} locale="zh" />);
  const partial = renderToStaticMarkup(<InterruptLine receipt={replyOnly} locale="zh" />);
  for (const html of [full, partial]) {
    expect(html).toContain('打断 · 目标 轮 r1 · 代次 3 · 会话 s-worker-a · 尝试 attempt-1');
    expect(html).toContain('<span data-report="cancel">取消应答：厂商已应答取消 · 应答 reply-1</span>');
  }
  expect(full).toContain('<span data-report="terminal">原轮终态：已打断 · 来源 terminal-r1</span>');
  expect(partial).toContain('<span data-report="terminal">原轮终态：还没收到原轮终态</span>');
  expect(partial).not.toContain('已打断');

  // A failed end keeps the classified vendor error; a cancel with no reply is not shown as acknowledged.
  const failed = renderToStaticMarkup(<InterruptLine locale="zh" receipt={{
    commandId: 'interrupt-2', round: r2, cancelState: 'unconfirmed',
    terminal: { state: 'failed', sourceRef: 'terminal-r2', error: { code: 'VENDOR_ERROR', evidenceLevel: 'direct', vendorReason: 'overloaded', vendorRequestId: 'req-9' } },
  }} />);
  expect(failed).toContain('取消应答：停止未确认</span>');
  expect(failed).toContain('原轮终态：失败 · VENDOR_ERROR · overloaded (req-9) · 来源 terminal-r2');
});

it('tells undelivered, vendor accepted, confirmed in a round and needs reconciliation apart', () => {
  const mail = (messageId: string) => ({ role: at('worker-a'), conversationId: 'owner/worker-a', messageId });
  const lines: MessageDelivery[] = [
    { commandId: 'send-1', message: mail('m-1'), state: 'queued' },
    { commandId: 'send-2', message: mail('m-2'), state: 'nextRound' },
    { commandId: 'send-3', message: mail('m-3'), state: 'vendorAccepted', round: r2, evidenceRef: 'accept-3' },
    { commandId: 'send-4', message: mail('m-4'), state: 'consumed', round: r2, evidenceRef: 'consume-4' },
    { commandId: 'send-5', message: mail('m-5'), state: 'needsReconciliation' },
  ];
  expect(lines.map(line => deliveryPhase[line.state])).toEqual(['undelivered', 'undelivered', 'vendorAccepted', 'inRound', 'needsReconciliation']);
  const html = renderToStaticMarkup(
    <TurnStatus
      messages={lines} interrupts={[replyOnly]} locale="zh"
      corrections={[{
        commandId: 'send-4', message: mail('m-4'),
        originalAction: {
          sourceId: 'action-1', commandId: 'tool-1', round: r1, holder: { deviceId: 'mac-1', instanceId: 'prod' },
          causeId: 'assignment-1', settingsVersion: 'settings-7', originalRef: 'blob-action-1', scope: 'world', worldId: company.worldId,
        },
      }]}
    />,
  );
  expect(html).toContain('消息号 m-1 · 未送达 · 已排队</li>');
  expect(html).toContain('消息号 m-2 · 未送达 · 已排队，下一轮送达</li>');
  expect(html).toContain('消息号 m-3 · 厂商已接受 轮 r2 · 代次 3 · 会话 s-worker-a · 尝试 attempt-2 · 证据 accept-3');
  expect(html).toContain('消息号 m-4 · 已进入 轮 r2 · 代次 3 · 会话 s-worker-a · 尝试 attempt-2 · 证据 consume-4');
  expect(html).toContain('消息号 m-5 · 待核对：发出后没有收到回执</li>');
  expect(html).toContain('纠偏 消息号 m-4 · 指向原行动 action-1 · 轮 r1 · 代次 3 · 会话 s-worker-a · 尝试 attempt-1 · 生效设定 settings-7 · 原文引用 blob-action-1');
  expect(html).toContain('原轮终态：还没收到原轮终态');
});

it('keeps interjection in the chat send flow and starts a new session with an empty input', async () => {
  const sentIds: [string, string][] = [];
  let commits = 0;
  const receipts: Receipt<SentMessage>[] = [
    { commandId: 'send-1', status: 'applied', commitSequence: 21, result: { messageId: 'm-1', deliveries: [] } },
    { commandId: 'send-2', status: 'failed', error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'body', correlationId: 'c' } },
    { commandId: 'send-3', status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN', retry: 'reconcileFirst', location: 'desktop', correlationId: 'c' } },
  ];
  let update: ((value: MailUpdate) => void) | undefined;
  const mail = {
    send: async (draft: Draft) => receipts.find(receipt => receipt.commandId === draft.commandId)!,
    follow: (_role: RoleAddress, _view: string, _after: number, onUpdate: (value: MailUpdate) => void) => {
      update = onUpdate;
      return () => {};
    },
  } as unknown as MailApi;
  const shown: MailUpdate[] = [];
  const watched = watchedMail(mail, (commandId, recipient) => sentIds.push([commandId, recipient.roleId]), () => { commits += 1; });
  for (const commandId of ['send-1', 'send-2', 'send-3']) {
    await watched.send({ commandId, messageId: `m-${commandId}`, body: '先停下工具，按新要求做', recipient: at('worker-a') });
  }
  // A committed or unknown send is tracked by its command id; a send that was not committed is not.
  expect(sentIds).toEqual([['send-1', 'worker-a'], ['send-3', 'worker-a']]);
  watched.follow(at('worker-a'), 'owner', 20, value => shown.push(value), () => {});
  update!({ commitSequence: 22, messages: [], deliveries: [] });
  expect(shown).toHaveLength(1);
  expect(commits).toBe(1);

  const api = {} as InterventionApi;
  const html = renderToStaticMarkup(<Intervene mail={mail} api={api} role={worker} roles={[pm, worker]} locale="zh" />);
  expect(html).toContain('<textarea placeholder="写给 Worker" rows="4"></textarea>');
});

const action: OriginalRecord = {
  recordId: 'record-action', kind: 'action', sourceId: 'action-1', commandId: 'tool-1', causeId: 'assignment-1',
  holder: { deviceId: 'mac-1', instanceId: 'prod' }, role: at('worker-a'), author: { ...company, kind: 'role', subjectId: 'worker-a' },
  scope: 'node', worldId: company.worldId, scopeId: 'business', round: r1, settingsVersion: 'settings-7', originalRef: 'blob-action-1', conversationId: 'owner/worker-a',
  occurredAtMs: Date.UTC(2026, 11, 2, 3), body: 'git push --force origin main\n  (原样保留缩进)',
};
const correction: OriginalRecord = {
  recordId: 'record-correction', kind: 'correction', sourceId: 'm-4', commandId: 'send-4', holder: action.holder,
  role: at('worker-a'), author: { ...company, kind: 'owner', subjectId: 'owner' }, scope: 'node', worldId: company.worldId, scopeId: 'business',
  conversationId: 'owner/worker-a', occurredAtMs: Date.UTC(2026, 11, 2, 4), body: '别推 main，开 PR',
};
const dispatch: OriginalRecord = {
  ...correction, recordId: 'record-assignment', kind: 'assignment', sourceId: 'assignment-1', commandId: 'dispatch-1',
  role: at('pm'), body: '修登录页',
};
const graph = (items: OriginalRecord[], edges: GraphResult['edges'], nextCursor?: string): GraphResult => ({
  retrievalType: 'graph', status: 'ok', items, edges,
  position: {
    snapshotId: 'snap', target: company, filter: {}, connectionGeneration: 1, watermark: 40, complete: nextCursor === undefined,
    ...(nextCursor ? { nextCursor } : {}),
  },
});

it('opens the verbatim original with its round and settings, and navigates its relations by record number', () => {
  const result = graph([action, correction, dispatch], [
    { edgeId: 'edge-1', kind: 'corrects', fromRecordId: 'record-correction', toRecordId: 'record-action' },
    { edgeId: 'edge-2', kind: 'reply', fromRecordId: 'record-action', toRecordId: 'record-assignment' },
    // An edge between two other records is not listed under this one.
    { edgeId: 'edge-3', kind: 'reply', fromRecordId: 'record-correction', toRecordId: 'record-assignment' },
  ]);
  const links: OriginalLink[] = [];
  const body = OriginalsBody({ result, recordId: 'record-action', company, roles: [pm, worker], locale: 'zh', onOpen: link => links.push(link) });
  const html = renderToStaticMarkup(body);
  expect(html).toContain('行动 · 记录号 record-action');
  expect(html).toContain('作者 Worker · 岗位 Worker · 原轮 轮 r1 · 代次 3 · 会话 s-worker-a · 尝试 attempt-1 · 生效设定 settings-7');
  expect(html).toContain('<pre style="white-space:pre-wrap">git push --force origin main\n  (原样保留缩进)</pre>');
  expect(html).toContain('对它的纠偏 · 纠偏');
  expect(html).toContain('所回复的原话 · 派单');

  const found = buttons(body);
  expect(found.map(button => button.label)).toEqual(['查看原话 · 记录号 record-correction', '查看原话 · 记录号 record-assignment']);
  found.forEach(button => button.click());
  expect(links).toEqual([
    { kind: 'original', company, recordId: 'record-correction' },
    { kind: 'original', company, recordId: 'record-assignment' },
  ]);

  // The correction opened by its record number shows the owner's words and links back to the action only.
  const back = OriginalsBody({ result, recordId: 'record-correction', company, roles: [pm, worker], locale: 'zh', onOpen: () => {} });
  expect(renderToStaticMarkup(back)).toContain('作者 老板');
  expect(buttons(back).map(button => button.label)).toEqual(['查看原话 · 记录号 record-action', '查看原话 · 记录号 record-assignment']);

  // A record the reader may not read, or one not collected yet, says so with the collection watermark.
  expect(renderToStaticMarkup(OriginalsBody({
    result: { ...graph([], []), status: 'empty' }, recordId: 'record-action', company, roles: [], locale: 'zh', onOpen: () => {},
  }))).toContain('读不到这条原话：可能没有权限，或后台还没采集到 · 已采集到提交 40');
});

it('reads the graph from the company target by record number across pages', async () => {
  const requests: { target: WorldAddress; params: GraphParams }[] = [];
  const api: OriginalApi = {
    graph: async request => {
      requests.push(request);
      return { ok: true, value: request.params.cursor ? graph([correction], []) : graph([action], [], 'cursor-2') };
    },
  };
  const read = await loadOriginal(api, company, 'record-action');
  expect(read.ok && read.value.items.map(item => item.recordId)).toEqual(['record-action', 'record-correction']);
  expect(requests).toEqual([
    { target: company, params: { recordId: 'record-action', direction: 'both' } },
    { target: company, params: { recordId: 'record-action', direction: 'both', cursor: 'cursor-2' } },
  ]);
});

// A fake engine: answers are held until the test releases them, so late results can be ordered against a role switch.
function engine() {
  const calls: { method: string; target: RoleAddress; params: unknown; commandId?: string }[] = [];
  const held: (() => void)[] = [];
  const interruptStatus = new Map<string, InterruptReceipt>();
  let nextReceipt: (commandId: string) => Receipt<InterruptReceipt> = commandId =>
    ({ commandId, status: 'applied', commitSequence: 30, result: replyOnly });
  const api: InterventionApi = {
    query: (async (request: { method: string; target: RoleAddress; params: { commandId?: string } }) => {
      calls.push(request);
      if (request.method === 'occupancy.status') return { ok: true, value: status(r2) };
      if (request.method === 'conversation.deliveryStatus') {
        return { ok: true, value: { messages: [], corrections: [], position: graph([], []).position } };
      }
      const known = interruptStatus.get(request.params.commandId!);
      return known ? { ok: true, value: known }
        : { ok: false, error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'params.commandId', correlationId: 'c' } };
    }) as InterventionApi['query'],
    command: request => {
      calls.push(request);
      return new Promise(resolve => held.push(() => resolve(nextReceipt(request.commandId))));
    },
  };
  return {
    api, calls, interruptStatus,
    set receipt(next: typeof nextReceipt) { nextReceipt = next; },
    release: async () => {
      held.splice(0).forEach(resolve => resolve());
      await new Promise(resolve => setTimeout(resolve, 0));
    },
  };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const interruptR2: InterruptAction = { method: 'occupancy.interrupt', target: at('worker-a'), params: { round: r2 } };
const interruptStatusReads = (calls: { method: string; params: unknown }[]) => calls.filter(call => call.method === 'occupancy.interruptStatus');

it('does not read back an interrupt that was not committed, and settles an unknown one once it is read back', async () => {
  const fake = engine();
  const views: InterveneView[] = [];
  const session = interveneSession(fake.api, at('worker-a'), view => views.push(view));

  // Not committed: shown as failed, never asked for by command id.
  fake.receipt = commandId => ({
    commandId, status: 'failed', error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst', location: 'round', correlationId: 'c' },
  });
  const failed = session.interrupt(interruptR2);
  // A second press while the first is in flight sends nothing.
  await session.interrupt(interruptR2);
  await fake.release();
  await failed;
  await settle();
  expect(fake.calls.filter(call => call.method === 'occupancy.interrupt')).toHaveLength(1);
  await session.refresh();
  expect(interruptStatusReads(fake.calls)).toEqual([]);
  expect(views.at(-1)!.interrupts.map(entry => entry.receipt?.status)).toEqual(['failed']);
  expect(views.at(-1)!.error).toBeUndefined();

  // Unknown result on another session's round: read back by its command id, and the stale alert goes away.
  const other = interveneSession(fake.api, at('worker-a'), view => views.push(view));
  fake.receipt = commandId => ({
    commandId, status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN', retry: 'reconcileFirst', location: 'desktop', correlationId: 'c' },
  });
  const unknown = other.interrupt(interruptR2);
  await fake.release();
  await unknown;
  await settle();
  const commandId = fake.calls.filter(call => call.method === 'occupancy.interrupt').at(-1)!.commandId!;
  expect(interruptStatusReads(fake.calls).map(call => (call.params as { commandId: string }).commandId)).toEqual([commandId]);
  // Not read back yet: the unknown receipt is still shown.
  expect(views.at(-1)!.interrupts[0]!.receipt?.status).toBe('needsReconciliation');
  fake.interruptStatus.set(commandId, { ...withTerminal, commandId });
  await other.refresh();
  const last = views.at(-1)!;
  expect(last.interrupts).toHaveLength(1);
  expect(last.interrupts[0]!.receipt).toBeUndefined();
  expect(last.interrupts[0]!.status?.terminal?.state).toBe('interrupted');
  expect(last.error).toBeUndefined();
});

it('drops late interrupt and send results after the role is switched', async () => {
  const fake = engine();
  const shownA: InterveneView[] = [];
  const shownB: InterveneView[] = [];
  const a = interveneSession(fake.api, at('worker-a'), view => shownA.push(view));
  const pending = a.interrupt(interruptR2);
  // Switch to worker-b while the interrupt is in flight.
  a.close();
  const b = interveneSession(fake.api, at('worker-b'), view => shownB.push(view));
  await b.refresh();
  const before = fake.calls.length;
  const shownBefore = shownA.length;
  await fake.release();
  await pending;
  await settle();
  // Nothing more is shown for worker-a and nothing more is read.
  expect(shownA).toHaveLength(shownBefore);
  expect(fake.calls).toHaveLength(before);

  // A send to worker-a that returns after the switch is not tracked by worker-b.
  b.sent('send-to-a', at('worker-a'));
  a.sent('send-to-a', at('worker-a'));
  a.commit();
  await settle();
  expect(fake.calls).toHaveLength(before);
  // worker-b still shows its own status, not worker-a's interrupt.
  expect(shownB.at(-1)!.interrupts).toEqual([]);
  expect(shownB.at(-1)!.busy).toBe(false);

  // A send to worker-b is tracked and read at worker-b.
  b.sent('send-to-b', at('worker-b'));
  await settle();
  expect(fake.calls.slice(before).filter(call => call.method === 'conversation.deliveryStatus'))
    .toEqual([{ method: 'conversation.deliveryStatus', target: at('worker-b'), params: { commandId: 'send-to-b' } }]);
});

it('collapses a commit burst into one trailing status read and cancels it on close', async () => {
  const fake = engine();
  const views: InterveneView[] = [];
  const session = interveneSession(fake.api, at('worker-a'), view => views.push(view));
  const pending = session.refresh();
  for (let n = 0; n < 398; n++) session.commit();
  expect(fake.calls).toHaveLength(1);
  await pending;
  expect(fake.calls.map(call => call.method)).toEqual(['occupancy.status', 'occupancy.status']);
  expect(views.at(-1)?.status).toEqual(status(r2));
  const last = session.refresh();
  session.commit();
  session.close();
  await last;
  expect(fake.calls).toHaveLength(3);
  expect(views).toHaveLength(2);
});
