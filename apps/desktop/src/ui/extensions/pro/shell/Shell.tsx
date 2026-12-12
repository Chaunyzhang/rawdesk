import { AnimatePresence, motion } from 'motion/react';
import type { ReactNode } from 'react';
import { FileText, Info, PanelLeftOpen } from 'lucide-react';
import { useActions, type DockPanel, type SidebarView } from '../../../features/desk/index.js';
import { IconButton } from '../ui/controls.js';
import { sheet } from '../ui/springs.js';
import { Ambient } from './Ambient.js';
import { Sidebar } from './Sidebar.js';
import styles from './Shell.module.css';

interface Props {
  sidebar: SidebarView;
  page: 'chat' | 'inbox' | 'org' | 'stats' | 'business';
  /** 页头标题；不给就没有页头（对话页：在和谁说话看侧栏选中的那一行） */
  title?: ReactNode;
  actions?: ReactNode;
  dock?: ReactNode;
  panel?: DockPanel | false;
  children: ReactNode;
}

/**
 * 壁纸和侧栏常驻：整个 Pro 只挂一份（ProApp 里，页面的下面和上面），换页、换岗位时不重挂
 * （老板 2026-12-07：“左侧栏也是，切换标签页的时候，有时候会闪一下”——原来每页各挂一份，一换页侧栏的玻璃、内核、壁纸画布都重建，空着那一两帧就闪）。
 */
export function Backdrop() {
  return (
    <div className={styles['backdrop']}>
      <Ambient />
    </div>
  );
}

/** 浮在左边的玻璃侧栏；收起时只剩左上角一个展开钮 */
export function SidebarLayer({ sidebar, page }: { sidebar: SidebarView; page: Props['page'] }) {
  const act = useActions();
  return (
    <AnimatePresence initial={false}>
      {sidebar.collapsed ? (
        <motion.div key="unfold" className={styles['unfold']} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          <IconButton icon={PanelLeftOpen} label="展开侧栏" size="m" onClick={() => act?.sidebar(true)} />
        </motion.div>
      ) : (
        <motion.div key="sidebar" initial={{ x: -24, opacity: 0 }} animate={{ x: 0, opacity: 1, transition: sheet }} exit={{ x: -24, opacity: 0, transition: { duration: 0.16 } }}>
          <Sidebar shape={sidebar} page={page} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** 一页的骨架：主区（页头 56 + 页面）+ 右边停靠栏（对话页有细栏）。侧栏和壁纸不在这里，见上面 */
export function Shell({ sidebar, page, title, actions, dock, panel, children }: Props) {
  const act = useActions();
  return (
    <div className={styles['app']} data-folded={!!sidebar.collapsed}>
      <main className={styles['main']}>
        {title !== undefined ? (
          <header className={styles['head']} data-drag="">
            <div className={styles['title']}>
              <h1>{title}</h1>
            </div>
            <div className={styles['actions']}>{actions}</div>
          </header>
        ) : (
          // 没有页头的页（对话页）：顶上留一条和红绿灯那一行同高的空，拖得动窗口（老板 2026-12-11）
          <div className={styles['band']} data-drag="" />
        )}
        <div className={styles['body']}>{children}</div>
      </main>
      <AnimatePresence initial={false}>
        {dock && (
          <motion.aside
            key="dock"
            className={styles['dock']}
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: 'var(--p-dock)', opacity: 1, transition: sheet }}
            exit={{ width: 0, opacity: 0, transition: sheet }}
          >
            {dock}
          </motion.aside>
        )}
      </AnimatePresence>
      {page === 'chat' && (
        <nav className={styles['rail']} data-open={!!dock} aria-label="停靠栏">
          <IconButton icon={FileText} label="任务" size="m" on={panel === 'assignment'} onClick={() => act?.dock(panel === 'assignment' ? false : 'assignment')} />
          <IconButton icon={Info} label="概况" size="m" on={panel === 'role'} onClick={() => act?.dock(panel === 'role' ? false : 'role')} />
        </nav>
      )}
    </div>
  );
}
