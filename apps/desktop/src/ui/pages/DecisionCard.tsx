import { Bell, ChevronDown, ChevronUp, ClipboardList, FileWarning, Gauge, GitMerge, KeyRound, MessageCircleQuestion, MessageSquare, Paperclip, Scale, ShieldAlert, ShieldQuestionMark, TriangleAlert, Wallet, type LucideIcon } from 'lucide-react';
import { Copier } from './Copier.js';
import { Button, Icon, IconButton, Markdown, markdownText, Tag, Text, TextArea } from '../shared/ui/index.js';
import { useActions, type CardView } from '../features/desk/index.js';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import styles from './DecisionCard.module.css';

/** Agent 给的快捷回复最多露几个，其余收进“更多”（LAY-7；老板 2026-12-04 定由界面折叠） */
export const replyCapacity = 4;

/**
 * 事情种类：名字（悬停看）、找你做什么（收件箱第二行后半句，照抄 Linear 的“谁 assigned / mentioned you”）、图标（像访达的文件类型图标）。
 * 清单照契约 InboxItem.kind 的 examples（研发 ac617ee，Chaunyzhang/rawdesk#4）；清单外的写“要你看一下”、铃铛，悬停看原名。
 */
const kindTable: Record<string, { name: string; ask: string; icon: LucideIcon }> = {
  approval: { name: '要批准', ask: '请你批准', icon: GitMerge },
  material: { name: '要材料', ask: '问你要材料', icon: Paperclip },
  decision: { name: '要你拿主意', ask: '问你拿主意', icon: Scale },
  question: { name: '有话问你', ask: '有话问你', icon: MessageCircleQuestion },
  'budget.alert': { name: '预算', ask: '提醒你预算', icon: Wallet },
  'execution.ACCOUNT_LOGIN_REQUIRED': { name: '要重新登录', ask: '请你重新登录', icon: KeyRound },
  'execution.accountMissing': { name: '缺 Agent', ask: '说缺一个 Agent', icon: KeyRound },
  'execution.ACCOUNT_QUOTA_EXHAUSTED': { name: 'Agent 额度用完', ask: '说 Agent 额度用完了', icon: Gauge },
  'execution.VENDOR_ERROR': { name: '模型服务出错', ask: '说模型服务出错了', icon: TriangleAlert },
  'execution.formPending': { name: '有张表等你填', ask: '有张表等你填', icon: ClipboardList },
  'execution.invalidReport': { name: '汇报格式不对', ask: '交的汇报格式不对', icon: FileWarning },
  'execution.permissionPending': { name: '请求权限', ask: '请求执行一步操作', icon: ShieldQuestionMark },
  'runtime.failed': { name: '运行出错', ask: '说运行出错了', icon: TriangleAlert },
  'runtime.buildFailed': { name: '构建失败', ask: '说构建失败了', icon: TriangleAlert },
};
const unknownKind = { name: '要你看一下', ask: '找你看一下', icon: Bell };
const kindOf = (kind: string) => kindTable[kind] ?? unknownKind;

/** 事情种类的图标，收件箱行首角标用 */
export const kindIcon = (kind: string): LucideIcon => kindOf(kind).icon;

/** 收件箱第二行：谁 + 找你做什么，例如“网站 Leader 问你要材料” */
export function askOf(card: CardView): string {
  const who = card.business ? `${card.business} ${card.from}` : card.from;
  return `${who} ${kindOf(card.kind).ask}`;
}

