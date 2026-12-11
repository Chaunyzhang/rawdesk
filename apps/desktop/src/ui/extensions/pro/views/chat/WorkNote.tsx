import { motion } from 'motion/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, Bot, Brain, ChevronRight, CircleAlert, FilePen, FilePlus, FileText, LoaderCircle, Search, Send, SquareTerminal, Timer, Wrench, type LucideIcon } from 'lucide-react';
import { useActions, workSummary, type FileChangeView, type ReplyView, type SubagentRecord, type WorkKind, type WorkView } from '../../../../features/desk/index.js';
import { Markdown } from '../../ui/Markdown.js';
import { fade, settle } from '../../ui/springs.js';
import styles from './Chat.module.css';

/** 过程记录里的一项：数据层的“做的事”，加上发给别的岗位的话（send） */
export type Step = Omit<WorkView, 'kind'> & { kind: WorkKind | 'send' };

const icons: Record<Step['kind'], LucideIcon> = {
  send: Send,
  command: SquareTerminal,
  read: FileText,
  write: FilePlus,
  file: FilePen,
  search: Search,
  subagent: Bot,
  task: Timer,
  tool: Wrench,
  think: Brain,
};

/**
 * 发给别的岗位的话（数据层的传话，conversation.send）在发话这边只是它做的一件事（老板 2026-12-07：“这个你好只会在 leader 那边显示，因为是发出去的”）：
 * 进过程记录，一行“发消息给 X”，正文不重复（在收的那边画成气泡）；没发出去这一行标红，和别的出错一样
 */
export const sendOf = (r: ReplyView & { to: string }): Step => ({ id: r.id, kind: 'send', text: `发消息给 ${r.to}`, failed: r.delivery === 'failed' });

/**
 * Agent 连着做的一组事：一条可以收起的过程记录，不是卡片（照 UI 实验的 dispatch）。一轮里做事和说话按先后交替，一组一条（老板 2026-12-08，照 Claude 桌面端）。
 * 标题按种类数（数据层的 workSummary），折叠箭头跟在字后面：做完是“已运行 2 个命令 ›”“已读取 1 个文件、写入 1 个文件 ›”，正在做是“正在……”。
 * 正在做的时候展开、标题是一道慢慢扫过的微光；做完（后面说了话或这轮结束）自动收起成一行（老板点过就按老板的）。出错的那件图标变红；还没结果的那件右边是最新进度。
 * 派单那一件右边是这单现在的样子（待领取 / 等待连接 Agent / 进行中 / 已交货 / 已撤回）：等待连接 Agent 用提醒色，已交货用完成色，别的是淡字。
 * 能点的两种（老板 2026-12-08）：派单那一件读到了接单的岗位，点一下打开它的对话（行尾斜箭头）；交给子代理那一件有记录，点开原地展开它的只读记录（行尾箭头转下来）。
 * 顺（老板 2026-12-08：“执行操作那块感觉不太丝滑”）：列表的高一直跟着里面走，多一件、展开、收起都用临界阻尼的弹簧（settle，不冲过头）长过去，
 * 下面的回复跟着平平地挪，不一格一格跳；新的一件淡进来。收起以后不挂列表，几十轮也不多占。
 */
export function WorkNote({ work, live }: { work: Step[]; live?: boolean }) {
  const [chosen, setChosen] = useState<boolean>();
  const open = chosen ?? live === true;
  // 收起的动画放完才卸掉列表
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const measure = () => setHeight(el.offsetHeight);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [mounted]);
  if (work.length === 0) return null;
  const failed = work.filter((w) => w.failed).length;
  return (
    <div className={styles['work']} data-open={open || undefined}>
      <button type="button" className={styles['workHead']} aria-expanded={open} onClick={() => setChosen(!open)}>
        <span className={live ? styles['shimmer'] : undefined}>
          {live ? '正在' : '已'}
          {workSummary(work)}
        </span>
        {failed > 0 && <span className={styles['workFailed']}>{failed} 项失败</span>}
        {/* 正在做也用折叠箭头（老板 2026-12-08：前面那个蓝点“太丑了”）；在做靠标题的微光看出来。箭头在字后面，照 Claude 桌面端 */}
        <span className={styles['workIcon']}>
          <ChevronRight size={14} strokeWidth={2} className={styles['chev']} />
        </span>
      </button>
      <motion.div
        className={styles['workClip']}
        initial={false}
        animate={{ height: open ? height : 0, opacity: open ? 1 : 0 }}
        transition={{ height: settle, opacity: fade }}
        onAnimationComplete={() => {
          if (!open) setMounted(false);
        }}
      >
        {mounted && (
          <div ref={inner} className={styles['workInner']}>
            <ul className={styles['workList']}>
              {work.map((w) => (
                <Item key={w.id} w={w} />
              ))}
            </ul>
          </div>
        )}
      </motion.div>
    </div>
  );
}

