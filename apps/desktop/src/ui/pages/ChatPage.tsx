import { Fragment, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Bot, ChevronDown, ChevronUp, CircleSlash, GitPullRequest, PackageCheck, Paperclip, Shield, Square, X } from 'lucide-react';
import { Material } from '../shared/material/index.js';
import { canPickFiles, carriesFiles, openAttachment, pickPending, releasePending, sizeText, takeFiles, useAgentModels, usePicture, type PendingFile } from '../shared/api/index.js';
import { useAppearance } from '../shared/appearance/index.js';
import { anchorOf, Attachment, Button, EmptyState, Field, Icon, IconButton, ListRow, Markdown, Menu, PendingAttachment, StatusDot, Surface, Tag, Text, TextArea, TypingDots, type AgentStatus, type MenuAnchor } from '../shared/ui/index.js';
import { deliveryHint, effortName, effortsOf, findModel, modelsOf, roundStatus, startingStatus, type AskFile, type AskView, type AssignmentDetailView, type ChatView, type FlowPart, type ReplyView, type RolePanelView, type RoundView, type SidebarView, useActions } from '../features/desk/index.js';
import { RolePanel } from './RolePanel.js';
import { DecisionCard, useClamp } from './DecisionCard.js';
import { Copier } from './Copier.js';
import { useAssignmentMenu } from './AssignmentMenu.js';
import { Shell } from './Shell.js';
import { FileChanges, WorkStrip } from './WorkStrip.js';
import { RoleReminders } from './Reminders.js';
import styles from './ChatPage.module.css';

/** 消息流一次挂多少轮；“更早的 N 轮”点一次再多挂这么多（第 4 批换成虚拟列表） */
export const roundWindow = 20;

/**
 * 话下面的一行说明（规则在 features/desk/view.ts 的 AskView.delivery）；开轮那句话、已经送到的不写。
 * 用简短的标准产品用语（老板 2026-12-06）：排队中只在真的排队时出——岗位正忙着上一轮；等它下次开工、它又没在忙的写“未读”（2026-12-08）。
 * 指到上面有说明（deliveryHint）。
 */
const deliveries = { inject: '待插入', afterRound: '排队中', unread: '未读', waitStart: '未开始', unconfirmed: '未确认送达', failed: '未发送' } as const;

/**
 * 岗位之间的传话默认收起，只露 3 行（老板 2026-12-10「像这种长气泡，默认折叠，就露个3行就行」）。
 * 照汇报的收起写法：先限高，量出放不下才在气泡底部居中出“展开全文”，点开后换“收起全文”；短的不出按钮。
 * 收起时段落之间不留空（tight），带格式的任务单也实打实露 3 行字。
 */
function Folded({ text }: { text: string }) {
  const { box, over } = useClamp(text);
  const [open, setOpen] = useState(false);
  return (
    <>
      <div ref={box} className={open ? undefined : styles['fold']} {...(over && !open ? { 'data-over': '' } : {})}>
        <Markdown tight={!open}>{text}</Markdown>
      </div>
      {(over || open) && (
        <div className={styles['foldToggle']}>
          <Button variant="ghost" size="xs" icon={open ? ChevronUp : ChevronDown} aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? '收起全文' : '展开全文'}
          </Button>
        </div>
      )}
    </>
  );
}

/**
 * 开头的话：老板说的在右边，比底布深一档的气泡（§7 方案 C）；别的岗位传来的在左边（Agent 那一侧），浅一档的中性灰气泡，上面一行小字写发话岗位（老板 2026-12-06）。
 * 岗位传来的是 Agent 写的，和回复一样按 MD 渲染（老板 2026-12-10「这个气泡里没有MD渲染，得修一下」）；老板自己打的字照原样显示。
 */
