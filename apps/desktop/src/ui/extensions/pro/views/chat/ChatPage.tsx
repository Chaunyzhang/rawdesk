import { AnimatePresence, motion } from 'motion/react';
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { ArrowDown, CircleSlash, FileText } from 'lucide-react';
import { deliveryHint, roundStatus, startingStatus, useActions, type AskFile, type AskView, type FlowPart, type ReplyView, type AssignmentDetailView, type ChatView, type RolePanelView, type RoundView, type SidebarView } from '../../../../features/desk/index.js';
import { carriesFiles, openAttachment, releasePending, sizeText, takeFiles, usePicture, type PendingFile } from '../../../../shared/api/index.js';
import { useAppearance } from '../../../../shared/appearance/index.js';
import { Copier } from '../../ui/Copier.js';
import { Shell } from '../../shell/Shell.js';
import { start, stop, type Tick } from '../../core/loop.js';
import { Spring } from '../../core/spring.js';
import { Button } from '../../ui/controls.js';
import { Markdown } from '../../ui/Markdown.js';
import { blow as blowing, fade, settle } from '../../ui/springs.js';
import { DecisionCard } from '../cards/DecisionCard.js';
import { Composer } from './Composer.js';
import { AssignmentPanel, RolePanel } from './DockPanels.js';
import { FileChanges, WorkNote, sendOf, type Step } from './WorkNote.js';
import { NoticeBanner } from '../notices/Notices.js';
import { AgentGate, gateOf, harnessOf, isGate } from './AgentGate.js';
import styles from './Chat.module.css';

/** 消息流一次挂多少轮；“更早的 N 轮”点一次再多挂这么多 */
const roundWindow = 20;

/**
 * 气泡下的投递状态，用标准产品用语（UI workflow IX-1：状态写“排队中”“已同步”这类，不写大白话）。
 * 状态由数据层按引擎真实记录算好：开轮那批话和已经交给模型的话不写；inject = 模型动过手以后才插的话，下一步前插进去；
 * failed = 发送回执报错、引擎没收到：红字“未发送”，旁边“重试”（同一条消息原样重发，引擎收过的不会收两遍）；
 * afterRound = 它正忙别的轮，这轮做完再处理；unread = 等它下次开工再给它、它现在又没在忙（多半是群里没 @ 它的话，不叫醒它）；
 * waitStart = 没进任何一轮、它也没在干活；unconfirmed = 没有送达的证据。指到那行字上有说明（数据层的 deliveryHint）。
 * 岗位没连上 Agent 时（AgentGate，这时它一定没在忙）waitStart、afterRound、unread 都写“等待连接”：哪一句都要连上才处理，原因在消息流中间那张卡上。
 */
const deliveries = { inject: '待插入', afterRound: '排队中', unread: '未读', waitStart: '未开始', unconfirmed: '未确认送达', failed: '未发送' } as const;
const waiting = new Set<AskView['delivery']>(['waitStart', 'afterRound', 'unread']);

const ends = { terminated: '已中止', needsReconciliation: '待核对' } as const;

/**
 * 模型这会儿在干什么：前面几个字，后面三个依次起伏的点（老板 2026-12-10：“三个点加载时期没显示状态，比如思考，命令等”）。
 * 字跟着真实状态走（数据层的 roundStatus / startingStatus，和基础版同一套）：思考中、正在运行命令、正在读取文件……、等你批准；不靠计时器。
 * 话一发出去就出；模型正在说话（字一个个出来）时收起，说完、还在这一轮里就又出来。整行是 role=status，字变了读屏会念。
 */
