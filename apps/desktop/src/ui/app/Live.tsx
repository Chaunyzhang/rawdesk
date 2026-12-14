import {
  ActionsContext,
  assignmentView,
  businessSettingsView,
  pageNodeOf,
  useChatView,
  type DeskState,
  setupProps,
  companySettingsView,
  deskActions,
  globalReminders,
  inboxView,
  orgView,
  rolePanelView,
  settingsView,
  sidebarView,
  statsView,
  useDesk,
} from '../features/desk/index.js';
import { useEffect } from 'react';
import { BusinessPage, BusinessSettingsDialog, ChatPage, CompanySettingsDialog, GlobalReminders, InboxPage, Notifier, OrgPage, QuickJump, RoleSettingsDialog, SettingsDialog, SetupPage, StatsPage } from '../pages/index.js';
import { Toast } from '../shared/ui/index.js';

function LiveChat({ desk, world, ...props }: Pick<DeskState, 'desk' | 'world'> & Omit<Parameters<typeof ChatPage>[0], 'chat'>) {
  return <ChatPage {...props} chat={useChatView(desk, world)} />;
}

/** 基础版的可用版：Electron 里接真引擎，浏览器预览里接模拟引擎；引擎、路由和动作来自 features/desk，所有界面共用 */
export function Live() {
  const { desk: d, route: r, world: w, phase } = useDesk();
  // ⌘K（Windows 上 Ctrl+K）开关搜索 / 快速跳转，⌘,（Ctrl+,）开关设置（本机），哪一页都行
  const jumping = !!r.jump;
  const setting = !!r.settings;
  useEffect(() => {
    if (phase !== 'ready') return;
    const key = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        deskActions().jump(!jumping);
      } else if (e.key === ',') {
        e.preventDefault();
        deskActions().settings(setting ? undefined : 'appearance');
      }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [phase, jumping, setting]);
  if (phase !== 'ready') {
    return <SetupPage {...setupProps(d, phase)} />;
  }
  const sidebar = { ...sidebarView(w, r.level), collapsed: !r.sidebar, ...(r.page === 'business' && r.node ? { node: r.node } : {}) };
  const inbox = inboxView(w);
  const alerts = w.manage?.notifications?.settings;
  const modal = r.roleSettings ? (
    <RoleSettingsDialog section={r.roleSettings} view={rolePanelView(w, r.roleId)} />
  ) : r.business ? (
    <BusinessSettingsDialog section={r.business.section} view={businessSettingsView(w, r.business.id)} />
  ) : r.company ? (
    <CompanySettingsDialog section={r.company} view={companySettingsView(w)} />
  ) : r.settings ? (
    <SettingsDialog section={r.settings} view={settingsView(w)} />
  ) : undefined;
  const page = (() => {
    switch (r.page) {
      case 'inbox':
        return <InboxPage key={r.item ? `${r.item}:${r.focus}` : 'inbox'} sidebar={sidebar} inbox={inbox} tab={r.inboxTab} {...(r.item ? { open: r.item } : {})} {...(modal ? { modal } : {})} />;
      case 'org':
        return <OrgPage sidebar={sidebar} org={w.org} view={orgView(w)} {...(modal ? { modal } : {})} />;
      case 'stats':
        return <StatsPage sidebar={sidebar} stats={statsView(w, r.statsRange ?? '7d')} {...(modal ? { modal } : {})} />;
      case 'business':
        return <BusinessPage sidebar={sidebar} view={businessSettingsView(w, pageNodeOf(w, r.node ?? ''))} {...(modal ? { modal } : {})} />;
      default:
        return (
          <LiveChat
            key={r.roleId}
            sidebar={sidebar}
            desk={d}
            world={w}
            focus={r.focus}
            {...(r.dock === 'assignment' ? { detail: assignmentView(w) } : r.dock === 'role' ? { role: rolePanelView(w, r.roleId), detail: assignmentView(w) } : {})}
            {...(modal ? { modal } : {})}
          />
        );
    }
  })();
  return (
    <ActionsContext.Provider value={deskActions()}>
      {page}
      <Notifier cards={inbox.pending} enabled={alerts?.enabled ?? false} sound={alerts?.sound ?? false} />
      <GlobalReminders reminders={globalReminders(w)} lift={r.page === 'chat'} />
      {r.jump && <QuickJump sidebar={sidebar} inbox={inbox} />}
      {d.notice && <Toast tone={d.notice.tone} text={d.notice.text} />}
    </ActionsContext.Provider>
  );
}