function Ask({ ask }: { ask: AskView }) {
  const act = useActions();
  const agent = ask.side === 'agent';
  return (
    <div className={agent ? `${styles['asked']} ${styles['relayed']}` : styles['asked']}>
      {agent && ask.from && <Text role="caption" tone="tertiary">{ask.from}</Text>}
      {ask.files?.length ? <AskFiles files={ask.files} /> : null}
      {ask.text && (
        <Surface variant={agent ? 'relay' : 'bubble'} className={styles['ask']}>
          {agent ? <Folded text={ask.text} /> : <Text role="reading">{ask.text}</Text>}
        </Surface>
      )}
      {/* 发送回执报错：红字“未发送”或插件拒绝原因，旁边“重试”（同一个命令再发一次，引擎收过的不会发两遍） */}
      {ask.delivery === 'failed' ? (
        <span className={styles['failed']}>
          <Text role="caption" tone="danger">{ask.failReason ?? deliveries.failed}</Text>
          <Button variant="ghost" size="xs" onClick={() => act?.resend(ask.id)}>
            重试
          </Button>
        </span>
      ) : (
        ask.delivery && (
          <span title={deliveryHint[ask.delivery]}>
            <Text role="caption" tone="tertiary">{deliveries[ask.delivery]}</Text>
          </span>
        )
      )}
    </div>
  );
}

/** 话里带的图和文件，画在气泡上面：图直接画出来，别的是文件卡片；点开都用系统默认程序打开一份只读副本 */
function AskFiles({ files }: { files: AskFile[] }) {
  return (
    <div className={styles['files']}>
      {files.map((f) => <AskFileItem key={f.key} file={f} />)}
    </div>
  );
}

function AskFileItem({ file }: { file: AskFile }) {
  // 还没读到、太大或读不出来的图，先当文件卡片
  const src = usePicture(file.picture ? file.local : undefined, file.picture ? file.attachment : undefined);
  const open = file.attachment;
  return <Attachment name={file.name} size={sizeText(file.byteLength)} src={src} onOpen={open && (() => void openAttachment(open))} />;
}

/** 传话：岗位调发消息工具发给别的岗位的话（老板 2026-12-06），按它在轮里的位置画在左边，和收到的传话同一种气泡、同样按 MD 渲染、同样默认收起；上面小字“发给 X”，没发出去下面写“未发送”（是 Agent 发的，老板这里不重试） */
function Relay({ reply }: { reply: ReplyView }) {
  return (
    <div className={`${styles['asked']} ${styles['relayed']}`}>
      <Text role="caption" tone="tertiary">发给 {reply.to}</Text>
      <Surface variant="relay" className={styles['ask']}>
        <Folded text={reply.text} />
      </Surface>
      {reply.delivery === 'failed' && <Text role="caption" tone="danger">{deliveries.failed}</Text>}
    </div>
  );
}

const ends = { terminated: '已中止', needsReconciliation: '待核对' } as const;

/**
 * 正在说的那段往外放字：收到的先攒着，按帧往外放，每帧至少 1 个字。
 * 速度朝“约 0.2 秒放完积压”走（目标速度限幅在 [1, 8]），但每帧只改五分之一：引擎一下推来一大段时慢慢提速，快追上时慢慢减速，不会一帧冲出半行再急刹
 * （原来每帧直接放积压的 1/6，逐帧采样最多一帧 18 个字，2026-12-08）。
 * 刚挂上时已经收到的直接显示，只有后来的才一点点出；少动效或者从没在说的（翻到的旧回复），收到多少显示多少。
 * 同槽位换成更短草稿时回缩；高频推送只更新 ref 不反复取消 rAF；切回标准动效不重放旧回复。
 * 说完时同一个位置换成整段，还没放完的接着放完再停，不一下蹦出来（同日采样：说完那一刻还差 85 个字，一下蹦出两行多）。
 */