function Thinking({ text }: { text: string }) {
  return (
    <span className={styles['thinking']} role="status">
      <span className={styles['thinkingText']}>{text}</span>
      <span className={styles['dots']} aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

/** 整列跟着内容走的弹簧：临界阻尼（damping = 2√stiffness），快慢和气泡往上落的那一下一样，不冲过头 */
const GLIDE = { stiffness: 320, damping: 36 };
/** 老板发出去一句以后多久里的变化算这一下（毫秒）：三个点、从“排队”挪进对话轮；模型的回复要等几秒，赶不上 */
const SEND_WINDOW = 300;

/** 吹过的气泡：话从“排队”挪进对话轮时会重挂一次，记在这里就不再吹第二遍 */
const blown = new Set<string>();

/**
 * 老板说的话：右边一个比底布亮一档的气泡，右下角收小（说话的方向）；上级岗位发来的多一行名字。
 * 动不动（老板 2026-12-08：“只有我发消息会跳，而且只有切换这个页面进来时有动画”）：
 * 刚发出去的那句（fresh：打开这个对话以后才出现、老板自己说的）照 iMessage 从输入框那边吹出来（springs 的 blow），少动效时只淡入；
 * 打开对话时已经在的随这一页淡入；打开以后别的岗位传来的话直接出现，不动。
 */
/** 话里带的图和文件，在气泡上面：图直接画出来，别的是文件卡片；点开用系统默认程序打开一份只读副本 */
function AskFiles({ files }: { files: AskFile[] }) {
  return (
    <div className={styles['files']}>
      {files.map((f) => (f.picture ? <Picture key={f.key} file={f} /> : <FileCard key={f.key} file={f} />))}
    </div>
  );
}

function Picture({ file }: { file: AskFile }) {
  const src = usePicture(file.local, file.attachment);
  const open = file.attachment;
  // 还没读到、太大或读不出来的图，先当文件卡片
  if (!src) return <FileCard file={file} />;
  return (
    <button type="button" className={styles['picture']} title={file.name} disabled={!open} onClick={() => open && void openAttachment(open)}>
      <img src={src} alt={file.name} />
    </button>
  );
}

function FileCard({ file }: { file: AskFile }) {
  const open = file.attachment;
  return (
    <button type="button" className={styles['fileCard']} title={file.name} disabled={!open} onClick={() => open && void openAttachment(open)}>
      <FileText size={18} strokeWidth={1.8} />
      <span className={styles['fileText']}>
        <span className={styles['fileName']}>{file.name}</span>
        {file.byteLength !== undefined && <span className={styles['fileSize']}>{sizeText(file.byteLength)}</span>}
      </span>
    </button>
  );
}

function Ask({ ask, fresh = false, gated = false }: { ask: AskView; fresh?: boolean; gated?: boolean }) {
  const { reduced } = useAppearance();
  const act = useActions();
  // blow 吹出来；fade 随页面淡入（打开时已经在的，或少动效时老板刚发的）；seen 已经出现过（从“排队”挪进对话轮重挂）或打开以后别的岗位传来的，原地出现、不动
  const [mode] = useState(() => (blown.has(ask.id) || (fresh && ask.side !== 'owner') ? 'seen' : fresh && !reduced ? 'blow' : 'fade'));
  const blow = mode === 'blow';
  useEffect(() => {
    blown.add(ask.id);
  }, [ask.id]);
  const files = ask.files?.length ? <AskFiles files={ask.files} /> : null;
  return (
    <div className={styles['asked']} data-side={ask.side}>
      {ask.from && <span className={styles['from']}>{ask.from}</span>}
      {files && (mode === 'seen' ? files : (
        <motion.div className={styles['filesIn']} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0, transition: settle }}>{files}</motion.div>
      ))}
      {!ask.text ? null : mode === 'seen' ? (
        <div className={styles['bubble']}>{ask.text}</div>
      ) : blow ? (
        <motion.div
          className={styles['bubble']}
          style={{ originX: 1, originY: 1 }}
          initial={{ opacity: 0, y: 36, scaleX: 0.55, scaleY: 0.35, borderBottomRightRadius: 27.9 }}
          animate={{ opacity: 1, y: 0, scaleX: 1, scaleY: 1, borderBottomRightRadius: 9.3, transition: { opacity: fade, y: blowing.rise, scaleY: blowing.tall, scaleX: blowing.wide, borderBottomRightRadius: blowing.tail } }}
        >
          {ask.text}
        </motion.div>
      ) : (
        <motion.div className={styles['bubble']} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0, transition: settle }}>
          {ask.text}
        </motion.div>
      )}
      {ask.delivery && (
        <motion.span
          className={styles['delivery']}
          data-failed={ask.delivery === 'failed' || undefined}
          title={gated ? undefined : deliveryHint[ask.delivery]}
          initial={mode === 'seen' ? false : { opacity: 0 }}
          animate={{ opacity: 1, transition: { ...fade, delay: blow ? 0.25 : 0 } }}
        >
          {gated && waiting.has(ask.delivery) ? '等待连接' : deliveries[ask.delivery]}
          {ask.delivery === 'failed' && <Button onClick={() => act?.resend(ask.id)}>重试</Button>}
        </motion.span>
      )}
    </div>
  );
}

