import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Bot, ChevronDown, CircleSlash, GitPullRequest, PackageCheck, Paperclip, Square, X } from 'lucide-react';
import { Material } from '../shared/material/index.js';
import { canPickFiles, pickFiles } from '../shared/api/index.js';
import { useAppearance } from '../shared/appearance/index.js';
import { anchorOf, Button, EmptyState, Field, Icon, IconButton, ListRow, Markdown, Menu, Surface, Tag, Text, TextArea, TypingDots, type AgentStatus, type MenuAnchor } from '../shared/ui/index.js';
import { effortName, efforts, modelsOf, type AskView, type AssignmentDetailView, type ChatView, type RolePanelView, type RoundView, type SidebarView, useActions } from '../features/desk/index.js';
import { RolePanel } from './RolePanel.js';
import { DecisionCard } from './DecisionCard.js';
import { Copier } from './Copier.js';
import { useAssignmentMenu } from './AssignmentMenu.js';
import { Shell } from './Shell.js';
import { WorkStrip } from './WorkStrip.js';
import { RoleReminders } from './Reminders.js';
import styles from './ChatPage.module.css';

/** 消息流一次挂多少轮；“更早的 N 轮”点一次再多挂这么多（第 4 批换成虚拟列表） */
export const roundWindow = 20;

/**
 * 话下面的一行说明（规则在 features/desk/view.ts 的 AskView.delivery）；开轮那句话、已经送到的不写。
 * 用简短的标准产品用语（老板 2026-12-06）：排队中只在真的排队时出——岗位正忙着上一轮。
 */
const deliveries = { inject: '待插入', afterRound: '排队中', waitStart: '未开始', unconfirmed: '未确认送达', failed: '未发送' } as const;

/** 开头的话：老板说的是比底布亮一档的气泡（§7 方案 C）；上级岗位发来的多一行名字 */
function Ask({ ask }: { ask: AskView }) {
  const act = useActions();
  return (
    <div className={styles['asked']}>
      {ask.from && <Text role="caption" tone="tertiary">{ask.from}</Text>}
      <Surface variant="bubble" className={styles['ask']}>
        <Text role="reading">{ask.text}</Text>
      </Surface>
      {/* 发送回执报错：红字“未发送”，旁边“重试”（同一个命令再发一次，引擎收过的不会发两遍） */}
      {ask.delivery === 'failed' ? (
        <span className={styles['failed']}>
          <Text role="caption" tone="danger">{deliveries.failed}</Text>
          <Button variant="ghost" size="xs" onClick={() => act?.resend(ask.id)}>
            重试
          </Button>
        </span>
      ) : (
        ask.delivery && <Text role="caption" tone="tertiary">{deliveries[ask.delivery]}</Text>
      )}
    </div>
  );
}

const ends = { terminated: '已中止', needsReconciliation: '待核对' } as const;

/**
 * 正在说的那段往外放字：收到的先攒着，每帧放出积压的 1/6（至少 1 个字），积压多就追得快，引擎一阵一阵地来也是匀的。
 * 刚挂上时已经收到的直接显示，只有后来的才一点点出；少动效或者不是正在说的，收到多少显示多少。
 */
function useReveal(text: string, on: boolean): string {
  const [shown, setShown] = useState(text.length);
  useEffect(() => {
    if (!on || shown >= text.length) return;
    const frame = requestAnimationFrame(() => setShown((n) => Math.min(text.length, n + Math.max(1, Math.ceil((text.length - n) / 6)))));
    return () => cancelAnimationFrame(frame);
  }, [text, on, shown]);
  return on ? text.slice(0, shown) : text;
}

/**
 * 正在说的那段最后一行只有半截 Markdown 记号（` `` - * + = _ # > 1.）时，这一行先不出，等它有了正文再一起出：
 * 不然那一帧先当普通字显示（单独一行的 - 还会把上一行变成标题），下一帧又变回格式，字数还会回退（Pro 会话逐帧采样发现，2026-12-06）。
 * 第一行也算；说完的整段不处理。
 */
