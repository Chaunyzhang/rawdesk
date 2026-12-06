import { createContext, useContext } from 'react';
import type { Page, SettingsSection } from './live.js';
import type { BusinessTarget, DockPanel, EngineOp, RoleSection } from './ops.js';
import type { StatsRange } from './view.js';

/**
 * 页面上能做的事。可用版（不带 ?case）由 App 接上模拟引擎；检查套件看的静态画面不接，按钮点了没反应。
 * 每个动作对应一个接口操作（见 data/live.ts）；页面只管调，不管数据怎么变。
 */
export interface Actions {
  /** 进某个岗位（或 Worker）的对话 */
  open(roleId: string): void;
  go(page: Exclude<Page, 'chat'>): void;
  /** 进找老板的事并打开某一件（点通知、通知卡进来） */
  openItem(itemId: string): void;
  inboxTab(tab: 'pending' | 'done'): void;
  settings(section: SettingsSection | undefined): void;
  /** 统计页换时间范围 */
  statsRange(range: StatsRange): void;
  /** 开关搜索 / 快速跳转 */
  jump(open: boolean): void;
  /** 右边停靠栏开哪一个，false 关上 */
  dock(panel: DockPanel | false): void;
  /** 开 / 关当前岗位的岗位设置弹窗 */
  roleSettings(section: RoleSection | undefined): void;
  /** 开 / 关某个业务的业务设置弹窗 */
  business(target: BusinessTarget | undefined): void;
  /** 左边侧栏展开 / 收起 */
  sidebar(open: boolean): void;
  /** conversation.send：对当前对话说话；Agent 在干活时就是插话 */
  send(text: string): void;
  /** 重发一句没发出去的话（气泡下写“未发送”的那句）：同一个 commandId，引擎按重复命令处理，不会发两遍 */
  resend(messageId: string): void;
  /** occupancy.interrupt：打断当前对话这一轮 */
  interrupt(): void;
  approve(itemId: string): void;
  /** 驳回：点一下就驳回，不问理由（老板 2026-12-04 定）；接口要求必填理由，已列为接口缺 */
  reject(itemId: string, reason: string): void;
  /** 回 Agent 给的快捷回复 */
  option(itemId: string, text: string): void;
  /** 自己回复：去发卡岗位的对话，光标进输入框 */
  reply(roleId: string): void;
  /** 对引擎做一件管理类的事（岗位设置、设置、用量、架构），结果用提示条告诉老板 */
  engine(op: EngineOp): void;
}

export const ActionsContext = createContext<Actions | null>(null);

/** 没接引擎（静态画面）时是 undefined，按钮照样画、点了没反应 */
export const useActions = () => useContext(ActionsContext) ?? undefined;