export function useReveal(text: string, live: boolean, instant: boolean): string {
  const [shown, setShown] = useState(text.length);
  const [streamed, setStreamed] = useState(() => live && !instant);
  const textRef = useRef(text);
  const shownRef = useRef(text.length);
  const pace = useRef({ speed: 1, carry: 0 });
  const frameRef = useRef(0);
  const runningRef = useRef(false);

  if (live && !instant && !streamed) setStreamed(true);
  const on = streamed && !instant;

  const targetShown = !on || shown > text.length ? text.length : shown;
  if (targetShown !== shown) setShown(targetShown);

  const catching = on && targetShown < text.length;

  useLayoutEffect(() => {
    textRef.current = text;
    if (targetShown < shownRef.current || !on) pace.current = { speed: 1, carry: 0 };
    shownRef.current = targetShown;
  }, [text, targetShown, on]);

  useEffect(() => {
    if (catching) return;
    if (runningRef.current) {
      cancelAnimationFrame(frameRef.current);
      runningRef.current = false;
    }
    pace.current = { speed: 1, carry: 0 };
  }, [catching]);

  useEffect(() => {
    if (!catching || runningRef.current) return;
    runningRef.current = true;
    const tick = () => {
      const total = textRef.current.length;
      const cur = Math.min(shownRef.current, total);
      if (cur >= total) {
        runningRef.current = false;
        pace.current = { speed: 1, carry: 0 };
        if (cur !== shownRef.current) {
          shownRef.current = cur;
          setShown(cur);
        }
        return;
      }
      const p = pace.current;
      const target = Math.min(8, Math.max(1, (total - cur) / 12));
      p.speed += (target - p.speed) * 0.2;
      p.carry += Math.min(8, Math.max(1, p.speed));
      const step = Math.floor(p.carry);
      p.carry -= step;
      const next = Math.min(total, cur + Math.max(1, step));
      shownRef.current = next;
      if (next >= total) {
        runningRef.current = false;
        pace.current = { speed: 1, carry: 0 };
        setShown(next);
        return;
      }
      setShown(next);
      frameRef.current = requestAnimationFrame(tick);
    };
    frameRef.current = requestAnimationFrame(tick);
  }, [catching, text.length]);

  useEffect(
    () => () => {
      if (runningRef.current) {
        cancelAnimationFrame(frameRef.current);
        runningRef.current = false;
      }
    },
    [],
  );

  return on ? text.slice(0, targetShown) : text;
}

/**
 * 正在说的那段最后一行只有半截 Markdown 记号（` `` - * + = _ # > 1.）时，这一行先不出，等它有了正文再一起出：
 * 不然那一帧先当普通字显示（单独一行的 - 还会把上一行变成标题），下一帧又变回格式，字数还会回退（逐帧采样发现，2026-12-06）。
 * 第一行也算；说完的整段不处理。
 */
