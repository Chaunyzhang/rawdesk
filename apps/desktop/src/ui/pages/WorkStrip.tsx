import { ArrowUpRight, Bot, ChevronRight, CircleAlert, FilePen, Search, SquareTerminal, Timer, Wrench, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { Button, Icon, Markdown, Surface, Text } from '../shared/ui/index.js';
import { useActions, type SubagentRecord, type WorkKind, type WorkView } from '../features/desk/index.js';
import styles from './WorkStrip.module.css';

/** 一件事的种类 → 图标（种类来自接口的 ActivityDetail.kind，见 data/view.ts） */
const icons: Record<WorkKind, LucideIcon> = {
  command: SquareTerminal,
  file: FilePen,
  search: Search,
  subagent: Bot,
  task: Timer,
  tool: Wrench,
};

/**
 * Agent 发的内容不加框也不加底色，直接落在底布上（§7 方案 C）。
 * 一轮里 Agent 做的每件事（工具调用、命令、改文件、子代理、后台任务）。点“做了 N 件事”原地展开 / 收起，箭头跟着转；
 * 正在做的那轮默认展开，做完的默认收起只剩一行（老板 2026-12-04）。出错的那件图标变红；还没出结果的那件右边是它的最新进度。
 * 派单那一件右边是这单现在的样子（待领取 / 等待连接 Agent / 进行中 / 已交货 / 已撤回），等待连接 Agent 用提醒色。
 * 派单那一件读到了接单的岗位就能点，点一下打开它的对话（行尾一个斜箭头）；交给子代理那一件有记录就能点，原地展开它的只读记录（老板 2026-12-08）。
 * 接口里没有每件事的时间，这里不显示耗时（Spec §3 接口缺）。
 */
export function WorkStrip({ work, live }: { work: WorkView[]; live?: boolean }) {
  const [open, setOpen] = useState(live === true);
  if (work.length === 0) return null;
  return (
    <div className={open ? `${styles['strip']} ${styles['open']}` : styles['strip']} data-ui-slot="">
      <div className={styles['head']}>
        <Button variant="ghost" size="sm" icon={ChevronRight} aria-expanded={open} onClick={() => setOpen(!open)}>
          {live ? '正在做' : '做了'} {work.length} 件事
        </Button>
      </div>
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
      {w.dispatch && (
        <span className={styles['status']}>
          <Text role="caption" tone={w.dispatch.state === 'waiting' ? 'warning' : 'tertiary'}>{w.dispatch.text}</Text>
        </span>
      )}
    </>
  );
  const to = w.roleId;
  if (to)
    return (
      <button type="button" className={`${styles['item']} ${styles['link']}`} data-ui-item="" title="打开对话" onClick={() => act?.open(to)}>
        {line}
        <Icon icon={ArrowUpRight} />
      </button>
    );
  if (!w.record)
    return (
      <div className={styles['item']} data-ui-item="">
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
