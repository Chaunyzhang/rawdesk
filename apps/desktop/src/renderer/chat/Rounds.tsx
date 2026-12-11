import { useEffect, useRef, useState } from 'react';
import type { CommandError, RoleAddress } from '@rawdesk/contracts/base';
import type {
  ActivityKind, ReadRoundsParams, RoundActivityItem, RoundActivitySnapshot, RoundActivityView, Unavailable,
} from '@rawdesk/contracts/original';
import type { RoundAttemptState } from '@rawdesk/contracts/round';
import type { Outcome } from '../../preload/mail.js';
import type { CorrectionTarget } from '../ChatBody.js';
import { errorMessage, type Locale } from '../errors.js';
import { readableItem } from './ItemText.js';
import { roundLabel } from './TurnStatus.js';

// Implemented by the preload: conversation.readRounds for a role or a temporary worker.
export interface RoundsApi {
  rounds(role: RoleAddress, params: ReadRoundsParams): Promise<Outcome<RoundActivitySnapshot>>;
}

// How often an open chat asks for rounds changed after its watermark.
export const roundsPollMs = 2000;

const words = {
  zh: {
    title: '每轮做的事', loading: '正在读取…', empty: '还没有轮。', older: '加载更早的轮', progress: '最近进度', outputSeq: '输出序号', state: '状态', ended: '已结束',
    unavailable: '厂商未提供', input: '输入', result: '结果', of: (call: string, field: string) => `${call} 的${field}`, call: '工具调用', tool: '工具', parent: '属于', task: '任务',
    error: '出错', files: '改了文件', vendorResult: '厂商结构化结果', lines: (count: number) => `共 ${count} 行，展开全部`,
    correct: '纠正', original: '查看原话', record: '记录号', commit: '提交', raw: '原始内容',
    kinds: {
      speech: '说的话', thinking: '思考', toolCall: '工具调用', command: '命令', toolResult: '工具结果', fileChange: '改文件', subagent: '子代理',
      backgroundTask: '后台任务', approval: '审批', intervention: '插话', interrupt: '打断', message: '消息', terminal: '本轮结束',
      vendorEvent: '厂商事件',
    } satisfies Record<ActivityKind, string>,
    states: {
      starting: '正在开始', inRound: '进行中', waitingOwner: '等老板', waitingCondition: '等条件', idle: '空闲', released: '已结束',
      paused: '已暂停', terminated: '已终止', needsReconciliation: '待核对',
    } satisfies Record<RoundAttemptState, string>,
  },
  en: {
    title: 'What each round did', loading: 'Loading…', empty: 'No rounds yet.', older: 'Load earlier rounds', progress: 'Latest progress', outputSeq: 'Output seq', state: 'State', ended: 'Ended',
    unavailable: 'Not provided by the vendor', input: 'input', result: 'result', of: (call: string, field: string) => `${call} ${field}`, call: 'tool call', tool: 'Tool', parent: 'In', task: 'Task',
    error: 'Error', files: 'Changed files', vendorResult: 'Vendor structured result', lines: (count: number) => `${count} lines, show all`,
    correct: 'Correct', original: 'View original', record: 'Record', commit: 'Commit', raw: 'Raw content',
    kinds: {
      speech: 'Said', thinking: 'Thinking', toolCall: 'Tool call', command: 'Command', toolResult: 'Tool result', fileChange: 'File change', subagent: 'Subagent',
      backgroundTask: 'Background task', approval: 'Approval', intervention: 'Interjection', interrupt: 'Interrupt', message: 'Message',
      terminal: 'Round end', vendorEvent: 'Vendor event',
    } satisfies Record<ActivityKind, string>,
    states: {
      starting: 'Starting', inRound: 'Running', waitingOwner: 'Waiting for you', waitingCondition: 'Waiting', idle: 'Idle',
      released: 'Ended', paused: 'Paused', terminated: 'Terminated', needsReconciliation: 'Needs reconciliation',
    } satisfies Record<RoundAttemptState, string>,
  },
};

export interface RoundsView {
  // In the order the rounds started. A changed round replaces its earlier copy.
  rounds: readonly RoundActivityView[];
  // Each round's place in that order: the commit of its first item, kept for a round with no item yet.
  order?: ReadonlyMap<string, number>;
  watermark: number;
  loaded: boolean;
  // Cursor of the next older page of rounds. Absent once the role's first round is loaded.
  older?: string | undefined;
  loadingOlder?: boolean;
  error?: CommandError | undefined;
}

