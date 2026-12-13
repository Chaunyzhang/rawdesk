import type { StatsRange } from './view.js';
import type { BusinessTarget, CompanySection, DockPanel, RoleSection } from './ops.js';

/** business 是业务页（老板 2026-12-08）：点侧栏的业务进来，看的是 Route.node 那个业务 */
export type Page = 'chat' | 'inbox' | 'org' | 'stats' | 'business';
export type InboxTab = 'pending' | 'done';
/** 本机设置（“设置”窗口，⌘,）的分区：换一个世界还在的（老板 2026-12-06）。agents 是 Agent 登录（原“账号”），files 是文件访问（原本机的“工作目录”），templates 是模板 */
export type SettingsSection = 'general' | 'appearance' | 'notifications' | 'agents' | 'files' | 'templates' | 'versions';

export interface Route {
  page: Page;
  /** 对话页：在和哪个岗位说话 */
  roleId: string;
  inboxTab: InboxTab;
  /** 本机设置开着哪个分区 */
  settings?: SettingsSection | undefined;
  /** 公司设置开着哪个分区 */
  company?: CompanySection | undefined;
  /** 岗位设置弹窗开着哪个分区（岗位是 roleId 那个） */
  roleSettings?: RoleSection | undefined;
  /** 业务设置弹窗开着哪个业务、哪个分区 */
  business?: BusinessTarget | undefined;
  /** 右边停靠栏开着哪一个（任务、岗位概况），false 是关着 */
  dock: DockPanel | false;
  /** 左边侧栏展开着没有（先不跨重启保存） */
  sidebar: boolean;
  /** 侧栏在哪一层（老板 2026-12-06：首页 + 业务二级页）：undefined 是首页，否则是业务 id；打开一个人时跟到他那一层（见 levels.ts） */
  level?: string | undefined;
  /** 业务页（page = business）看的是哪个业务。和 level 分开：从业务里返回首页时主区还是这个业务的业务页 */
  node?: string | undefined;
  /** 每次要把光标放进输入框时加一（“自己回复”） */
  focus: number;
  /** 找老板的事一打开就选中的那件（点通知进来的） */
  item?: string | undefined;
  /** 统计页看哪段时间；空 = 7 天 */
  statsRange?: StatsRange | undefined;
  /** 搜索 / 快速跳转开着（侧栏搜索钮、⌘K） */
  jump?: boolean | undefined;
}
