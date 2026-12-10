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
  settingsView,
  sidebarView,
  statsView,
  worlds,
  type AgentSource,
  type AmountName,
  type World,
} from '../features/desk/index.js';
import { BusinessSettingsDialog, ChatPage, CompanySettingsDialog, CreateOrgDialog, InboxPage, OrgPage, SettingsDialog, StatsPage } from '../pages/index.js';
import { Gallery } from './Gallery.js';
import { Live } from './Live.js';

function withTemplates(base: World): World {
  const manage = emptyManage();
  manage.templates = sampleTemplates;
  manage.plugins = samplePlugins;
  manage.orgCharts = buildSampleOrgCharts(base.organization.worlds[0], new Set(sampleTemplates.map((t) => t.id)));
  return { ...base, manage };
}

function newWorldPreview(): World {
  const base = withTemplates(worlds.zero);
  const rawId = base.chat.roleId;
  const seats = new Map(base.seats);
  const existing = seats.get(rawId);
  if (existing) seats.set(rawId, { bindingVersion: 0, occupancyGeneration: 0, scope: existing.scope });
  return {
    ...base,
    agents: new Map<string, AgentSource>([[rawId, 'missing']]),
    seats,
  };
}

/** 画面登记：网址的 case 参数 → 画面；不带 case 是可用版（接模拟引擎，见 Live）。同一页面有零 / 常规 / 超多三组数据（<页面>-zero / -typical / -many），数据都是接口类型（features/desk）。 */
export function App({ screen }: { screen: string }) {
  const [page = '', amount = 'typical'] = screen.split('-');
  const a: AmountName = (amounts as readonly string[]).includes(amount) ? (amount as AmountName) : 'typical';
  const w = worlds[a];
  const side = sidebarView(w);
  const typical = withTemplates(worlds.typical);
  switch (page) {
    case 'gallery':
      return <Gallery />;
    case 'inbox':
      return <InboxPage sidebar={side} inbox={inboxView(w)} />;
    case 'org':
      return <OrgPage sidebar={side} org={w.org} />;
    case 'stats':
      return <StatsPage sidebar={side} stats={statsView(w, '7d')} />;
    case 'settings':
      // 审批规则（老板 2026-12-06 按主体分层后在世界设置里）
      return <ChatPage sidebar={sidebarView(typical)} chat={chatView(typical)} modal={<CompanySettingsDialog section="rules" view={companySettingsView(typical)} />} />;
    case 'grants': {
      // 凭据授权按节点给，在节点设置弹窗里（Spec §3 对象归属）
      const nodeId = sidebarView(typical).orgs[0]?.primaryNodeId ?? '';
      return <ChatPage sidebar={sidebarView(typical)} chat={chatView(typical)} modal={<BusinessSettingsDialog section="grants" view={businessSettingsView(typical, nodeId)} />} />;
    }
    case 'level': {
      // 侧栏在组织二级页（老板 2026-12-06）：用超多数据里岗位和临时 Worker 最多的那个组织
      const many = withTemplates(worlds.many);
      const orgId = sidebarView(many).orgs[0]?.id;
      return <ChatPage sidebar={sidebarView(many, orgId)} chat={chatView(many)} />;
    }
    case 'detail':
      return <ChatPage sidebar={sidebarView(typical)} chat={chatView(typical)} detail={assignmentView(typical)} />;
    case 'chat':
      return <ChatPage sidebar={side} chat={chatView(w)} />;
    case 'newworld': {
      const fresh = newWorldPreview();
      return <ChatPage sidebar={sidebarView(fresh)} chat={chatView(fresh)} />;
    }
    case 'createorg': {
      const fresh = newWorldPreview();
      return (
        <ChatPage
          sidebar={sidebarView(fresh)}
          chat={chatView(fresh)}
          modal={<CreateOrgDialog templates={sampleTemplates} loaded onClose={() => undefined} />}
        />
      );
    }
    case 'twoorgs': {
      return <OrgPage sidebar={sidebarView(typical)} org={typical.org} view={orgView(typical)} />;
    }
    case 'templates': {
      return (
        <ChatPage
          sidebar={sidebarView(typical)}
          chat={chatView(typical)}
          modal={<SettingsDialog section="templates" view={settingsView(typical)} />}
        />
      );
    }
    default:
      // 不带 ?case：可用版，接模拟引擎
      return <Live />;
  }
}