export const emptyRounds: RoundsView = { rounds: [], watermark: 0, loaded: false };

const byNumber = (a: number, b: number) => a === b ? 0 : a < b ? -1 : 1;

// How a batch of rounds relates to the ones on screen.
export interface Batch {
  // The rounds are consecutive (a page), so a round without items is placed between its neighbours. right is the place
  // of the round after the page, if known; edge is where a page with no place at all goes.
  page?: { right?: number | undefined; edge: number };
  // The batch was read at an older watermark than the rounds on screen: only rounds not on screen are taken.
  keepKnown?: boolean;
}

const finite = (key: number | undefined) => key !== undefined && Number.isFinite(key) ? key : undefined;

// Places a batch the service reported, in its order, among the rounds on screen. A round's place is the commit of its
// first item. In a page, a round without items is placed strictly between its neighbours (commits are whole numbers,
// so a fraction never ties with another round). Elsewhere it keeps its earlier place, or goes last. A place that is not
// a commit-based number stays open to correction by a later page. This keeps an older page, a round read by its id
// and an old round that changed late (a background task ending) in start order.
export function placeRounds(view: RoundsView, batch: readonly RoundActivityView[], how: Batch = {}): Pick<RoundsView, 'rounds' | 'order'> {
  const order = new Map(view.order);
  const own = (round: RoundActivityView) => round.items[0]?.commitSequence ?? finite(order.get(round.round.attemptId));
  const keys = batch.map(own);
  const { page } = how;
  for (let at = 0; page && at < keys.length; at++) {
    if (keys[at] !== undefined) continue;
    let end = at;
    while (end < keys.length && keys[end] === undefined) end++;
    const left = at > 0 ? keys[at - 1] : undefined;
    const right = end < keys.length ? keys[end] : finite(page.right);
    const count = end - at;
    for (let i = 0; i < count; i++) {
      const step = (i + 1) / (count + 1);
      keys[at + i] = left !== undefined && right !== undefined ? left + (right - left) * step
        : left !== undefined ? left + step : right !== undefined ? right - 1 + step : page.edge;
    }
    at = end;
  }
  batch.forEach((round, at) => order.set(round.round.attemptId,
    keys[at] ?? order.get(round.round.attemptId) ?? Number.POSITIVE_INFINITY));
  const known = new Set(view.rounds.map(round => round.round.attemptId));
  const taken = how.keepKnown ? batch.filter(round => !known.has(round.round.attemptId)) : batch;
  const changed = new Map(taken.map(round => [round.round.attemptId, round]));
  const kept = view.rounds.map(round => changed.get(round.round.attemptId) ?? round);
  const added = taken.filter(round => !known.has(round.round.attemptId));
  const place = (round: RoundActivityView) => order.get(round.round.attemptId) ?? Number.POSITIVE_INFINITY;
  // On a tie, an older page goes before the rounds on screen, anything else after them.
  const older = page?.edge === Number.NEGATIVE_INFINITY;
  const rounds = (older ? [...added, ...kept] : [...kept, ...added]).sort((a, b) => byNumber(place(a), place(b)));
  return { rounds, order };
}

// The first read (the latest rounds, with a cursor to older ones) and each read after the watermark (full snapshots
// of the changed rounds only). With none changed, the rounds and the view stay the same objects, so nothing renders.
export function applyRounds(view: RoundsView, snapshot: RoundActivitySnapshot): RoundsView {
  const watermark = Math.max(view.watermark, snapshot.position.watermark);
  if (view.loaded && view.error === undefined && snapshot.rounds.length === 0) {
    return watermark === view.watermark ? view : { ...view, watermark };
  }
  const { complete, nextCursor } = snapshot.position;
  return {
    ...view, ...placeRounds(view, snapshot.rounds, view.loaded ? {} : { page: { edge: Number.POSITIVE_INFINITY } }),
    watermark, loaded: true, error: undefined, ...(view.loaded ? {} : { older: complete ? undefined : nextCursor }),
  };
}

// A read at an older watermark than the live reads already reached does not replace their newer copies.
const keepKnown = (view: RoundsView, snapshot: RoundActivitySnapshot) => snapshot.position.watermark < view.watermark;