const dangling = /(^|\n)[ \t]*(?:`{1,2}|[-*+=_#>]+|\d+[.)]?)[ \t]*$/;
const settled = (part: string) => part.replace(dangling, '$1');

/**
 * 一段回复。每段悬停时左下角出“复制”（复制 Markdown 原文），那一行一直占着，出现时不挤动上下。
 * 正在说的那段（live）：一点点出字、还没有“复制”（没说完），复制那一行照样占着；说完同一个位置换成整段，高度不跳。
 * Markdown 半截也照常渲染：代码块没收尾时按收好的画（CommonMark 本来就这样），列表说到哪画到哪。
 * 夹在两组做的事中间的话（tools = false，过程说明）不留复制那一行，上下和做的事隔得一样（照 Claude 桌面端，老板 2026-12-08）。
 */
function Reply({ md, live, tools = true }: { md: string; live: boolean; tools?: boolean }) {
  const { reduced } = useAppearance();
  const revealed = useReveal(md, live, reduced);
  const going = live || revealed.length < md.length;
  const text = going ? settled(revealed) : md;
  return (
    <div className={styles['reply']} {...(going ? { 'aria-busy': true } : {})}>
      <Markdown>{text}</Markdown>
      {tools && <div className={styles['replyTools']}>{!going && <Copier text={md} label="复制回复" />}</div>}
    </div>
  );
}

function Round({ round, status }: { round: RoundView; status: string | undefined }) {
  // 正在做、正在说的那一段：最后一段有做的事或说的话的；后面只剩等着插进去的话时，模型正说着的还在这一段，插话排在它后面
  const found = round.segments.findLastIndex((p) => p.flow.length > 0);
  const last = found < 0 ? 0 : found;
  return (
    <section className={styles['round']}>
      {/* 按时间分段（view.ts 的 RoundView.segments）：开轮那批话 → 做的事和说的话；轮里后插的话落在它发出那一刻，从它起另起一段，进轮时不跳 */}
      {round.segments.map((part, k) => {
        // 一段里做事和说话按先后交替（view.ts 的 FlowPart，照 Claude 桌面端，老板 2026-12-08）：连着做的几件事一组，说一段话，再一组……
        // 正在说的那段接在最后、同一个序号：说完时就是同一块换成整段，不重挂
        const flow: FlowPart[] = k === last && round.draft !== undefined ? [...part.flow, { kind: 'reply', reply: { id: 'draft', text: round.draft } }] : part.flow;
        return (
          <Fragment key={k}>
            {part.asks.map((ask) => (
              <Ask key={ask.id} ask={ask} />
            ))}
            {/* 做的事一组一条（正在做的是这轮还开着时最后那一组）；回复是不带气泡的正文；传话（有 to）是左边的气泡 */}
            {flow.map((p, j) =>
              p.kind === 'work' ? (
                <WorkStrip key={j} work={p.work} {...(round.live && k === last && j === flow.length - 1 ? { live: true } : {})} />
              ) : p.reply.to ? (
                <Relay key={j} reply={p.reply} />
              ) : (
                <Reply key={j} md={p.reply.text} live={p.reply.id === 'draft'} tools={flow[j + 1]?.kind !== 'work'} />
              ),
            )}
            {/* 这轮开着、模型没在说话时，最后接一行它在干什么：“思考中”“正在运行命令”“等你批准”+ 三个起伏的点（view.ts 的 roundStatus，老板 2026-12-10）。
                排在正在做、正在说的那一段最后，字一个个出来时收起 */}
            {k === last && status && <TypingDots text={status} />}
          </Fragment>
        );
      })}
      {/* 这一轮改过的文件：轮结束后接在最后（老板 2026-12-08） */}
      {!round.live && <FileChanges files={round.changes} />}
      {round.cards.map((card) => (
        <Surface key={card.id} variant="outline" className={styles['card']}>
          <DecisionCard card={card} />
        </Surface>
      ))}
      {round.end && (
        <div className={styles['end']}>
          <Icon icon={CircleSlash} />
          <Text role="secondary" tone="tertiary">{ends[round.end]}</Text>
        </div>
      )}
    </section>
  );
}

/** 侧栏不标的三种状态，落在输入框的工具行里（Spec §3）：只画状态图形、不写字（老板 2026-12-07），这句话是图形的读屏名 */
const notices: Partial<Record<AgentStatus, string>> = {
  attention: '有操作待核对',
  paused: '已暂停',
  blocked: '等待其他岗位',
};

/**
 * 输入框旁的模型按钮：写“模型 · 思考强度”，点开往上弹菜单，选了马上存、下一轮起生效
 * （Spec §3 对话 · 切模型；参考 Claude、ChatGPT 网页版、Cursor 都把模型放在发送键旁）。
 * 模型表问 Agent 本身（shared/api 的 useAgentModels）：菜单写 Agent 的叫法（Opus 5.5）、右边灰字是精确型号，存精确型号；
 * 思考强度的档位跟着当前模型走。问不到模型表时退回常用别名（老板 2026-12-07：“模型型号都是简要摘要……精确选择的场景”）
 */
function ModelButton({ model, roleId }: { model: NonNullable<ChatView['model']>; roleId: string }) {
  const act = useActions();
  const [at, setAt] = useState<MenuAnchor & { up?: boolean }>();
  const models = useAgentModels(model.harness);
  const listed = models?.length ? models : undefined;
  const current = findModel(listed, model.model);
  const list = listed
    ? listed.map((m) => ({ id: m.id, name: m.name, hint: m.id }))
    : [...new Set([...(modelsOf[model.harness] ?? []), ...(model.model ? [model.model] : [])])].map((m) => ({ id: m, name: m, hint: undefined }));
  const levels = effortsOf(listed ? current?.efforts : undefined);
  const text = `${current?.name ?? (model.model || '默认模型')} · ${effortName(model.effort)}`;
  return (
    <>
      <Button variant="ghost" size="sm" aria-haspopup="menu" aria-expanded={!!at} title="切换模型" onClick={(e) => setAt(at ? undefined : anchorOf(e.currentTarget, true))}>
        <Text role="caption" tone="secondary">{text}</Text>
        <Icon icon={ChevronDown} />
      </Button>
      {at && (
        <Menu
          label="模型"
          anchor={at}
          onClose={() => setAt(undefined)}
          entries={[
            { heading: '模型' },
            ...list.map((m) => ({
              label: m.name,
              checked: current ? m.id === current.id : m.id === model.model,
              onSelect: () => act?.engine({ kind: 'role.model', roleId, model: m.id }),
              ...(m.hint ? { hint: m.hint } : {}),
            })),
            ...(levels.length > 1
              ? [
                  'gap' as const,
                  { heading: '思考强度' },
                  ...levels.map((e) => ({ label: e.label, checked: e.value === (model.effort ?? ''), onSelect: () => act?.engine({ kind: 'role.model', roleId, effort: e.value }) })),
                ]
              : []),
          ]}
        />
      )}
    </>
  );
}

/** 没选模式时那一项：Agent 照原来的设置跑，它要确认的操作 RawDesk 自动同意；不可逆操作照旧要老板批准 */
const autoMode = { mode: '', name: '自动批准', description: 'Agent 要确认的操作自动同意；不可逆操作仍需你批准' };

/**
 * 模型按钮左边的权限模式按钮：盾牌 + 模式名。选的是岗位背后那家 Agent 自己的权限模式（Claude Code 的 Default、Plan……），
 * 和审批规则是两回事。选了会问的模式，Agent 做某一步前停下来问，对话里出一张卡，老板点允许或拒绝。下一轮起生效。
 * 菜单写 Agent 自己的叫法，名字下面一行小字是它的说明
 */
function PermissionButton({ permission, roleId }: { permission: NonNullable<ChatView['permission']>; roleId: string }) {
  const act = useActions();
  const [at, setAt] = useState<MenuAnchor & { up?: boolean }>();
  const current = permission.modes.find((m) => m.mode === permission.current) ?? autoMode;
  return (
    <>
      <Button variant="ghost" size="sm" aria-haspopup="menu" aria-expanded={!!at} title="权限模式" onClick={(e) => setAt(at ? undefined : anchorOf(e.currentTarget, true))}>
        <Icon icon={Shield} />
        <Text role="caption" tone="secondary">{current.name}</Text>
        <Icon icon={ChevronDown} />
      </Button>
      {at && (
        <Menu
          label="权限模式"
          anchor={at}
          onClose={() => setAt(undefined)}
          entries={[
            { heading: '权限模式' },
            ...[autoMode, ...permission.modes].map((m) => ({
              label: m.name,
              checked: m.mode === current.mode,
              onSelect: () => act?.engine({ kind: 'role.permission', roleId, mode: m.mode }),
              ...(m.description ? { description: m.description } : {}),
            })),
          ]}
        />
      )}
    </>
  );
}

/**
 * 和一个岗位（或临时 Worker）的对话。主角 = 按轮排的消息流 + 底部输入框（LAY-8：按时间流动的数据）。
 * 每轮 = 开头那句话 → 这轮做的事（工作现场）→ 回复 → 要拍板的卡。没有页头：在和谁说话看侧栏。输入框在 Agent 干活时就是插话。
 */
/** 消息流离底部多远：流是 column-reverse（贴底），scrollTop 从 0 往上是负数 */
const fromBottom = (el: HTMLElement) => (getComputedStyle(el).flexDirection === 'column-reverse' ? -el.scrollTop : el.scrollHeight - el.clientHeight - el.scrollTop);

export function ChatPage({ sidebar, chat, detail, role, modal, focus = 0 }: { sidebar: SidebarView; chat: ChatView; detail?: AssignmentDetailView; role?: RolePanelView; modal?: ReactNode; focus?: number }) {
  const act = useActions();
  const { reduced } = useAppearance();
  // 挂了几屏：点“更早的 N 轮”多挂一屏；流贴底，往上加内容时视野停在原来那一轮
  const [pages, setPages] = useState(1);
  const shown = chat.rounds.slice(-roundWindow * pages);
  const earlier = chat.rounds.length - shown.length;
  const running = chat.busy;
  const [draft, setDraft] = useState('');
  // 输入框上方等着发的文件（附件托盘）：发送时先传给引擎，消息带着附件发出去
  const [tray, setTray] = useState<PendingFile[]>([]);
  // “不纠正了”：真引擎还不出纠正，只在这一页把它清掉
  const [dropped, setDropped] = useState<string>();
  const correcting = chat.correcting && chat.correcting !== dropped ? chat.correcting : undefined;
  // 往上翻了：输入框上方出“回到最新”
  const [away, setAway] = useState(false);
  const stream = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const stop = running && draft.trim() === '' && !tray.length;
  const openAgent = () => {
    if (chat.roleId) act?.open(chat.roleId);
    act?.roleSettings('agent');
  };
  // 发出去的那一刻：发完输入框清空、岗位开工，同一个键当场变成停止，1 秒内不响应，免得多按一下停掉刚开的这一轮
  // （老板 2026-12-09：「我发出去消息，过一会这个就没了，然后也没有回复」，选「回车不再停止，再加 1 秒保护」）
  const sentAt = useRef(0);
  const submit = () => {
    if (!draft.trim() && !tray.length) return;
    act?.send(draft, tray);
    sentAt.current = Date.now();
    setDraft('');
    setTray([]);
    stick.current = true;
  };
  /** 停止只有点停止键这一条路，回车不停 */
  const halt = () => {
    if (Date.now() - sentAt.current < 1000) return;
    act?.interrupt();
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  // 消息流贴底：在底部附近时新内容进来跟着滚；自己往上翻了就不打扰
  const content = `${chat.role.name}:${chat.rounds.length}:${chat.rounds.at(-1)?.segments.length}:${chat.rounds.at(-1)?.work.length}:${chat.rounds.at(-1)?.changes.length}:${chat.rounds.at(-1)?.reply.length}:${chat.rounds.at(-1)?.draft?.length}:${chat.queued.length}:${chat.asks.length}`;
  useLayoutEffect(() => {
    const el = stream.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [content]);
  /** 文件进托盘（选的、贴的、拖进来的），光标回输入框 */
  const put = (files: readonly PendingFile[]) => {
    if (!files.length) return;
    setTray((t) => [...t, ...files]);
    composer.current?.querySelector('textarea')?.focus();
  };
  const remove = (id: string) => setTray((t) => {
    releasePending(t.filter((f) => f.id === id));
    return t.filter((f) => f.id !== id);
  });
  /** 附件：系统选文件框 */
  const attach = async () => put(await pickPending());
  /** 粘贴、拖进来的文件进托盘（截图这类没有文件的图也是）；不是文件就照常贴文字 */
  const takeIn = (e: { preventDefault(): void }, data: DataTransfer | null, kind: 'paste' | 'drop') => {
    const files = takeFiles(data, kind);
    if (!files) return;
    e.preventDefault();
    put(files);
  };
  /** 拖着文件经过对话区、输入框时接住它，松手就插进输入框 */
  const dragging = (e: DragEvent) => {
    if (!carriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const latest = () => {
    const el = stream.current;
    if (!el) return;
    const reverse = getComputedStyle(el).flexDirection === 'column-reverse';
    // 离得很远时先跳到离底一屏，再平滑滚到底：不论翻了多远，都是一下就到
    if (!reduced && fromBottom(el) > el.clientHeight * 2) el.scrollTop = reverse ? -el.clientHeight : el.scrollHeight - el.clientHeight * 2;
    el.scrollTo({ top: reverse ? 0 : el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  };
  // 换了对话：贴底、清空草稿以外的状态由 key 重置（App 按岗位给 key）
  useEffect(() => {
    if (focus > 0) composer.current?.querySelector('textarea')?.focus();
  }, [focus]);
  return (
    <Shell
      sidebar={sidebar}
      current="chat"
      {...(role ? { dock: <RolePanel view={role} status={chat.role.status} task={detail} />, panel: 'role' as const } : detail ? { dock: <AssignmentDetail detail={detail} />, panel: 'assignment' as const } : {})}
      {...(modal ? { modal } : {})}
    >
      <RoleReminders reminders={chat.reminders} />
      <div
        className={styles['stream']}
        data-ui-frame="stream"
        ref={stream}
        onDragOver={dragging}
        onDrop={(e) => takeIn(e, e.dataTransfer, 'drop')}
        onScroll={(e) => {
          const gap = fromBottom(e.currentTarget);
          stick.current = gap < 80;
          setAway(gap > 200);
        }}
      >
        <div className={styles['column']}>
          {earlier > 0 && (
            <div className={styles['earlier']}>
              <Button variant="ghost" size="sm" onClick={() => setPages(pages + 1)}>更早的 {earlier} 轮</Button>
            </div>
          )}
          {/* 已经有话（没进轮的、找老板的事）时不出空状态 */}
          {shown.length === 0 && chat.queued.length === 0 && chat.asks.length === 0 && chat.agent !== 'missing' && (
            <div className={styles['empty']}>
              <EmptyState icon={Bot} title={`和 ${chat.role.name} 说点什么`} />
            </div>
          )}
          {shown.map((round) => (
            <Round key={round.id} round={round} status={roundStatus(round, chat.asks)} />
          ))}
          {/* 还没进轮的话紧跟在最后一轮后面、在还开着的事前面：轮开出来就在同一个位置，气泡不跳（开着的事一直压在最后） */}
          {chat.queued.length > 0 && (
            <section className={styles['round']}>
              {chat.queued.map((ask) => (
                <Ask key={ask.id} ask={ask} />
              ))}
              {/* 正在为这批话开轮、轮还没出来：气泡下面就出“思考中”和三个起伏的点，不等轮出来 */}
              {chat.starting && <TypingDots text={startingStatus} />}
            </section>
          )}
          {chat.asks.length > 0 && (
            <section className={styles['round']}>
              {chat.asks.map((card) => (
                <Surface key={card.id} variant="outline" className={styles['card']}>
                  <DecisionCard card={card} />
                </Surface>
              ))}
            </section>
          )}
          {chat.agent === 'missing' && (
            <div className={styles['empty']}>
              <Surface variant="panel" className={styles['unconnected']}>
                <Icon icon={Bot} size="md" />
                <Text role="title" as="p">未连接 Agent</Text>
                <Button variant="primary" onClick={openAgent}>
                  连接…
                </Button>
              </Surface>
            </div>
          )}
        </div>
      </div>
      <div className={styles['dockline']} ref={composer} onDragOver={dragging} onDrop={(e) => takeIn(e, e.dataTransfer, 'drop')}>
        {away && (
          <span className={styles['latest']}>
            <Button variant="floating" size="sm" icon={ArrowDown} onClick={latest}>
              回到最新
            </Button>
          </span>
        )}
        <Field frame="composer">
          <Material name="composer" active={running} />
          {tray.length > 0 && (
            <div className={styles['tray']}>
              {tray.map((f) => <PendingAttachment key={f.id} name={f.name} src={f.local} onRemove={() => remove(f.id)} />)}
            </div>
          )}
          <TextArea
            label={running ? '插话' : '消息'}
            placeholder={running ? `插话给 ${chat.role.name}` : `发消息给 ${chat.role.name}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={keys}
            onPaste={(e) => takeIn(e, e.clipboardData, 'paste')}
          />
          <div className={styles['tools']}>
            <IconButton
              icon={Paperclip}
              label={canPickFiles() ? '添加附件' : '添加附件（预览中不可用）'}
              size="sm"
              disabled={!canPickFiles()}
              onClick={() => void attach()}
            />
            {/* 纠正某个动作时，被纠正的那一项落在工具行里，不另起一行把输入框撑高（LAY-2） */}
            {correcting && (
              <span className={styles['target']}>
                <Tag>{correcting}</Tag>
                <IconButton icon={X} label="取消纠正" size="sm" onClick={() => setDropped(correcting)} />
              </span>
            )}
            {/* 侧栏不标的三种状态也落在这一行，只画图形：出现时输入框高度不变，不挤消息流（LAY-2） */}
            {!correcting && notices[chat.role.status] && (
              <span className={styles['notice']}>
                <StatusDot status={chat.role.status} label={notices[chat.role.status]} />
              </span>
            )}
            <span className={styles['grow']} />
            {chat.permission && chat.roleId && <PermissionButton permission={chat.permission} roleId={chat.roleId} />}
            {chat.model && chat.roleId ? (
              <ModelButton model={chat.model} roleId={chat.roleId} />
            ) : (
              chat.agent === 'missing' && (
                <Button variant="ghost" size="sm" onClick={openAgent}>
                  <Text role="caption" tone="secondary">暂无 Agent</Text>
                </Button>
              )
            )}
            {/* 只有一个键：Agent 在干活、输入框空着时是停止（打断这一轮，只能点，回车不停），有字就是发送（插话） */}
            {stop ? (
              <IconButton icon={Square} label="停止" variant="primary" size="lg" round onClick={halt} />
            ) : (
              <IconButton icon={ArrowUp} label="发送" variant="primary" size="lg" round onClick={submit} disabled={!draft.trim() && !tray.length && !!act} />
            )}
          </div>
        </Field>
      </div>
    </Shell>
  );
}

