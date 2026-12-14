import type {
  RoundActivityView, TimelineAction, TimelineActivity, TimelineBlindReply, TimelineCard,
  TimelineMessage, TimelineRound, TimelineSnapshot,
} from '@rawdesk/contracts/original';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { SeenDraft } from './draft-gate.js';
import type { AskView, CardView, ChatView, RoundSegment, RoundView, WorkView } from './view.js';

// 生成的 TimelineEntry 合并了 oneOf 的可选字段。在 IPC 边界恢复各分支的必填字段。
export type Entry = TimelineRound | TimelineActivity | TimelineMessage | TimelineAction | TimelineCard | TimelineBlindReply;
export type Timeline = Omit<TimelineSnapshot, 'entries'> & { entries: Entry[] };

/** 轮索引只用于配对工具结果、子代理和文件变更。画面顺序仍走 entries。 */
export function roundIndex(entries: Entry[]) {
  const rounds = new Map<string, RoundActivityView>();
  for (const e of entries) {
    if (e.kind === 'round') rounds.set(e.round.attemptId, { ...e, items: [], unavailable: [] });
  }
  for (const e of entries) {
    if (e.kind === 'activity' || e.kind === 'speech') rounds.get(e.value.round.attemptId)?.items.push(e.value);
  }
  return rounds;
}

/** 聊天和收件箱刷新可交错。相同版本优先保留收件箱独有的权限请求字段。 */
export function latestItems(inbox: InboxItem[], entries: Entry[]) {
  const items = new Map(inbox.map(i => [i.itemId, i]));
  for (const e of entries) {
    if (e.kind !== 'card') continue;
    const old = items.get(e.value.itemId);
    if (!old || (old.version ?? 0) < (e.value.version ?? 0)) items.set(e.value.itemId, e.value);
  }
  return items;
}

const segment = (): RoundSegment => ({ asks: [], flow: [], reply: [], work: [] });

/** 只收起末尾隔着工作重复的答复。插信另起一段，相邻发言和不同正文都保留。 */
function foldFinalEcho(round: RoundView) {
  const part = round.segments.at(-1)!;
  const { flow } = part;
  const final = flow.at(-1);
  if (final?.kind !== 'reply') return;
  const text = final.reply.text.trimEnd();
  if (!text) return;
  let start = flow.length - 1;
  let echoes = 0;
  while (flow[start - 1]?.kind === 'work') {
    const earlier = flow[start - 2];
    if (earlier?.kind !== 'reply' || earlier.reply.text.trimEnd() !== text) break;
    start -= 2;
    echoes++;
  }
  if (!echoes) return;
  // 原来被答复分开的工作重新成组，复制仍取最后一条的原文。
  if (flow[start - 1]?.kind === 'work') start--;
  const work = flow.slice(start).flatMap(p => p.kind === 'work' ? p.work : []);
  flow.splice(start, flow.length - start, { kind: 'work', work }, final);
  part.reply.splice(-1 - echoes, echoes);
  round.reply.splice(-1 - echoes, echoes);
}

