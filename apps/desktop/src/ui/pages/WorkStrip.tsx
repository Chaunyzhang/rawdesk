import { ArrowUpRight, Bot, Brain, ChevronRight, CircleAlert, FileText, FilePen, FilePlus, Search, SquareTerminal, Send, Timer, Wrench, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { Button, Icon, Markdown, Surface, Text } from '../shared/ui/index.js';
import { blockedWork, useActions, workSummary, type FileChangeView, type SubagentRecord, type WorkKind, type WorkView } from '../features/desk/index.js';
import styles from './WorkStrip.module.css';

/** 一件事的种类 → 图标（种类来自接口的 ActivityDetail.kind，见 data/view.ts） */
const icons: Record<WorkKind, LucideIcon> = {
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
 * Agent 发的内容不加框也不加底色，直接落在底布上（§7 方案 C）。
 * Agent 连着做的一组事（工具调用、命令、读写改文件、子代理、后台任务）：一轮里做事和说话按先后交替，一组一条（view.ts 的 FlowPart，照 Claude 桌面端，老板 2026-12-08）。
 * 标题按种类数（workSummary）：做完是“已读取 2 个文件、运行 1 个命令”，正在做是“正在……”。点标题原地展开 / 收起，箭头跟着转；
 * 过程默认折叠。出错的那件图标变红；还没出结果的那件右边是它的最新进度。
 * 派单那一件右边是这单现在的样子（待领取 / 等待连接 Agent / 进行中 / 已交货 / 已撤回），等待连接 Agent 用提醒色。
 * 派单那一件读到了接单的岗位就能点，点一下打开它的对话（行尾一个斜箭头）；交给子代理那一件有记录就能点，原地展开它的只读记录（老板 2026-12-08）。
 * 接口里没有每件事的时间，这里不显示耗时（Spec §3 接口缺）。
 */
export function WorkStrip({ work, live }: { work: WorkView[]; live?: boolean }) {
  const [open, setOpen] = useState(false);
  if (work.length === 0) return null;
  return (
    <div className={open ? `${styles['strip']} ${styles['open']}` : styles['strip']} data-ui-slot="">
      <div className={styles['head']}>
        <Button variant="ghost" size="sm" icon={ChevronRight} aria-expanded={open} onClick={() => setOpen(!open)}>
          {live ? '正在' : '已'}{workSummary(work)}
        </Button>
      </div>
      {blockedWork(work).map(w => (
        <div key={w.id} role="status"><Text role="caption" tone="warning">{w.text}</Text></div>
      ))}
      {open && (
        <Surface variant="none" className={styles['list']}>
          {work.map((w) => (
            <Item key={w.id} w={w} />
          ))}
        </Surface>
      )}
    </div>
  );
}

function Item({ w }: { w: WorkView }) {
  const act = useActions();
  const [open, setOpen] = useState(false);
  const line = (
    <>
      {w.failed ? <Icon icon={CircleAlert} tone="danger" /> : <Icon icon={icons[w.kind]} />}
      <Text role="secondary" tone="secondary" truncate>{w.text}</Text>
      <span className={styles['grow']} />
      {w.progress && (
        <span className={styles['progress']}>
          <Text role="caption" tone="tertiary" truncate>{w.progress}</Text>
        </span>
      )}
      {w.askStatus && <Text role="caption" tone="tertiary">{w.askStatus}</Text>}
      {w.dispatch && (
        <span className={styles['status']}>
          <Text role="caption" tone={w.dispatch.state === 'waiting' ? 'warning' : 'tertiary'}>{w.dispatch.text}</Text>
        </span>
      )}
    </>
  );
  const to = w.roleId;
  if (to && !w.original)
    return (
      <button type="button" className={`${styles['item']} ${styles['link']}`} data-ui-item="" title="打开对话" onClick={() => act?.open(to)}>
        {line}
        <Icon icon={ArrowUpRight} />
      </button>
    );
  // 思考那一件给了内容：点开原地看（照 Claude 桌面端的 Thought for 8s），和子代理记录一样排
  if (w.thought || w.original)
    return (
      <>
        <button type="button" className={`${styles['item']} ${styles['link']}`} data-ui-item="" aria-expanded={open} onClick={() => setOpen(!open)}>
          {line}
          <span className={styles['chev']}>
            <Icon icon={ChevronRight} />
          </span>
        </button>
        {open && (
          <div className={styles['record']}>
            <div className={styles['said']}>
              {to && <Button variant="ghost" size="sm" icon={ArrowUpRight} onClick={() => act?.open(to)}>打开对话</Button>}
              <Markdown>{w.original ?? w.thought ?? ''}</Markdown>
            </div>
          </div>
        )}
      </>
    );
  if (!w.record)
    return (
      <div className={styles['item']} data-ui-item="" title={w.path}>
        {line}
      </div>
    );
  return (
    <>
      <button type="button" className={`${styles['item']} ${styles['link']}`} data-ui-item="" aria-expanded={open} onClick={() => setOpen(!open)}>
        {line}
        <span className={styles['chev']}>
          <Icon icon={ChevronRight} />
        </span>
      </button>
      {open && <Record record={w.record} />}
    </>
  );
}

/** 子代理的只读记录：先是派它时交代的任务，然后按先后是它做的事（一行一件）和说的话（照正文排版） */
function Record({ record }: { record: SubagentRecord }) {
  return (
    <div className={styles['record']}>
      {record.prompt && <Prompt text={record.prompt} />}
      {record.steps.length === 0 && <Text role="caption" tone="tertiary">还没有记录</Text>}
      {record.steps.map((s) =>
        s.kind === 'speech' ? (
          <div key={s.id} className={styles['said']}>
            <Markdown>{s.text}</Markdown>
          </div>
        ) : (
          <div key={s.id} className={styles['item']}>
            {s.failed ? <Icon icon={CircleAlert} tone="danger" /> : <Icon icon={icons[s.kind]} />}
            <Text role="secondary" tone="secondary" truncate>{s.text}</Text>
          </div>
        ),
      )}
    </div>
  );
}

/** 派子代理时交代的任务：常常很长（整段背景加几问），先只露四行，点“展开全部”看完 */
function Prompt({ text }: { text: string }) {
  const [full, setFull] = useState(false);
  const long = text.length > 240 || text.split('\n').length > 4;
  return (
    <div className={styles['prompt']}>
      <Text role="caption" tone="tertiary">任务</Text>
      <span className={long && !full ? styles['clamp'] : undefined}>
        <Text role="secondary" tone="secondary">{text}</Text>
      </span>
      {long && (
        <span>
          <Button variant="ghost" size="sm" onClick={() => setFull(!full)}>
            {full ? '收起' : '展开全部'}
          </Button>
        </span>
      )}
    </div>
  );
}

/**
 * 这一轮改过的文件（view.ts 的 RoundView.changes，老板 2026-12-08：“最后这个文件的变化不显示”）：轮结束后接在最后一段话下面，照 Claude 桌面端。
 * 标题“改了 N 个文件”，一个文件一行：文件名、所在的文件夹（淡字，太长截掉，指上去是完整路径）、新建的写“新建”、加减几行（加的用完成色、减的用危险色），是 0 的不写；不知道行数的不写
 */
export function FileChanges({ files }: { files: FileChangeView[] }) {
  if (files.length === 0) return null;
  return (
    <Surface variant="outline" className={styles['changes']}>
      <div className={styles['changesHead']}>
        <Icon icon={FilePen} />
        <Text role="secondary" tone="secondary">改了 {files.length} 个文件</Text>
      </div>
      {files.map((f) => (
        <div key={f.path} className={styles['change']} title={f.path}>
          <Text role="secondary">{f.name}</Text>
          <span className={styles['folder']}>
            <Text role="caption" tone="tertiary" truncate>{folderOf(f.path)}</Text>
          </span>
          <span className={styles['grow']} />
          {f.created && <Text role="caption" tone="tertiary">新建</Text>}
          {!!f.added && <span className={styles['added']}>+{f.added}</span>}
          {!!f.removed && <span className={styles['removed']}>−{f.removed}</span>}
        </div>
      ))}
    </Surface>
  );
}

/** 文件所在的文件夹：家目录写成 ~ */
const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, '').replace(/^\/Users\/[^/]+/, '~');
