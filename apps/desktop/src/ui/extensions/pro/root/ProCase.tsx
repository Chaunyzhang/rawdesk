import '../theme/theme.css';
import { MotionConfig } from 'motion/react';
import { useState, type ReactNode } from 'react';
import {
  amounts,
  assignmentView,
  buildSampleOrgCharts,
  businessSettingsView,
  chatView,
  companySettingsView,
  emptyManage,
  inboxView,
  orgView,
  samplePlugins,
  sampleTemplates,
  sidebarView,
  statsView,
  worlds,
  type AmountName,
  type AssignmentDetailView,
  type SidebarView,
  type World,
} from '../../../features/desk/index.js';
import { useAppearance } from '../../../shared/appearance/index.js';
import { Backdrop, SidebarLayer } from '../shell/Shell.js';
import { ChatPage } from '../views/chat/ChatPage.js';
import { InboxPage } from '../views/inbox/InboxPage.js';
import { OrgPage } from '../views/org/OrgPage.js';
import { BusinessSettingsDialog } from '../views/settings/BusinessSettingsDialog.js';
import { CompanySettingsDialog } from '../views/settings/CompanySettingsDialog.js';
import { withSkeleton } from '../views/stats/model.js';
import { StatsPage } from '../views/stats/StatsPage.js';
import ProApp from './ProApp.js';
import styles from './ProApp.module.css';

/** 和基础版 app/App.tsx 的 withTemplates 一样（Pro 不能引用 app，抄一份）：给模拟公司装上示例模板、插件和架构图 */
function withTemplates(base: World): World {
  const manage = emptyManage();
  manage.templates = sampleTemplates;
  manage.plugins = samplePlugins;
  manage.orgCharts = buildSampleOrgCharts(base.organization.worlds[0], new Set(sampleTemplates.map((t) => t.id)));
  return { ...base, manage };
}

type Kind = 'chat' | 'inbox' | 'org' | 'stats';
type Screen = { kind: Kind; sidebar: SidebarView; page: ReactNode; modal?: ReactNode };

/** 画面名 → 这一屏的数据；名字和数据都照基础版 app/App.tsx（同一个画面名两套界面画的是同一份数据）。Pro 没有的画面是 undefined */
function screenOf(screen: string): Screen | undefined {
  const [page = '', amount = 'typical'] = screen.split('-');
  const a: AmountName = (amounts as readonly string[]).includes(amount) ? (amount as AmountName) : 'typical';
  const w = worlds[a];
  const side = sidebarView(w);
  const typical = withTemplates(worlds.typical);
  const chat = (world: World, sidebar: SidebarView, detail?: AssignmentDetailView): Screen => ({
    kind: 'chat',
    sidebar,
    page: <ChatPage sidebar={sidebar} chat={chatView(world)} detail={detail} focus={0} />,
  });
  switch (page) {
    case 'chat':
      return chat(w, side);
    case 'inbox':
      return { kind: 'inbox', sidebar: side, page: <InboxPage sidebar={side} inbox={inboxView(w)} /> };
    case 'org':
      return { kind: 'org', sidebar: side, page: <OrgPage sidebar={side} view={orgView(w)} /> };
    case 'stats':
      return { kind: 'stats', sidebar: side, page: <StatsPage sidebar={side} view={withSkeleton(statsView(w, '7d'))} range="7d" onRange={() => undefined} /> };
    case 'detail':
      return chat(typical, sidebarView(typical), assignmentView(typical));
    case 'settings':
      // 审批规则在世界设置里（老板 2026-12-06 按主体分层）
      return { ...chat(typical, sidebarView(typical)), modal: <CompanySettingsDialog section="rules" view={companySettingsView(typical)} /> };
    case 'grants': {
      // 凭据授权按节点给，在节点设置弹窗里
      const nodeId = sidebarView(typical).orgs[0]?.primaryNodeId ?? '';
      return { ...chat(typical, sidebarView(typical)), modal: <BusinessSettingsDialog section="grants" view={businessSettingsView(typical, nodeId)} /> };
    }
    case 'level': {
      // 侧栏在组织二级页：超多数据里第一个组织
      const many = withTemplates(worlds.many);
      return chat(many, sidebarView(many, sidebarView(many).orgs[0]?.id));
    }
    default:
      return undefined;
  }
}

/**
 * 检查套件看的静态画面（网址带 ?case=，见 install.tsx）：不接引擎、不放开场动画，按钮照样画、点了没反应（和基础版的静态画面一样不给 ActionsContext）。
 * 外层和 ProApp 一样（[data-pro] 根、壁纸、页面、浮在上面的侧栏、弹窗渲染到根上），所以截图和可用版里同一份数据画出来的一样。
 * Pro 没有的画面名照基础版的做法，画可用版。
 */
export default function ProCase() {
  const [screen] = useState(() => screenOf(new URLSearchParams(location.search).get('case') ?? ''));
  const look = useAppearance();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  if (!screen) return <ProApp />;
  return (
    <div data-pro="" ref={setRoot}>
      {root && (
        <MotionConfig reducedMotion={look.reduced ? 'always' : 'never'}>
          <div className={styles['stage']}>
            <Backdrop />
            <div className={styles['page']}>{screen.page}</div>
            <SidebarLayer sidebar={screen.sidebar} page={screen.kind} />
          </div>
          {screen.modal}
        </MotionConfig>
      )}
    </div>
  );
}