/** 一次遍历决定屏幕顺序。跨轮交错时同一轮可以有多块，结束信息只挂在最后一块。 */
export function timelineBlocks(timeline: Timeline, index: Map<string, RoundActivityView>, render: {
  waitingAttemptId?: string;
  incoming(entry: TimelineMessage | TimelineBlindReply): AskView;
  work: Map<string, Map<string, WorkView>>;
  action(entry: TimelineAction): WorkView;
  cards: Map<string, CardView>;
  fallbackAttempt(id: string): string | undefined;
  changes(view: RoundActivityView): RoundView['changes'];
}) {
  const rounds: RoundView[] = [];
  const last = new Map<string, RoundView>();
  const shown = new Set<string>();
  const queued: AskView[] = [];
  let current: RoundView | undefined;
  function block(attempt: string | undefined, key: string) {
    if (attempt && current && current === last.get(attempt) && !current.cards.length) return current;
    const ref = attempt && index.get(attempt)?.round;
    const id = ref && !last.has(ref.attemptId) ? ref.roundId : key;
    current = { id, key: JSON.stringify([attempt, key]), segments: [segment()], asks: [], work: [], changes: [],
      live: false, reply: [], cards: [], unavailable: 0, acted: false };
    rounds.push(current);
    if (attempt) last.set(attempt, current);
    return current;
  }
  const seen = (key: string) => {
    if (shown.has(key)) return true;
    shown.add(key);
    return false;
  };
  const entries = timeline.entries;
  const tail = entries.findLastIndex(e => e.kind !== 'message' || e.readRound || !e.status || e.status === 'consumed');
  for (const [n, e] of entries.entries()) {
    if (e.kind === 'round') {
      block(e.round.attemptId, e.round.attemptId);
      continue;
    }
    if (e.kind === 'card') {
      const card = render.cards.get(e.value.itemId);
      if (!card) continue;
      render.cards.delete(card.id);
      block(e.value.round?.attemptId, 'card:' + card.id).cards.push(card);
      continue;
    }
    if (e.kind === 'message' || e.kind === 'blindReply') {
      const ask = render.incoming(e);
      if (seen('mail:' + ask.id)) continue;
      if (n > tail) {
        queued.push(ask);
        continue;
      }
      const round = block(e.kind === 'message' ? e.readRound?.attemptId : undefined, 'mail:' + ask.id);
      if (round.segments.at(-1)!.flow.length) round.segments.push(segment());
      round.segments.at(-1)!.asks.push(ask);
      round.asks.push(ask);
      continue;
    }
    const attempt = e.value.round?.attemptId;
    if (e.kind === 'speech') {
      const id = e.value.sourceId;
      const key = JSON.stringify([attempt, id]);
      if (seen(key)) continue;
      const round = block(attempt, key);
      const reply = { id, text: e.value.body };
      const part = round.segments.at(-1)!;
      part.reply.push(reply);
      part.flow.push({ kind: 'reply', reply });
      round.reply.push(reply);
      round.acted = true;
      continue;
    }
    const step = e.kind === 'action' ? render.action(e) : attempt && render.work.get(attempt)?.get(e.value.sourceId);
    if (!step || seen(JSON.stringify([e.kind, attempt, step.id]))) continue;
    const round = block(attempt, 'step:' + step.id);
    round.acted = true;
    const part = round.segments.at(-1)!;
    round.work.push(step);
    part.work.push(step);
    const previous = part.flow.at(-1);
    if (previous?.kind === 'work') previous.work.push(step);
    else part.flow.push({ kind: 'work', work: [step] });
  }
  for (const [attempt, all] of index) {
    const round = last.get(attempt)!;
    round.changes = render.changes(all);
    round.live = all.state === 'starting' || all.state === 'inRound';
    if (all.state === 'starting') round.startPhase = render.waitingAttemptId === attempt ? 'queued' : 'starting';
    if (all.state === 'terminated' || all.state === 'needsReconciliation') round.end = all.state;
    foldFinalEcho(round);
    if (round.live) round.liveAttempt = { roundId: all.round.roundId, attemptId: attempt };
  }
  // 无内容的崩溃轮不占空行。收件箱里的审批也可能是这一轮唯一的可见条目。
  for (const [id, card] of render.cards) {
    const attempt = render.fallbackAttempt(id);
    if (attempt) last.get(attempt)?.cards.push(card);
  }
  return {
    rounds: rounds.filter(r => r.live || r.asks.length || r.work.length || r.reply.length || r.cards.length || r.changes.length || r.end),
    queued,
    messages: shown,
  };
}

/** 只复制活动轮末段，其余轮及工具结果与最近一次历史投影共享。 */
export function withDraft(chat: ChatView, draft: SeenDraft | undefined): ChatView {
  if (!draft?.text) return chat;
  const i = chat.rounds.findLastIndex(({ liveAttempt }) => liveAttempt?.roundId === draft.roundId &&
    (!draft.attemptId || liveAttempt.attemptId === draft.attemptId));
  const round = chat.rounds[i];
  if (!round) return chat;
  const part = round.segments.at(-1)!;
  // 草稿可能晚于正式发言清除。只隐藏同文预览，后续增量仍可接着显示。
  if (part.reply.length && draft.text.trimEnd() === part.reply.at(-1)?.text.trimEnd()) return chat;
  const segments = round.segments.slice();
  segments[segments.length - 1] = { ...part, flow: [...part.flow,
    { kind: 'reply', reply: { id: 'draft', text: draft.text, draft: true } }] };
  const rounds = chat.rounds.slice();
  rounds[i] = { ...round, segments, acted: true, draft: draft.text };
  return { ...chat, rounds };
}