// An older page: every round in it started before the oldest round of the pages already read (the cursor). It does
// not move the watermark, so no change to the rounds on screen is skipped by the next read.
export function applyOlder(view: RoundsView, snapshot: RoundActivitySnapshot): RoundsView {
  const { complete, nextCursor } = snapshot.position;
  const right = view.older === undefined ? undefined : view.order?.get(view.older);
  return {
    ...view, ...placeRounds(view, snapshot.rounds, { page: { right, edge: Number.NEGATIVE_INFINITY }, keepKnown: keepKnown(view, snapshot) }),
    older: complete ? undefined : nextCursor, loadingOlder: false, error: undefined,
  };
}

// A round read by its id. It does not move the watermark either.
export const applyRound = (view: RoundsView, snapshot: RoundActivitySnapshot): RoundsView =>
  ({ ...view, ...placeRounds(view, snapshot.rounds, { keepKnown: keepKnown(view, snapshot) }), error: undefined });

export const readParams = (view: RoundsView): ReadRoundsParams => view.loaded ? { afterSequence: view.watermark } : {};

export interface RoundsSession {
  // Reads the next older page, if there is one.
  older(): void;
  // Reads one round by its attempt id, when it is not on screen. request numbers each 打开这一轮: one read per
  // request, so a failed read is not repeated until the owner asks again.
  open(attemptId: string, request: number): void;
  close(): void;
}