const dangling = /(^|\n)[ \t]*(?:`{1,2}|[-*+=_#>]+|\d+[.)]?)[ \t]*$/;
const settled = (part: string) => part.replace(dangling, '$1');

/**
 * 一段回复。每段悬停时左下角出“复制”（复制 Markdown 原文），那一行一直占着，出现时不挤动上下。
 * 正在说的那段（live）：一点点出字、还没有“复制”（没说完），复制那一行照样占着；说完同一个位置换成整段，高度不跳。
 * Markdown 半截也照常渲染：代码块没收尾时按收好的画（CommonMark 本来就这样），列表说到哪画到哪。
 */
function Reply({ md, live }: { md: string; live: boolean }) {
  const { reduced } = useAppearance();
  const revealed = useReveal(md, live && !reduced);
  const text = live ? settled(revealed) : revealed;
  return (
    <div className={styles['reply']} {...(live ? { 'aria-busy': true } : {})}>
      <Markdown>{text}</Markdown>
      <div className={styles['replyTools']}>{!live && <Copier text={md} label="复制这段回复" />}</div>
    </div>
  );
}

function Round({ round }: { round: RoundView }) {
  // 正在做、正在说的那一段：最后一段有做的事或说的话的；后面只剩等着插进去的话时，模型正说着的还在这一段，插话排在它后面
  const found = round.segments.findLastIndex((p) => p.work.length > 0 || p.reply.length > 0);
  const last = found < 0 ? 0 : found;
  return (
    <section className={styles['round']}>
      {/* 按时间分段（view.ts 的 RoundView.segments）：开轮那批话 → 做的事 → 说的话；轮里后插的话落在它发出那一刻，从它起另起一段，进轮时不跳 */}
      {round.segments.map((part, k) => {
        // 正在说的那段接在最后一段说完的后面、同一个序号：说完时就是同一段换成整段，不重挂
        const said = k === last && round.draft !== undefined ? [...part.reply, round.draft] : part.reply;
        return (
          <Fragment key={k}>
            {part.asks.map((ask) => (
              <Ask key={ask.id} ask={ask} />
            ))}
            {/* 这轮开了、模型还没出声也没动手：“思考中”加三个起伏的点，不然看不出它收下了（老板 2026-12-06）；开始说话（有 draft）就算动了手，点消失 */}
            {k === 0 && round.live && !round.acted && <TypingDots />}
            <WorkStrip work={part.work} {...(round.live && k === last ? { live: true } : {})} />
            {said.map((md, i) => (
              <Reply key={i} md={md} live={k === last && i === part.reply.length} />
            ))}
          </Fragment>
        );
      })}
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

/** 侧栏不标的三种状态，落在输入框的工具行里（Spec §3） */
const notices: Partial<Record<AgentStatus, string>> = {
  attention: '这一轮有一步没确认做成，待核对',
  paused: '已暂停，不再开新的一轮',
  blocked: '在等别的岗位交货或条件满足',
};

/**
 * 输入框旁的模型按钮：写“模型 · 思考强度”，点开往上弹菜单，选了马上存、下一轮起生效
 * （Spec §3 对话 · 切模型；参考 Claude、ChatGPT 网页版、Cursor 都把模型放在发送键旁）。
 */
function ModelButton({ model, roleId }: { model: NonNullable<ChatView['model']>; roleId: string }) {
  const act = useActions();
  const [at, setAt] = useState<MenuAnchor & { up?: boolean }>();
  const list = [...new Set([...(modelsOf[model.harness] ?? []), ...(model.model ? [model.model] : [])])];
  const text = `${model.model || '默认模型'} · ${effortName(model.effort)}`;
  return (
    <>
      <Button variant="ghost" size="sm" aria-haspopup="menu" aria-expanded={!!at} title="换这个岗位下一轮用的模型" onClick={(e) => setAt(at ? undefined : anchorOf(e.currentTarget, true))}>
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
            ...list.map((m) => ({ label: m, checked: m === model.model, onSelect: () => act?.engine({ kind: 'role.model', roleId, model: m }) })),
            'gap',
            { heading: '思考强度' },
            ...efforts.map((e) => ({ label: e.label, checked: e.value === model.effort, onSelect: () => act?.engine({ kind: 'role.model', roleId, effort: e.value }) })),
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
  // “不纠正了”：真引擎还不出纠正，只在这一页把它清掉
  const [dropped, setDropped] = useState<string>();
  const correcting = chat.correcting && chat.correcting !== dropped ? chat.correcting : undefined;
  // 往上翻了：输入框上方出“回到最新”
  const [away, setAway] = useState(false);
  const stream = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const caret = useRef<number>(undefined);
  const stick = useRef(true);
  const stop = running && draft.trim() === '';
  const submit = () => {
    if (stop) return act?.interrupt();
    if (!draft.trim()) return;
    act?.send(draft);
    setDraft('');
    stick.current = true;
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  // 消息流贴底：在底部附近时新内容进来跟着滚；自己往上翻了就不打扰
  const content = `${chat.role.name}:${chat.rounds.length}:${chat.rounds.at(-1)?.segments.length}:${chat.rounds.at(-1)?.work.length}:${chat.rounds.at(-1)?.reply.length}:${chat.rounds.at(-1)?.draft?.length}:${chat.queued.length}:${chat.asks.length}`;
  useLayoutEffect(() => {
    const el = stream.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [content]);
  // 插了文件路径以后，光标放到插进去的那几行后面
  useLayoutEffect(() => {
    const box = composer.current?.querySelector('textarea');
    if (box && caret.current !== undefined) {
      box.focus();
      box.setSelectionRange(caret.current, caret.current);
      caret.current = undefined;
    }
  }, [draft]);
  /** 附件：系统选文件框，选中的每个文件一行“@完整路径”插在光标处（Agent 和窗口在同一台电脑上，按路径读；不上传） */
  const attach = async () => {
    const paths = await pickFiles();
    if (!paths.length) return;
    const box = composer.current?.querySelector('textarea');
    const start = box?.selectionStart ?? draft.length;
    const end = box?.selectionEnd ?? start;
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const lines = `${before && !before.endsWith('\n') ? '\n' : ''}${paths.map((p) => `@${p}`).join('\n')}${after.startsWith('\n') ? '' : '\n'}`;
    caret.current = before.length + lines.length;
    setDraft(before + lines + after);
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
      {...(role ? { dock: <RolePanel view={role} task={detail} />, panel: 'role' as const } : detail ? { dock: <AssignmentDetail detail={detail} />, panel: 'assignment' as const } : {})}
      {...(modal ? { modal } : {})}
    >
      <RoleReminders reminders={chat.reminders} />
      <div
        className={styles['stream']}
        data-ui-frame="stream"
        ref={stream}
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
          {shown.length === 0 && (
            <div className={styles['empty']}>
              <EmptyState icon={Bot} title={`和 ${chat.role.name} 说点什么`} />
            </div>
          )}
          {shown.map((round) => (
            <Round key={round.id} round={round} />
          ))}
          {/* 还没进轮的话紧跟在最后一轮后面、在还开着的事前面：轮开出来就在同一个位置，气泡不跳（开着的事一直压在最后） */}
          {chat.queued.length > 0 && (
            <section className={styles['round']}>
              {chat.queued.map((ask) => (
                <Ask key={ask.id} ask={ask} />
              ))}
              {/* 正在为这批话开轮、轮还没出来：气泡下面就出“思考中”和三个点，不等轮出来 */}
              {chat.starting && <TypingDots />}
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
        </div>
      </div>
      <div className={styles['dockline']} ref={composer}>
        {away && (
          <span className={styles['latest']}>
            <Button variant="floating" size="sm" icon={ArrowDown} onClick={latest}>
              回到最新
            </Button>
          </span>
        )}
        <Field frame="composer">
          <Material name="composer" active={running} />
          <TextArea
            label={running ? '插话' : '说点什么'}
            placeholder={running ? `插话：${chat.role.name} 下一步之前就会看到` : `对 ${chat.role.name} 说`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={keys}
          />
          <div className={styles['tools']}>
            <IconButton
              icon={Paperclip}
              label={canPickFiles() ? '附件：选文件，把路径写进消息' : '附件（浏览器预览里选不了文件）'}
              size="sm"
              disabled={!canPickFiles()}
              onClick={() => void attach()}
            />
            {/* 纠正某个动作时，被纠正的那一项落在工具行里，不另起一行把输入框撑高（LAY-2） */}
            {correcting && (
              <span className={styles['target']}>
                <Tag>{correcting}</Tag>
                <IconButton icon={X} label="不纠正了" size="sm" onClick={() => setDropped(correcting)} />
              </span>
            )}
            {/* 侧栏不标的三种状态也落在这一行：出现时输入框高度不变，不挤消息流（LAY-2） */}
            {!correcting && notices[chat.role.status] && (
              <Text role="caption" tone="secondary" truncate>{notices[chat.role.status]}</Text>
            )}
            <span className={styles['grow']} />
            {chat.model && chat.roleId && <ModelButton model={chat.model} roleId={chat.roleId} />}
            {/* 只有一个键：Agent 在干活、输入框空着时是停止（打断这一轮），有字就是发送（插话） */}
            {stop ? (
              <IconButton icon={Square} label="打断这一轮" variant="primary" size="lg" round onClick={submit} />
            ) : (
              <IconButton icon={ArrowUp} label="发送" variant="primary" size="lg" round onClick={submit} disabled={!draft.trim() && !!act} />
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
        <Text role="heading" truncate>{detail.none ? '派单与交货' : detail.status === 'withdrawn' ? '派单与交货' : detail.claimant || '还没人接'}</Text>
        <span className={styles['grow']} />
        {menu.button}
        <IconButton icon={X} label="关上" size="sm" onClick={() => act?.dock(false)} />
      </div>
      {menu.layer}
      {detail.status === 'withdrawn' && <Text role="caption" tone="tertiary">已撤回</Text>}
      {detail.none && <Text role="body" tone="secondary">这个岗位还没有派过单，也没接过单</Text>}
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
