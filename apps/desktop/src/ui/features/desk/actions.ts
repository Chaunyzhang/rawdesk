import type { PendingFile } from '../../shared/api/index.js';
import { impactUnavailable } from './worker-impact.js';
import { createContext, useContext, useEffect, useState } from 'react';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import type { Page, SettingsSection } from './route.js';
import type { BusinessTarget, CompanySection, DockPanel, EngineOp, RoleSection } from './ops.js';
import type { StatsRange } from './view.js';

/**
 * 页面上能做的事。可用版（不带 ?case）由 App 接上模拟引擎；检查套件看的静态画面不接，按钮点了没反应。
 * 每个动作对应一个接口操作（见 data/live.ts）；页面只管调，不管数据怎么变。
 */
/** 老板在系统选目录框里选的目录：请求里用的 WorkspaceRef（登记目录 + 下面的相对路径）和给人看的本机路径 */
export interface PickedFolder {
  ref: WorkspaceRef;
  path: string;
}

export interface Actions {
  /** 进某个岗位（或 Worker）的对话；侧栏跟到这个人所在那一层 */
  open(roleId: string): void;
  go(page: Exclude<Page, 'chat'>): void;
  /** 进找老板的事并打开某一件（点通知、通知卡进来） */
  openItem(itemId: string): void;
  inboxTab(tab: 'pending' | 'done'): void;
  /**
   * 开 / 关设置（老板 2026-12-06 按主体分层）：本机设置、公司设置、业务设置、岗位设置同一时间只开一个，开哪个都把另外三个关上，
   * 所以“公司 › 网站 › PM”这种路径点哪一级都能直接跳过去
   */
  settings(section: SettingsSection | undefined): void;
  /** 开 / 关公司设置弹窗 */
  company(section: CompanySection | undefined): void;
  /** 统计页换时间范围 */
  statsRange(range: StatsRange): void;
  /** 开关搜索 / 快速跳转 */
  jump(open: boolean): void;
  /** 右边停靠栏开哪一个，false 关上 */
  dock(panel: DockPanel | false): void;
  /** 开 / 关岗位设置弹窗：默认是当前对话的岗位；给了 roleId 就先进那个人的对话再开（临时 Worker 的“设置沿用 X”、业务成员点进去） */
  roleSettings(section: RoleSection | undefined, roleId?: string): void;
  /** 开 / 关某个业务的业务设置弹窗 */
  business(target: BusinessTarget | undefined): void;
  /** 左边侧栏展开 / 收起 */
  sidebar(open: boolean): void;
  /**
   * 侧栏进某个业务的二级页（老板 2026-12-06），主区同时打开这个业务的业务页（老板 2026-12-08：点业务不再直接进 Leader 的对话）。
   * undefined 回首页：主区开着这个业务里的东西（业务页、业务里某个人的对话）就换成这个业务的业务页，不然主区不动
   */
  enter(businessId: string | undefined): void;
  /** conversation.send：对当前对话说话；Agent 在干活时就是插话。files 是输入框下托盘里的文件，发送时先传给引擎 */
  send(text: string, files?: readonly PendingFile[]): void;
  earlier(): void;
  retryChat(): void;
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
  /**
   * 选一个工作目录（老板 2026-12-06：凡是要选目录的地方都是“显示路径 + 选择目录…”，不用登记目录的下拉）：弹系统选目录框，
   * 选在已登记目录里面的换算成那个目录 + 相对路径（最深的那个登记目录），不在的顺手登记成新目录（relativePath 是 .）；取消是 undefined
   */
  pickFolder(): Promise<PickedFolder | undefined>;
  /** 选本机的一个目录（模板文件夹、账号档案这类，只要路径、不登记）：弹系统选目录框，能看到隐藏目录；取消是 undefined */
  pickPath(): Promise<string | undefined>;
  /** 刷新可用组织模板列表（打开「新建组织…」弹窗时调用） */
  refreshTemplates(): void;
  previewWorkerClose?(roleId: string, signal: AbortSignal): Promise<string>;
  /** 对引擎做一件管理类的事（岗位设置、设置、用量、架构），结果用提示条告诉老板 */
  engine(op: EngineOp): void;
}

export const ActionsContext = createContext<Actions | null>(null);

/** 没接引擎（静态画面）时是 undefined，按钮照样画、点了没反应 */
export const useActions = () => useContext(ActionsContext) ?? undefined;

export function useWorkerClosePreview(roleId: string | undefined) {
  const preview = useActions()?.previewWorkerClose;
  const [result, setResult] = useState<{ roleId: string; text: string }>();
  useEffect(() => {
    if (!roleId || !preview) return;
    const controller = new AbortController();
    setResult(undefined);
    void preview(roleId, controller.signal).catch(() => impactUnavailable).then(text => {
      if (!controller.signal.aborted) setResult({ roleId, text });
    });
    return () => controller.abort();
  }, [preview, roleId]);
  return !preview ? impactUnavailable : result && result.roleId === roleId ? result.text : '正在核对关联单据…';
}
