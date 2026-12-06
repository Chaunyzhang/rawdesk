import { amounts, assignmentView, businessSettingsView, chatView, inboxView, settingsView, sidebarView, statsView, worlds, type AmountName } from '../features/desk/index.js';
import { BusinessSettingsDialog, ChatPage, InboxPage, OrgPage, SettingsDialog, StatsPage } from '../pages/index.js';
import { Gallery } from './Gallery.js';
import { Live } from './Live.js';

/** 画面登记：网址的 case 参数 → 画面；不带 case 是可用版（接模拟引擎，见 Live）。同一页面有零 / 常规 / 超多三组数据（<页面>-zero / -typical / -many），数据都是接口类型（features/desk）。 */
export function App({ screen }: { screen: string }) {
  const [page = '', amount = 'typical'] = screen.split('-');
  const a: AmountName = (amounts as readonly string[]).includes(amount) ? (amount as AmountName) : 'typical';
  const w = worlds[a];
  const side = sidebarView(w);
  const typical = worlds.typical;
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
      return <ChatPage sidebar={sidebarView(typical)} chat={chatView(typical)} modal={<SettingsDialog section="rules" view={settingsView(typical)} />} />;
    case 'grants': {
      // 凭据授权按业务给，在业务设置弹窗里（Spec §3 对象归属）
      const business = sidebarView(typical).businesses[0]?.id ?? '';
      return <ChatPage sidebar={sidebarView(typical)} chat={chatView(typical)} modal={<BusinessSettingsDialog section="grants" view={businessSettingsView(typical, business)} />} />;
    }
    case 'detail':
      return <ChatPage sidebar={sidebarView(typical)} chat={chatView(typical)} detail={assignmentView(typical)} />;
    case 'chat':
      return <ChatPage sidebar={side} chat={chatView(w)} />;
    default:
      // 不带 ?case：可用版，接模拟引擎
      return <Live />;
  }
}