/**
 * 流式出字：收到的先攒着，按帧往外放，每帧至少 1 个字；刚挂上时已经收到的直接显示。
 * 速度朝“约 0.2 秒放完积压”走（每帧最多 8 个字），但每帧只改五分之一：引擎一下推来一大段时慢慢提速，快追上时慢慢减速。
 * 原来每帧直接放积压的 1/6，一推就一帧冲出十几个字再急刹，一冲一顿（2026-12-08 逐帧采样，最多一帧 18 个字）。
 * 说完时同一个位置换成整段，还没放完的接着放完再停，不一下蹦出来（同日采样：说完那一刻还差 85 个字，一下蹦出两行多）。
 * 追上了就停，不常驻；少动效、或者从没在说的（翻到的旧回复），收到多少显示多少。和基础版同一套节奏。
 */
function useReveal(text: string, live: boolean, instant: boolean): string {
  const [shown, setShown] = useState(text.length);
  const [streamed, setStreamed] = useState(live);
  if (live && !streamed) setStreamed(true);
  const on = streamed && !instant;
  const pace = useRef({ speed: 1, carry: 0 });
  useEffect(() => {
    if (!on || shown >= text.length) return;
    const frame = requestAnimationFrame(() => {
      const p = pace.current;
      p.speed += ((text.length - shown) / 12 - p.speed) * 0.2;
      p.carry += Math.min(8, Math.max(1, p.speed));
      const step = Math.floor(p.carry);
      p.carry -= step;
      setShown(Math.min(text.length, shown + step));
    });
    return () => cancelAnimationFrame(frame);
  }, [text, on, shown]);
  return on ? text.slice(0, shown) : text;
}

/**
 * 正在说的那段（放出来的半截，或少动效时整段 draft——draft 本身也常停在半截记号上）最后一行如果只有半截 Markdown 记号（代码块的 ` 或 ``、列表的 - * 1.、标题的 #、引用的 >、分隔的 = -），先不放：
 * 不然 ` 会以字面出现一帧再变成代码块，单独一个 - 还会把上一行变成标题。等这一行有了正文再一起出。
 */