// Reads the role's latest rounds, then keeps asking for changes after the watermark until closed.
export function roundsSession(
  api: RoundsApi, role: RoleAddress, show: (view: RoundsView) => void, intervalMs = roundsPollMs,
): RoundsSession {
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let view = emptyRounds;
  let openedFor: number | undefined;
  const update = (next: RoundsView) => {
    // A watermark that moved without any changed round is kept for the next read only.
    const changed = next.rounds !== view.rounds || next.error !== view.error || next.loaded !== view.loaded
      || next.older !== view.older || next.loadingOlder !== view.loadingOlder;
    view = next;
    if (changed) show(view);
  };
  async function read() {
    const outcome = await api.rounds(role, readParams(view));
    if (closed) return;
    update(outcome.ok ? applyRounds(view, outcome.value) : { ...view, error: outcome.error });
    timer = setTimeout(() => void read(), intervalMs);
  }
  void read();
  return {
    older() {
      const cursor = view.older;
      if (closed || cursor === undefined || view.loadingOlder) return;
      update({ ...view, loadingOlder: true });
      void api.rounds(role, { cursor }).then(outcome => {
        if (!closed) update(outcome.ok ? applyOlder(view, outcome.value) : { ...view, loadingOlder: false, error: outcome.error });
      });
    },
    open(attemptId, request) {
      if (closed || openedFor === request || view.rounds.some(round => round.round.attemptId === attemptId)) return;
      openedFor = request;
      void api.rounds(role, { attemptId }).then(outcome => {
        if (!closed) update(outcome.ok ? applyRound(view, outcome.value) : { ...view, error: outcome.error });
      });
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}

// The action a correction names: shown by its kind, tool and call id.
export function correctionTarget(item: RoundActivityItem, locale: Locale): CorrectionTarget {
  const { kind, toolName, toolCallId } = item.activity;
  return {
    sourceId: item.sourceId,
    originalRef: [words[locale].kinds[kind], toolName, toolCallId].filter(part => part !== undefined).join(' '),
    round: { roundId: item.round.roundId },
  };
}

// The command line of a Bash or PowerShell call, when its input carries one.
function commandLine(body: string): string | undefined {
  try {
    const input = JSON.parse(body) as { command?: unknown };
    return typeof input.command === 'string' ? input.command : undefined;
  } catch {
    return undefined;
  }
}

const foldLines = 12;
const foldChars = 1500;

// The whole text, always. Long text starts folded and opens in full.
export function FullText({ text, locale }: { text: string; locale: Locale }) {
  const lines = text.split('\n');
  const pre = <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{text}</pre>;
  if (lines.length <= foldLines && text.length <= foldChars) return pre;
  return (
    <details>
      <summary><code>{lines[0]!.slice(0, 200)}</code> · {words[locale].lines(lines.length)}</summary>
      {pre}
    </details>
  );
}

const unavailableText = (gap: Unavailable, locale: Locale) => {
  const text = words[locale];
  const field = gap.field === 'input' ? text.input : gap.field === 'result' ? text.result
    : text.kinds[gap.field as ActivityKind] ?? gap.field;
  return gap.toolCallId === undefined ? field : text.of(`${text.call} ${gap.toolCallId}`, field);
};

export function ActivityRow({ item, locale, onCorrect, onOpenOriginal }: {
  item: RoundActivityItem; locale: Locale; onCorrect(target: CorrectionTarget): void; onOpenOriginal(recordId: string): void;
}) {
  const text = words[locale];
  const { kind, toolName, toolCallId, parentToolCallId, taskId, isError, files, vendorResult } = item.activity;
  const command = kind === 'command' ? commandLine(item.body) : undefined;
  const readable = readableItem(item, locale);
  return (
    <li data-record-id={item.recordId} style={{ marginBottom: 8 }}>
      <div>
        <strong>{text.kinds[kind]}</strong>
        {toolName !== undefined && <> · {text.tool} {toolName}</>}
        {toolCallId !== undefined && <> · {text.call} {toolCallId}</>}
        {parentToolCallId !== undefined && <> · {text.parent} {parentToolCallId}</>}
        {taskId !== undefined && <> · {text.task} {taskId}</>}
        {isError && <> · <strong role="status">{text.error}</strong></>}
        {' '}<button type="button" onClick={() => onCorrect(correctionTarget(item, locale))}>{text.correct}</button>
        {' '}<button type="button" onClick={() => onOpenOriginal(item.recordId)}>{text.original}</button>
      </div>
      {command !== undefined && <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>$ {command}</pre>}
      {files && files.length > 0 && <p style={{ margin: 0 }}>{text.files}：{files.join('、')}</p>}
      {readable ? (
        <>
          <p style={{ margin: 0 }}>{readable.text}</p>
          {readable.detail !== undefined && <FullText text={readable.detail} locale={locale} />}
          <details>
            <summary>{text.raw}</summary>
            <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{item.body}</pre>
          </details>
        </>
      ) : <FullText text={item.body} locale={locale} />}
      {vendorResult !== undefined && (
        <details>
          <summary>{text.vendorResult}</summary>
          <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{vendorResult}</pre>
        </details>
      )}
      <small>{text.record} {item.recordId} · {text.commit} {item.commitSequence}</small>
    </li>
  );
}

export function RoundSection({ round, locale, focused, onCorrect, onOpenOriginal }: {
  round: RoundActivityView; locale: Locale; focused: boolean;
  onCorrect(target: CorrectionTarget): void; onOpenOriginal(recordId: string): void;
}) {
  const text = words[locale];
  return (
    <section
      data-attempt-id={round.round.attemptId} aria-current={focused ? 'true' : undefined}
      style={{ borderTop: '1px solid #ccc', paddingTop: 8, ...(focused ? { outline: '2px solid #4a90d9' } : {}) }}
    >
      <h4 style={{ margin: '4px 0' }}>
        {roundLabel(round.round, locale)} · {text.state} {text.states[round.state]}
        {round.terminalSourceId !== undefined && round.state !== 'released' && round.state !== 'terminated' && <> · {text.ended}</>}
      </h4>
      <ol>
        {round.items.map(item => (
          <ActivityRow key={item.recordId} item={item} locale={locale} onCorrect={onCorrect} onOpenOriginal={onOpenOriginal} />
        ))}
      </ol>
      {round.latestProgress && round.latestProgress.length > 0 && (
        <div>
          <strong>{text.progress}</strong>
          <ul>
            {round.latestProgress.map(reading => (
              // One reading per tool call or task; its output sequence moves on, so it is not part of the key.
              <li key={`${reading.toolCallId ?? ''}\n${reading.taskId ?? ''}`}>
                {reading.toolCallId !== undefined && <>{text.call} {reading.toolCallId} · </>}
                {reading.taskId !== undefined && <>{text.task} {reading.taskId} · </>}
                {text.outputSeq} {reading.sourceSequence}
                <FullText text={reading.body} locale={locale} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {round.unavailable.length > 0 && (
        <p>
          {text.unavailable}：
          {round.unavailable.map(gap => unavailableText(gap, locale)).join('、')}
        </p>
      )}
    </section>
  );
}

export function RoundsBody({ view, locale, focusAttemptId, onCorrect, onOpenOriginal, onOlder }: {
  view: RoundsView; locale: Locale; focusAttemptId?: string | undefined;
  onCorrect(target: CorrectionTarget): void; onOpenOriginal(recordId: string): void; onOlder?(): void;
}) {
  const text = words[locale];
  return (
    <section aria-label={text.title}>
      <h3>{text.title}</h3>
      {view.error && <p role="alert">{errorMessage(view.error, locale)}</p>}
      {view.older !== undefined && (
        <p>
          <button type="button" disabled={view.loadingOlder === true} onClick={onOlder}>
            {view.loadingOlder ? text.loading : text.older}
          </button>
        </p>
      )}
      {!view.loaded ? (!view.error && <p>{text.loading}</p>) : view.rounds.length === 0 ? <p>{text.empty}</p> : view.rounds.map(round => (
        <RoundSection
          key={round.round.attemptId} round={round} locale={locale} focused={round.round.attemptId === focusAttemptId}
          onCorrect={onCorrect} onOpenOriginal={onOpenOriginal}
        />
      ))}
    </section>
  );
}

// One request to open a round. Each request has its own number, so opening the same round again scrolls again.
export interface RoundFocus {
  attemptId: string;
  seq: number;
}

// Brings the round to the top and keeps it there while the page is still loading: content above it (owner items, the
// budget) pushing it down, or a page too short at first for it to reach the top. The round growing at its end does
// not move it. Once the owner scrolls, the round is left where the owner put it. Returns the function that stops it.
export function pinRound(element: HTMLElement): () => void {
  // Where this pin last put the round and the page. A scroll event arrives a frame late, after content above may
  // already have pushed the round down, so the owner is told apart by the page position, not the round's.
  let expectedTop = 0;
  let expectedY = 0;
  const align = () => {
    element.scrollIntoView({ block: 'start' });
    expectedTop = element.getBoundingClientRect().top;
    expectedY = window.scrollY;
  };
  const observer = new ResizeObserver(() => {
    if (Math.abs(element.getBoundingClientRect().top - expectedTop) > 1 || expectedTop > 1) align();
  });
  const onScroll = () => {
    if (Math.abs(window.scrollY - expectedY) > 1) stop();
  };
  const stop = () => {
    observer.disconnect();
    window.removeEventListener('scroll', onScroll);
  };
  align();
  observer.observe(document.body);
  window.addEventListener('scroll', onScroll, { passive: true });
  return stop;
}

// The role's rounds while its chat is open. A focused round is brought to the top once it is on screen.
export function Rounds({ api, role, locale, focus, onCorrect, onOpenOriginal }: {
  api: RoundsApi; role: RoleAddress; locale: Locale; focus?: RoundFocus | undefined;
  onCorrect(target: CorrectionTarget): void; onOpenOriginal(recordId: string): void;
}) {
  const { worldId, deviceId, instanceId, roleId } = role;
  const [view, setView] = useState(emptyRounds);
  const session = useRef<RoundsSession>(undefined);
  // The focus request already scrolled to, and the stop of its pin.
  const scrolledFor = useRef<number>(undefined);
  const unpin = useRef(() => {});
  const release = () => {
    unpin.current();
    unpin.current = () => {};
    scrolledFor.current = undefined;
  };

  useEffect(() => {
    release();
    setView(emptyRounds);
    const opened = roundsSession(api, { worldId, deviceId, instanceId, roleId }, setView);
    session.current = opened;
    return () => opened.close();
  }, [api, worldId, deviceId, instanceId, roleId]);

  useEffect(() => release, []);

  useEffect(() => {
    if (focus === undefined) return release();
    if (scrolledFor.current === focus.seq) return;
    const found = [...document.querySelectorAll<HTMLElement>('[data-attempt-id]')]
      .find(element => element.dataset.attemptId === focus.attemptId);
    // A round older than the pages read so far is read by its id, then shown in its place.
    if (!found) {
      // The earlier round no longer holds the page while this one is read.
      unpin.current();
      if (view.loaded) session.current?.open(focus.attemptId, focus.seq);
      return;
    }
    unpin.current();
    scrolledFor.current = focus.seq;
    unpin.current = pinRound(found);
  }, [focus, view]);

  return (
    <RoundsBody
      view={view} locale={locale} focusAttemptId={focus?.attemptId} onCorrect={onCorrect} onOpenOriginal={onOpenOriginal}
      onOlder={() => session.current?.older()}
    />
  );
}
