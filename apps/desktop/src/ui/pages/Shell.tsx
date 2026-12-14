import { memo, type ReactNode } from 'react';
import { FileText, Info, PanelLeftOpen } from 'lucide-react';
import { type DockPanel, type SidebarView, useActions } from '../features/desk/index.js';
import { IconButton, Surface } from '../shared/ui/index.js';
import { Sidebar } from './Sidebar.js';
import styles from './Shell.module.css';

const StableSidebar = memo(Sidebar);

interface Props {
  sidebar: SidebarView;
  /** 当前页：侧栏里对应那一行是选中态 */
  current: 'chat' | 'inbox' | 'org' | 'stats' | 'business';
  /** 页头左侧：标题区。不给就没有页头（对话页：在和谁说话看侧栏选中的那一行，Spec §7） */
  title?: ReactNode;
  /** 页头右侧：本页动作，最多 3 个（LAY-7） */
  actions?: ReactNode;
  /** 右侧停靠栏打开时的内容（派单详情、原话、节点详情……） */
  dock?: ReactNode;
  /** 停靠栏开着的是哪一个（细栏上对应的图标再点一下就关闭） */
  panel?: DockPanel | false;
  /** 盖在整个应用上的弹窗（设置） */
  modal?: ReactNode;
  /**
   * 铺满整个窗口的画布（架构页；老板 2026-12-06：“架构是全页面的”）：从窗口四边铺起，侧栏和页头浮在上面。
   * 内容在看得见的那块里居中（左边让开侧栏、上边让开页头，四周再留 `--layout-canvas-pad`），侧栏收起 / 展开后跟着重新居中；放不下时整块滚，滚到侧栏和页头底下。
   */
  canvas?: ReactNode;
  children?: ReactNode;
}

/** 应用骨架：贴着窗口左边的侧栏（可收起；收起后开关留在红绿灯右边）+ 主区（页头 56，对话页没有 + 页面主体；架构页的画布铺满整个窗口、垫在侧栏和页头底下）+ 右侧停靠栏（常驻细栏，打开时展开详情）。 */
export function Shell({ sidebar, current, title, actions, dock, panel, modal, canvas, children }: Props) {
  const act = useActions();
  const app = [styles['app'], sidebar.collapsed && styles['folded'], canvas !== undefined && styles['over']].filter(Boolean).join(' ');
  return (
    <Surface variant="canvas" className={app}>
      {canvas !== undefined && (
        <Surface variant="none" className={styles['canvas']} frame="canvas">
          {canvas}
        </Surface>
      )}
      {sidebar.collapsed ? (
        <nav className={styles['left']} aria-label="侧栏" data-drag="">
          <IconButton icon={PanelLeftOpen} label="展开侧栏" variant="option" onClick={() => act?.sidebar(true)} />
        </nav>
      ) : (
        <StableSidebar shape={sidebar} current={current} />
      )}
      <main className={styles['main']}>
        {title !== undefined ? (
          <Surface as="header" variant="none" className={styles['head']} frame="page-head" drag>
            <div className={styles['title']}>{title}</div>
            <div className={styles['actions']}>{actions}</div>
          </Surface>
        ) : (
          // 没有页头的页（对话页）：顶上留一条和红绿灯那一行同高的空，拖得动窗口（老板 2026-12-11）
          <div className={styles['band']} data-drag="" />
        )}
        {children !== undefined && <div className={styles['body']}>{children}</div>}
      </main>
      {dock && (
        <Surface as="aside" variant="canvas" edge="left" className={styles['dock']} frame="dock">
          {dock}
        </Surface>
      )}
      {/* 停靠栏细栏是对话页的功能，别的页不放（老板 2026-12-04）；工作现场、浏览器没接上前不放（Spec §3 对象归属：没接上的入口不上屏） */}
      {current === 'chat' && (
        <nav className={styles['rail']} data-ui-frame="dock-rail" aria-label="停靠栏">
          <IconButton icon={FileText} label="任务" onClick={() => act?.dock(panel === 'assignment' ? false : 'assignment')} />
          <IconButton icon={Info} label="概况" onClick={() => act?.dock(panel === 'role' ? false : 'role')} />
        </nav>
      )}
      {modal}
    </Surface>
  );
}