/** 收件箱一行最右的时间：多久前来的（条目的更新时间，没有用创建时间；Chaunyzhang/rawdesk#5） */
export function timeOf(card: CardView): string | undefined {
  if (!card.at) return undefined;
  const { ms, now } = card.at;
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  const days = Math.floor(minutes / (24 * 60));
  if (days === 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

const outcomes = {
  approved: '已批准',
  rejected: '已驳回',
  expired: '已过期',
  targetChanged: '目标变了，要重新批',
  requestClosed: 'Agent 撤回了',
} as const;

const results = { confirmed: '已生效', notApplied: '未生效', unknown: '状态未知' } as const;

const left = (minutes: number) => (minutes >= 60 ? `还剩 ${Math.round(minutes / 60)} 小时` : `还剩 ${minutes} 分钟`);

/** 回答前面的编号：批准、驳回、快捷回复、自己回复按顺序排（收起时最多 2 + 4 + 1 = 7 个；“更多”展开后接着编，到 ⑳） */
const marks = Array.from({ length: 20 }, (_, i) => String.fromCharCode(0x2460 + i));

/** 回答一行：左边一列编号（没有编号就空着，字照样对齐），右边是字 */
function Choice({ mark, children }: { mark?: string | undefined; children: ReactNode }) {
  return (
    <span className={styles['choice']}>
      <span className={styles['mark']}>{mark && <Text tone="tertiary">{mark}</Text>}</span>
      <span className={styles['words']}>{children}</span>
    </span>
  );
}

/**
 * 这件事是什么，一句话（接口里 InboxItem 没有标题，Spec §3 接口缺）：
 * 批准类写要批准的对象（合并哪个仓库的哪个 PR 到哪个分支），其他类取正文第一句。
 */
export function subjectOf(card: CardView): string {
  const a = card.approval;
  if (a) {
    if (a.pullRequest === undefined) return `批准 ${a.operation}`;
    const repo = a.repository?.split('/').at(-1) ?? '';
    return `批准合并 ${repo} #${a.pullRequest}${a.targetBranch ? ` 到 ${a.targetBranch}` : ''}`;
  }
  // 取正文第一段的第一句：后面的代码块、列表留在汇报里（请求权限卡第一段是“请求执行 Bash”，命令在下面的代码块）
  const first = card.report.split(/\n\s*\n/).find((p) => p.trim()) ?? card.report;
  const text = markdownText(first);
  return text.split(/[。！？!?\n]/).find((p) => p.trim())?.trim() ?? text;
}

/** 汇报下面居中的展开全文 / 收起全文按钮（老板 2026-12-04：要有看得见的按钮、居中） */
function Toggle({ open, label, onClick }: { open: boolean; label: string; onClick: () => void }) {
  return (
    <div className={styles['toggleRow']}>
      <Button
        variant="ghost"
        size="xs"
        icon={open ? ChevronUp : ChevronDown}
        aria-expanded={open}
        onClick={onClick}
      >
        {label}
      </Button>
    </div>
  );
}

/** 汇报按高度收起：MD 不能按字数截（会截断代码块和表格），先限高，量出放不下才出“展开”；对话里的长传话也用它 */
export function useClamp(content: string) {
  const box = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setOver(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [content]);
  return { box, over };
}

/**
 * 一件要老板出面的事：一张卡就是一个完整对象（IX-1），聊天里和“找老板的事”里是同一张、同一种头行。
 * 四层：头行（种类图标，最右一格还剩多久和入口）→ 批准类要批准的对象 → 汇报 → 回答一列。
 * 回答一个一行、等宽同高、文字左对齐，前面编号 ①②③④，平时没有框，悬停垫浅底：批准、驳回、Agent 给的快捷回复，最后“自己回复”；拍过板的换成结果一行。
 * 卡自己不加框不加底色（§7 方案 C）；找老板的事里它放在右边详情面板里（照抄 Linear 收件箱，老板 2026-12-04）。
 */
/**
 * 卡的入口（老板 2026-12-06 定）：聊天里卡的头行只有“复制汇报”——人就在这个对话里，再摆“去对话”是自己跳自己；
 * 原来的“工作现场”“原话”其实只是打开对话，没接上前不摆。找老板的事的抽屉顶栏（go）多一个“去对话”。
 */
export function CardLinks({ card, go }: { card: CardView; go?: boolean }) {
  const act = useActions();
  return (
    <>
      {go && <IconButton icon={MessageSquare} label="去对话" size="sm" onClick={() => act?.reply(card.roleId)} />}
      <Copier text={card.report} label="复制汇报" />
    </>
  );
}

/**
 * 标题下面写的汇报：标题那一句不再重复。汇报就是那一句（缺账号卡的正文就是“未配置执行账号”）时不写；
 * 第一段就是那一句（请求权限卡的“请求执行 Bash”）时从第二段写起
 */
function reportOf(card: CardView, subject: string): string {
  if (card.approval) return card.report;
  const bare = (md: string) => markdownText(md).trim().replace(/[。！？!?.\s]+$/u, '');
  if (bare(card.report) === subject) return '';
  const [first = '', ...rest] = card.report.split(/\n\s*\n/);
  return bare(first) === subject ? rest.join('\n\n').trim() : card.report;
}

/**
 * detail：抽屉里的详情排法（老板 2026-12-04：“这块也杂，主次不清”）。谁和两个入口在抽屉顶栏，卡里不再写；
 * 标题 17px 粗体写全；批准对象和还剩多久并成标题下一行小字，不再画种类图标和合并图标；汇报不收起。
 */
export function DecisionCard({ card, detail }: { card: CardView; detail?: boolean }) {
  const act = useActions();
  const [unfolded, setUnfolded] = useState(false);
  const [allReplies, setAllReplies] = useState(false);
  const subject = subjectOf(card);
  // 对话里的卡没有标题，正文照原样全写；抽屉里标题写全，正文不再重复标题那一句
  const report = detail ? reportOf(card, subject) : card.report;
  const { box, over } = useClamp(report);
  const a = card.approval;
  const pending = a?.state === 'pending';
  const replies = pending ? (allReplies ? a.options : a.options.slice(0, replyCapacity)) : [];
  const more = pending ? a.options.length - replies.length : 0;
  const own = !a && card.status === 'open' && card.answerable ? (card.options ?? []) : [];
  const answers = [...(a ? ['批准', '驳回'] : []), ...replies, ...own];
  const [body, setBody] = useState('');
  const answer = (i: number, text: string) => {
    if (!a) return act?.engine({ kind: 'item.answer', itemId: card.id, option: text });
    if (i === 0) act?.approve(card.id);
    else if (i === 1) act?.reject(card.id, '');
    else act?.option(card.id, text);
  };
  /** 非批准的事在抽屉里直接写回答（Spec §3 找老板的事 · 抽屉里回答） */
  // Agent 问能不能执行某一步（choiceOnly）：只在卡上选允许或拒绝，不另写回复
  const [writing, setWriting] = useState(false);
  const write = (detail || writing) && !a && card.status === 'open' && card.answerable && !card.choiceOnly;
  /** 能回的才有“自己回复…”；引擎发的提醒（execution.*、runtime.*）回不了，卡底不出“去对话”，一个回答都没有时整排不出 */
  const reply = !!a || (!!card.answerable && !card.choiceOnly);
  const head = detail ? (
    <header className={styles['detailHead']}>
      <Text role="title" as="h2">{subject}</Text>
      {a && (
        <div className={styles['target']}>
          <Text role="secondary" tone="secondary" truncate>
            {a.pullRequest !== undefined ? `${a.repository ?? ''} #${a.pullRequest} → ${a.targetBranch ?? ''}` : a.operation}
          </Text>
          {pending && (
            <span className={styles['fixed']}>
              <Text role="caption" tone="tertiary" numeric>· {left(a.expiresIn)}</Text>
            </span>
          )}
          <span className={styles['grow']} />
          <Tag tone="warning" icon={ShieldAlert}>不可逆</Tag>
        </div>
      )}
    </header>
  ) : (
    <header className={styles['head']}>
      {/* 对话里的卡不写发送人、不写标题（老板 2026-12-09：「我都在这个对话栏里了，就不要显示这个卡片谁发的。标题甚至还和正文重复了。」选「不要标题，直接显示正文」）；
          悬停图标看事情种类 */}
      <span className={styles['fixed']} title={kindOf(card.kind).name}>
        <Icon icon={kindIcon(card.kind)} tone="secondary" />
      </span>
      <span className={styles['grow']} />
      {pending && (
        <span className={styles['fixed']}>
          <Text role="caption" tone="tertiary" numeric>{left(a.expiresIn)}</Text>
        </span>
      )}
      <span className={styles['links']}>
        <CardLinks card={card} />
      </span>
    </header>
  );
  return (
    <article className={styles['card']}>
      {head}
      {a && !detail && (
        <div className={styles['target']}>
          <Icon icon={GitMerge} />
          <Text role="secondary" tone="secondary" truncate>
            {a.pullRequest !== undefined ? `${a.repository ?? ''} #${a.pullRequest} → ${a.targetBranch ?? ''}` : a.operation}
          </Text>
          <span className={styles['grow']} />
          <Tag tone="warning" icon={ShieldAlert}>不可逆</Tag>
        </div>
      )}
      {report && (
        <div className={styles['report']} data-ui-slot="">
          <div ref={box} className={unfolded || detail ? undefined : styles['clamp']} {...(over && !unfolded ? { 'data-over': '' } : {})} data-ui-item="">
            <Markdown>{report}</Markdown>
          </div>
          {!detail && (over || unfolded) && (
            <div data-ui-item="">
              <Toggle open={unfolded} label={unfolded ? '收起全文' : '展开全文'} onClick={() => setUnfolded(!unfolded)} />
            </div>
          )}
        </div>
      )}
      {card.status === 'resolved' && !a ? (
        <div className={styles['outcome']}>
          <Text tone="secondary">{card.outcome ?? '已处理'}</Text>
          {card.withdrawalReason && <Text tone="tertiary">· {card.withdrawalReason}</Text>}
          {card.answer && (detail || !card.answeredByMail) && <Text tone="tertiary" truncate>· {card.answer}</Text>}
        </div>
      ) : a?.deciding ? (
        <div role="status" className={styles['outcome']}>正在提交审批…</div>
      ) : a && !pending ? (
        <div className={styles['outcome']}>
          <Text tone="secondary">{outcomes[a.state as keyof typeof outcomes]}</Text>
          {a.result && <Text tone="tertiary">· {results[a.result]}</Text>}
          {a.reason && <Text tone="tertiary" truncate>· {a.reason}</Text>}
        </div>
      ) : answers.length === 0 && !reply ? null : (
        <div className={styles['answers']} data-ui-slot="">
          {answers.map((text, i) => (
            <span key={i} data-ui-item="">
              <Button block variant="option" title={text} onClick={() => answer(i, text)}>
                <Choice mark={marks[i]}>{text}</Choice>
              </Button>
            </span>
          ))}
          {more > 0 && (
            <span data-ui-item="">
              <Button block variant="option" onClick={() => setAllReplies(true)}>
                <Choice>
                  <Text role="secondary" tone="tertiary">更多 {more} 个</Text>
                </Choice>
              </Button>
            </span>
          )}
          {card.skippable && (
            <span data-ui-item="">
              <Button block variant="option" onClick={() => act?.engine({ kind: 'item.skip', itemId: card.id })}>
                <Choice><Text role="secondary" tone="tertiary">跳过</Text></Choice>
              </Button>
            </span>
          )}
          {write ? (
            <span data-ui-item="" className={styles['write']}>
              <TextArea label="写回答" value={body} rows={3} placeholder="直接写回答，发给它" onChange={(e) => setBody(e.target.value)} />
              <span className={styles['send']}>
                <Button size="sm" onClick={() => card.skippable && !detail ? setWriting(!writing) : act?.reply(card.roleId)}>
                  {detail ? '去对话' : '取消'}
                </Button>
                <Button size="sm" variant="primary" disabled={!body.trim()} onClick={() => act?.engine({ kind: 'item.answer', itemId: card.id, body: body.trim() })}>
                  发送
                </Button>
              </span>
            </span>
          ) : (
            reply && (
              <span data-ui-item="">
                <Button block variant="option" onClick={() => card.skippable && !detail ? setWriting(!writing) : act?.reply(card.roleId)}>
                  <Choice mark={marks[answers.length]}>
                    <Text role="secondary" tone="tertiary">自己回复…</Text>
                  </Choice>
                </Button>
              </span>
            )
          )}
        </div>
      )}
    </article>
  );
}
