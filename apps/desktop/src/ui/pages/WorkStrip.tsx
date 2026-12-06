import { Bot, ChevronRight, CircleAlert, FilePen, Search, SquareTerminal, Timer, Wrench, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { Button, Icon, Surface, Text } from '../shared/ui/index.js';
import type { WorkKind, WorkView } from '../features/desk/index.js';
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
            <div key={w.id} className={styles['item']} data-ui-item="">
              {w.failed ? <Icon icon={CircleAlert} tone="danger" /> : <Icon icon={icons[w.kind]} />}
              <Text role="secondary" tone="secondary" truncate>{w.text}</Text>
              <span className={styles['grow']} />
              {w.progress && (
                <span className={styles['progress']}>
                  <Text role="caption" tone="tertiary" truncate>{w.progress}</Text>
                </span>
              )}
            </div>
          ))}
        </Surface>
      )}
    </div>
  );
}