const dangling = /(^|\n)[ \t]*(?:`{1,2}|[-*+=_#>]+|\d+[.)]?)[ \t]*$/;
const settled = (part: string) => part.replace(dangling, '$1');

/**
 * 一段回复，正下方一行“复制”（复制 Markdown 原文）：平时藏着，悬停或键盘进到这段时出现；那一行一直占着，出现时不挤动上下。
 * 夹在两组做的事中间的话（tools = false，“先看一下”“改好了，再跑一遍”这种过程说明）不留这一行，上下和做的事隔得一样（照 Claude 桌面端，老板 2026-12-08）。
 * live = 正在说的那段：一点点出字，没说完不给“复制”（那一行照样占着），带 aria-busy。
 * Markdown 半截照常渲染：代码块没收尾按收好的画（CommonMark 本来如此），列表说到哪画到哪。
 */
function Reply({ md, live, tools = true }: { md: string; live: boolean; tools?: boolean }) {
  const { reduced } = useAppearance();
  const revealed = useReveal(md, live, reduced);
  const going = live || revealed.length < md.length;
  const text = going ? settled(revealed) : md;
  return (
    <div className={styles['reply']} {...(going ? { 'aria-busy': true } : {})}>
      <Markdown keep={!going}>{text}</Markdown>
      {tools && <div className={styles['replyTools']}>{!going && <Copier text={md} label="复制这段回复" />}</div>}
    </div>
  );
}

/** Pro 画的一块：做的事一组（发给别的岗位的话也算一件，见 WorkNote 的 sendOf），或说给老板的一段话 */
type Block = { kind: 'steps'; steps: Step[] } | { kind: 'said'; reply: ReplyView };

/**
 * 一段里按先后排的几块（数据层的 FlowPart，照 Claude 桌面端，老板 2026-12-08：“阶段性地显示上面两个命令，然后又干嘛，再回复一句，下面再几个命令”）：
 * 连着做的事一组，说一段话，再一组……；传话进过程记录，和挨着的事并成同一组
 */
function blocksOf(flow: FlowPart[]): Block[] {
  const out: Block[] = [];
  for (const p of flow) {
    if (p.kind === 'reply' && !p.reply.to) {
      out.push({ kind: 'said', reply: p.reply });
      continue;
    }
    const steps = p.kind === 'work' ? p.work : p.reply.to ? [sendOf({ ...p.reply, to: p.reply.to })] : [];
    const tail = out.at(-1);
    if (tail?.kind === 'steps') tail.steps.push(...steps);
    else out.push({ kind: 'steps', steps: [...steps] });
  }
  return out;
}

function Round({ round, name, opened, status }: { round: RoundView; name: string; opened: ReadonlySet<string>; status: string | undefined }) {
  // 正在说的那段接在“最后一段有做的事或说的话的那段”后面；后面只剩等着插进去的话时，draft 排在它们前面
  const found = round.segments.findLastIndex((p) => p.flow.length > 0);
  const last = found < 0 ? 0 : found;
  return (
    <section className={styles['round']}>
      {/* 按时间分段（数据层的 RoundView.segments，和基础版同一套）：这段的话 → Agent（做的事、说的话按先后交替）；轮里后插的话落在它送进这一轮的那一刻，进轮时不跳 */}
      {round.segments.map((part, k) => {
        // 正在说的那段排在最后、同一个序号：说完时就是同一块换成整段，不重挂、高度不跳
        const blocks = blocksOf(k === last && round.draft !== undefined ? [...part.flow, { kind: 'reply', reply: { id: 'draft', text: round.draft } }] : part.flow);
        // 这轮开着、模型没在说话时，正在做、正在说的那一段最后接一行它在干什么（数据层 roundStatus）
        const thinking = k === last ? status : undefined;
        return (
          <Fragment key={k}>
            {part.asks.map((ask) => (
              <Ask key={ask.id} ask={ask} fresh={!opened.has(ask.id)} />
            ))}
            {(thinking || blocks.length > 0) && (
              <div className={styles['agent']}>
                <div className={styles['agentBody']} aria-label={name}>
                  {/* 正在做的是这轮还开着时最后那一组：后面说了话就算做完，自动收起 */}
                  {blocks.map((b, j) =>
                    b.kind === 'steps' ? (
                      <WorkNote key={j} work={b.steps} {...(round.live && k === last && j === blocks.length - 1 ? { live: true } : {})} />
                    ) : (
                      <Reply key={j} md={b.reply.text} live={b.reply.id === 'draft'} tools={blocks[j + 1]?.kind !== 'steps'} />
                    ),
                  )}
                  {thinking && <Thinking text={thinking} />}
                </div>
              </div>
            )}
          </Fragment>
        );
      })}
      {/* 这一轮改过的文件：轮结束后接在最后（老板 2026-12-08：“最后这个文件的变化不显示”） */}
      {!round.live && round.changes.length > 0 && (
        <div className={styles['agent']}>
          <FileChanges files={round.changes} />
        </div>
      )}
      {round.cards.map((card) => (
        <DecisionCard key={card.id} card={card} />
      ))}
      {round.end && (
        <div className={styles['end']}>
          <CircleSlash size={13} strokeWidth={1.75} aria-hidden />
          {ends[round.end]}
        </div>
      )}
    </section>
  );
}

/**
 * 和一个岗位（或临时 Worker）的对话：按轮排的消息流 + 底部的玻璃输入框。
 * 每轮 = 老板的话 → Agent（做的事、回复）→ 要拍板的卡。没有页头：在和谁说话看侧栏。
 * 消息流在靠近输入框和页顶处淡出；自己往上翻了就不追底，右下出一个“回到底部”。
 */
export function ChatPage({ sidebar, chat, detail, role, focus }: { sidebar: SidebarView; chat: ChatView; detail?: AssignmentDetailView | undefined; role?: RolePanelView | undefined; focus: number }) {
  const { reduced } = useAppearance();
  // 打开这个对话时已经在的话：不算刚发的，不吹（换了岗位重新记）。还没读过时打开的，第一次读回来的那些也算打开时就在（不然整页的气泡一起吹、整列推一下）
  const ids = () => new Set([...chat.rounds.flatMap((r) => r.asks), ...chat.queued].map((a) => a.id));
  const who = chat.roleId ?? chat.role.name;
  const [opened, setOpened] = useState(() => ({ role: who, loading: !!chat.loading, ids: ids() }));
  if (opened.role !== who || (opened.loading && !chat.loading)) setOpened({ role: who, loading: !!chat.loading, ids: ids() });
  // 挂了几屏：点“更早的 N 轮”多挂一屏，视野停在原来那一轮（记住离底多远，挂上去以后照这个距离放回去）
  const [pages, setPages] = useState(1);
  const shown = chat.rounds.slice(-roundWindow * pages);
  const earlier = chat.rounds.length - shown.length;
  const stream = useRef<HTMLDivElement>(null);
  const keep = useRef<number>(undefined);
  // 拖进对话区（消息流或输入框）的文件交给输入框，放进附件托盘
  const intake = useRef<(files: readonly PendingFile[]) => void>(undefined);
  const dragging = (e: DragEvent) => {
    if (!carriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const drop = (e: DragEvent) => {
    const files = takeFiles(e.dataTransfer, 'drop');
    if (!files) return;
    e.preventDefault();
    if (intake.current) intake.current(files);
    else releasePending(files);
  };
  useLayoutEffect(() => {
    const el = stream.current;
    if (el && keep.current !== undefined) el.scrollTop = el.scrollHeight - keep.current;
    keep.current = undefined;
  }, [pages]);
  const more = () => {
    const el = stream.current;
    if (el) keep.current = el.scrollHeight - el.scrollTop;
    setPages(pages + 1);
  };
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  // 岗位没连上 Agent：消息流中间出“未连接”卡（不再在页顶横幅里说同一件事）
  const gate = gateOf(chat, shown.length);
  const cards = chat.asks;
  const content = `${chat.role.name}:${chat.rounds.length}:${chat.rounds.at(-1)?.segments.length}:${chat.rounds.at(-1)?.work.length}:${chat.rounds.at(-1)?.changes.length}:${chat.rounds.at(-1)?.reply.length}:${chat.rounds.at(-1)?.draft?.length}:${chat.queued.length}:${chat.asks.length}`;
  // 贴着底时内容变高、变矮都贴着底，只有老板发出去一句时整列推上去（老板 2026-12-08：“现在有点消息就跳一下，不要这样。只有我发消息会跳”）：
  // 照 iMessage，先贴到底，再把整列垫回原处，用不回弹的弹簧（临界阻尼）收过去；发出去 0.3 秒内跟着出来的（三个点、气泡从“排队”挪进对话轮）并进同一下，不另起一下；
  // 别的时候（回复一行行出来、做的事多一件、别的岗位传话、卡片展开）直接贴底，不动。量的是整列的高，内容不满一屏（从底往上排）时也一样。
  // 2026-12-07 曾经每次变高都推（“发上去之后画面会抖一下”），结果来点什么都跳一下，被否
  const column = useRef<HTMLDivElement>(null);
  const glide = useRef<{ s: Spring; tick: Tick } | null>(null);
  const height = useRef(-1);
  // 老板刚发出去一句的时刻（见上面），没发过是 -Infinity
  const sent = useRef(-Infinity);
  const still = useRef(reduced);
  useLayoutEffect(() => {
    still.current = reduced;
  }, [reduced]);
  // 往下垫着的那段位移：它会撑大可滚高度，贴底、判断“贴着底”时都不算
  const lifted = () => Math.max(0, glide.current?.s.x ?? 0);
  // 只读 ref，挂一次就够
  const follow = useCallback(() => {
    const el = stream.current;
    const col = column.current;
    if (!el || !col) return;
    const h = col.offsetHeight;
    const d = height.current < 0 ? 0 : h - height.current;
    height.current = h;
    const push = performance.now() - sent.current < SEND_WINDOW;
    if (!stick.current) return;
    if (Math.abs(d) >= 1 && !still.current && push) {
      if (!glide.current) {
        const s = new Spring(0, GLIDE.stiffness, GLIDE.damping);
        const tick: Tick = (dt) => {
          for (let i = 0; i < 4; i++) s.step(dt / 4);
          col.style.transform = s.settled ? '' : `translateY(${s.x.toFixed(2)}px)`;
          return !s.settled;
        };
        glide.current = { s, tick };
      }
      glide.current.s.x += d;
      start(glide.current.tick);
    }
    // 贴底按不垫时的高度算（垫着的位移会撑大可滚高度，减回去会有零点几像素的出入，收尾那一下跳 1px），算完再垫上
    col.style.transform = '';
    el.scrollTop = el.scrollHeight - el.clientHeight;
    const y = glide.current?.s.x ?? 0;
    if (y) col.style.transform = `translateY(${y.toFixed(2)}px)`;
  }, []);
  // 老板发出去的话：打开以后才出现、老板自己说的（和气泡吹出来是同一条规矩）；从“排队”挪进对话轮还是同一个 id，不算再发一句。
  // 往上翻着时发出去也回到底部
  const mine = [...chat.rounds.flatMap((r) => r.asks), ...chat.queued].filter((a) => a.side === 'owner' && !opened.ids.has(a.id)).map((a) => a.id);
  const counted = useRef(new Set<string>());
  const mineKey = mine.join('\n');
  useLayoutEffect(() => {
    for (const id of mineKey ? mineKey.split('\n') : []) {
      if (counted.current.has(id)) continue;
      counted.current.add(id);
      sent.current = performance.now();
      stick.current = true;
      setAway(false);
    }
  }, [mineKey]);
  useLayoutEffect(() => follow(), [content, follow]);
  // 宽窄或内容高度变了（开关停靠栏、卡片展开、回复一行行出来）也跟着走，最后一张卡不会压到输入框底下（CSS 版的消息流本来就是从底往上排）
  useEffect(() => {
    const el = stream.current;
    if (!el) return;
    const watch = new ResizeObserver(follow);
    watch.observe(el);
    for (const child of el.children) watch.observe(child);
    const g = glide;
    return () => {
      watch.disconnect();
      if (g.current) stop(g.current.tick);
    };
  }, [follow]);
  const toBottom = () => {
    const el = stream.current;
    if (!el) return;
    stick.current = true;
    // 离得很远时先跳到离底一屏，再平滑滚到底：不论翻了多远，都是一下就到；少动效时直接到
    if (!reduced && el.scrollHeight - el.clientHeight - el.scrollTop > el.clientHeight * 2) el.scrollTop = el.scrollHeight - el.clientHeight * 2;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  };
  return (
    <Shell
      sidebar={sidebar}
      page="chat"
      {...(role ? { dock: <RolePanel view={role} status={chat.role.status} task={detail} />, panel: 'role' as const } : detail ? { dock: <AssignmentPanel detail={detail} />, panel: 'assignment' as const } : {})}
    >
      <div className={styles['chat']} onDragOver={dragging} onDrop={drop}>
        <NoticeBanner reminders={gate ? chat.reminders.filter((r) => !isGate(r)) : chat.reminders} />
        <div
          ref={stream}
          className={styles['stream']}
          onScroll={(e) => {
            const el = e.currentTarget;
            // 垫着的那段位移不算：推的这一会儿也不会把“贴底”误判成“翻上去了”，正在推的时候老板往上翻也认得出
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight - lifted() < 80;
            setAway(!stick.current);
          }}
        >
          <div ref={column} className={styles['column']}>
            {earlier > 0 && (
              <div className={styles['earlier']}>
                <Button size="s" onClick={more}>
                  显示更早的 {earlier} 轮
                </Button>
              </div>
            )}
            {!chat.loading && shown.length === 0 && cards.length === 0 && chat.queued.length === 0 && !gate && (
              <div className={styles['welcome']}>
                <span className={styles['avatar']} data-big aria-hidden />
                <h1>{chat.role.name}</h1>
              </div>
            )}
            {shown.map((round) => (
              <Round key={round.id} round={round} name={chat.role.name} opened={opened.ids} status={roundStatus(round, chat.asks)} />
            ))}
            {chat.queued.length > 0 && (
              <section className={styles['round']}>
                {chat.queued.map((ask) => (
                  <Ask key={ask.id} ask={ask} fresh={!opened.ids.has(ask.id)} gated={!!gate} />
                ))}
                {/* 发出去了、正在为这批话开轮（数据层 starting）：不等轮出来，马上出“思考中”和三个点 */}
                {chat.starting && (
                  <div className={styles['agent']}>
                    <Thinking text={startingStatus} />
                  </div>
                )}
              </section>
            )}
            {gate && <AgentGate kind={gate} chat={chat} harness={harnessOf(sidebar, chat.roleId)} />}
            {cards.length > 0 && (
              <section className={`${styles['round']} ${styles['asks']}`}>
                {cards.map((card) => (
                  <DecisionCard key={card.id} card={card} />
                ))}
              </section>
            )}
          </div>
        </div>
        <AnimatePresence>
          {away && (
            <motion.button
              type="button"
              className={styles['jump']}
              initial={{ opacity: 0, y: 8, x: '-50%' }}
              animate={{ opacity: 1, y: 0, x: '-50%' }}
              exit={{ opacity: 0, y: 8, x: '-50%' }}
              onClick={toBottom}
            >
              <ArrowDown size={13} strokeWidth={2} aria-hidden />
              回到底部
            </motion.button>
          )}
        </AnimatePresence>
        <Composer chat={chat} focus={focus} intakeRef={intake} />
      </div>
    </Shell>
  );
}