/** 停靠栏里的派单详情：谁接的 → 派了什么 → 交了几次货（每次带它报的 PR 或 commit）。接口没有时间，这里不显示（Spec §3 接口缺） */
function AssignmentDetail({ detail }: { detail: AssignmentDetailView }) {
  const act = useActions();
  const menu = useAssignmentMenu(detail);
  return (
    <div className={styles['detail']}>
      <div className={styles['detailHead']}>
        <Text role="heading" truncate>{detail.none || detail.status === 'withdrawn' ? '任务' : detail.claimant || '待认领'}</Text>
        <span className={styles['grow']} />
        {menu.button}
        <IconButton icon={X} label="关闭" size="sm" onClick={() => act?.dock(false)} />
      </div>
      {menu.layer}
      {detail.status === 'withdrawn' && <Text role="caption" tone="tertiary">已撤回</Text>}
      {detail.none && <Text role="body" tone="secondary">暂无任务</Text>}
      {!detail.none && <Text role="body" tone="secondary">{detail.brief}</Text>}
      {!detail.none && <Text role="caption" tone="tertiary">交货 {detail.deliveries.length} 次</Text>}
      <div>
        {detail.deliveries.map((d) => (
          <ListRow
            key={d.id}
            leading={<Icon icon={d.pullRequest !== undefined ? GitPullRequest : PackageCheck} />}
            trailing={<Text role="caption" tone="tertiary" numeric>{d.pullRequest !== undefined ? `#${d.pullRequest}` : d.commit}</Text>}
          >
            <Text truncate tone="primary">{d.text}</Text>
          </ListRow>
        ))}
      </div>
    </div>
  );
}