function Item({ w }: { w: Step }) {
  const act = useActions();
  const [open, setOpen] = useState(false);
  const line = (
    <>
      <StepIcon kind={w.kind} failed={w.failed} />
      <span className={styles['workText']}>{w.text}</span>
      {w.progress && (
        <span className={styles['workProgress']}>
          <LoaderCircle size={11} strokeWidth={2} className={styles['spin']} aria-hidden />
          {w.progress}
        </span>
      )}
      {w.dispatch && (
        <span className={styles['workStatus']} data-state={w.dispatch.state}>
          {w.dispatch.text}
        </span>
      )}
    </>
  );
  const to = w.roleId;
  if (to)
    return (
      <li className={styles['workItem']} data-failed={w.failed || undefined}>
        <button type="button" className={styles['workLink']} title="打开对话" onClick={() => act?.open(to)}>
          {line}
          <ArrowUpRight size={13} strokeWidth={1.75} className={styles['workGo']} aria-hidden />
        </button>
      </li>
    );
  // 思考那一件给了内容：点开原地看（照 Claude 桌面端的 Thought for 8s），和子代理记录一样排
  if (w.thought)
    return (
      <>
        <li className={styles['workItem']}>
          <button type="button" className={styles['workLink']} aria-expanded={open} onClick={() => setOpen(!open)}>
            {line}
            <ChevronRight size={13} strokeWidth={1.75} className={styles['workGo']} aria-hidden />
          </button>
        </li>
        {open && (
          <li className={styles['workRecord']}>
            <div className={styles['workSaid']}>
              <Markdown>{w.thought}</Markdown>
            </div>
          </li>
        )}
      </>
    );
  if (!w.record)
    return (
      <li className={styles['workItem']} data-failed={w.failed || undefined} title={w.path}>
        {line}
      </li>
    );
  return (
    <>
      <li className={styles['workItem']} data-failed={w.failed || undefined}>
        <button type="button" className={styles['workLink']} aria-expanded={open} onClick={() => setOpen(!open)}>
          {line}
          <ChevronRight size={13} strokeWidth={1.75} className={styles['workGo']} aria-hidden />
        </button>
      </li>
      {open && <Record record={w.record} />}
    </>
  );
}

/** 子代理的只读记录：先是派它时交代的任务，然后按先后是它做的事（一行一件）和说的话（照回复排版，字小一号） */
function Record({ record }: { record: SubagentRecord }) {
  return (
    <li className={styles['workRecord']}>
      {record.prompt && <Prompt text={record.prompt} />}
      {record.steps.length === 0 && <div className={styles['workLabel']}>还没有记录</div>}
      {record.steps.map((s) =>
        s.kind === 'speech' ? (
          <div key={s.id} className={styles['workSaid']}>
            <Markdown>{s.text}</Markdown>
          </div>
        ) : (
          <div key={s.id} className={styles['workItem']} data-failed={s.failed || undefined}>
            <StepIcon kind={s.kind} failed={s.failed} />
            <span className={styles['workText']}>{s.text}</span>
          </div>
        ),
      )}
    </li>
  );
}

function StepIcon({ kind, failed }: { kind: Step['kind']; failed: boolean }) {
  const I = failed ? CircleAlert : icons[kind];
  return <I size={13} strokeWidth={1.75} aria-hidden />;
}

/** 派子代理时交代的任务：常常很长（整段背景加几问），先只露四行，点“展开全部”看完 */
function Prompt({ text }: { text: string }) {
  const [full, setFull] = useState(false);
  const long = text.length > 240 || text.split('\n').length > 4;
  return (
    <div className={styles['workPrompt']}>
      <span className={styles['workLabel']}>任务</span>
      <span className={long && !full ? styles['workClamp'] : undefined}>{text}</span>
      {long && (
        <button type="button" className={styles['workMore']} onClick={() => setFull(!full)}>
          {full ? '收起' : '展开全部'}
        </button>
      )}
    </div>
  );
}

/**
 * 这一轮改过的文件（数据层的 RoundView.changes，老板 2026-12-08：“最后这个文件的变化不显示”）：轮结束后接在最后一段话下面，照 Claude 桌面端。
 * 细边框的一块：标题“改了 N 个文件”，一个文件一行：文件名、所在文件夹（淡字，太长截掉，指上去是完整路径）、新建的写“新建”、加几行（完成色）减几行（危险色），是 0 的不写；不知道行数的不写
 */
export function FileChanges({ files }: { files: FileChangeView[] }) {
  return (
    <div className={styles['changes']}>
      <div className={styles['changesHead']}>
        <FilePen size={13} strokeWidth={1.75} aria-hidden />
        改了 {files.length} 个文件
      </div>
      <ul className={styles['changesList']}>
        {files.map((f) => (
          <li key={f.path} className={styles['change']} title={f.path}>
            <span className={styles['changeName']}>{f.name}</span>
            <span className={styles['changeFolder']}>{folderOf(f.path)}</span>
            {f.created && <span className={styles['changeNew']}>新建</span>}
            {!!f.added && <span className={styles['added']}>+{f.added}</span>}
            {!!f.removed && <span className={styles['removed']}>−{f.removed}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 文件所在的文件夹：家目录写成 ~ */
const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, '').replace(/^\/Users\/[^/]+/, '~');
