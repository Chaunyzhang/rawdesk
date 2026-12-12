import '../theme/theme.css';
import { AnimatePresence, MotionConfig, motion, type Variants } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Globe, CircleAlert, LoaderCircle } from 'lucide-react';
import {
  ActionsContext,
  assignmentView,
  businessSettingsView,
  companySettingsView,
  chatView,
  setupProps,
  type SetupProps,
  deskActions,
  globalReminders,
  harnesses,
  inboxView,
  LiveDesk,
  modelsOf,
  orgView,
  pageNodeOf,
  rolePanelView,
  settingsView,
  sidebarView,
  statsView,
  useDesk,
  type SidebarView,
} from '../../../features/desk/index.js';
import { useAppearance } from '../../../shared/appearance/index.js';
import { Button } from '../ui/controls.js';
import { Toast } from '../ui/parts.js';
import { fade, settle } from '../ui/springs.js';
import { Backdrop, SidebarLayer } from '../shell/Shell.js';
import { sidebarOrder } from '../shell/Sidebar.js';
import { dive, DIVE, type DivePoint } from '../shell/dive.js';
import { BusinessPage } from '../views/business/BusinessPage.js';
import { ChatPage } from '../views/chat/ChatPage.js';
import { InboxPage } from '../views/inbox/InboxPage.js';
import { Notifier } from '../views/inbox/Notifier.js';
import { GlobalNotices } from '../views/notices/Notices.js';
import { QuickJump } from '../views/jump/QuickJump.js';
import { OrgPage } from '../views/org/OrgPage.js';
import { StatsPage } from '../views/stats/StatsPage.js';
import { CompanySettingsDialog } from '../views/settings/CompanySettingsDialog.js';
import { demoStats } from '../views/stats/demo.js';
import { withSkeleton, type StatsView } from '../views/stats/model.js';
import { SettingsDialog } from '../views/settings/SettingsDialog.js';
import { RoleSettingsDialog } from '../views/settings/RoleSettingsDialog.js';
import { BusinessSettingsDialog } from '../views/settings/BusinessSettingsDialog.js';
import { Intro, introOnce, introPlayed, type IntroMode } from '../views/intro/Intro.js';
import styles from './ProApp.module.css';

/** 真引擎还没进公司：读取中 / 还没有公司（选工作目录）/ 连不上 */
export function Setup({ phase, message, onChoose, onRetry, onStart }: SetupProps) {
  const I = phase === 'loading' ? LoaderCircle : phase === 'setup' ? Globe : CircleAlert;
  return (
    <div className={styles['setup']} role={phase === 'error' ? 'alert' : 'status'}>
      <span className={styles['setupIcon']} data-spin={phase === 'loading' || undefined}>
        <I size={22} strokeWidth={1.5} aria-hidden />
      </span>
      <p>
        {phase === 'loading' && '正在加载世界…'}
        {phase === 'setup' && '选择工作目录以创建世界'}
        {phase === 'error' && message}
      </p>
      {phase === 'error' && (
        <div className={styles['actions']}>
          <Button variant="primary" size="l" onClick={onRetry}>重试</Button>
          {onStart && <Button variant="soft" size="l" onClick={onStart}>启动后台服务</Button>}
        </div>
      )}
      {phase === 'setup' && (
        <Button variant="primary" size="l" onClick={onChoose}>
          选择目录…
        </Button>
      )}
    </div>
  );
}

/**
 * 换页（老板 2026-12-07：“进入那个 raw 对话页的时候，没一个过渡特别生硬”）：平时新的一页淡进来、微微上浮，旧的一页快速淡掉；同一页里换内容不算换页。
 * 从一点潜进来时（星球点内核、架构图双击卡片，见 shell/dive.ts）：旧的一页留着把镜头往那一点推完再淡掉，
 * 新的一页在推到三成时从那一点长出来（老板 2026-12-07：“放大接近，然后慢慢变成选中界面”）。
 * 上浮还是下沉跟着侧栏走（老板 2026-12-08）：在侧栏里往下切，新的一页从下面浮上来、旧的一页往上淡掉；往上切反过来；不是从侧栏切的（搜索、星球）照旧从下面浮上来。
 * 退场的那页用的是 AnimatePresence 的 custom（新的一页是不是潜进来的、往哪个方向切），所以两边的样子对得上。
 */
type Turn = { dive: DivePoint | null; dir: number };
const turnMotion: Variants = {
  from: ({ dive: d, dir }: Turn) => (d ? { opacity: 0, scale: 0.55, y: 0 } : { opacity: 0, scale: 1, y: dir < 0 ? -10 : 10 }),
  shown: ({ dive: d }: Turn) =>
    d
      ? { opacity: 1, scale: 1, y: 0, transition: { opacity: { duration: 0.36, delay: DIVE * 0.3, ease: [0.3, 0, 0.2, 1] }, scale: { type: 'spring', stiffness: 160, damping: 24, mass: 1, delay: DIVE * 0.3 } } }
      : { opacity: 1, scale: 1, y: 0, transition: { opacity: fade, y: settle } },
  gone: ({ dive: d, dir }: Turn) => (d ? { opacity: 0, transition: { duration: DIVE * 0.5, delay: DIVE * 0.35, ease: [0.4, 0, 1, 1] } } : { opacity: 0, y: -6 * dir, transition: { duration: 0.12 } }),
};

/** 从 was 切到 now 是在侧栏里往下（1）还是往上（-1）：先按切之前侧栏的样子比（点的那一刻看到的），比不出再按切之后的；都不在侧栏里是 0 */
function direction(before: string[][], after: string[][], was: string, now: string): number {
  for (const rows of [before, after]) {
    const a = rows.findIndex((r) => r.includes(was));
    const b = rows.findIndex((r) => r.includes(now));
    if (a >= 0 && b >= 0 && a !== b) return Math.sign(b - a);
  }
  return 0;
}

/** 这次换页往哪个方向切：记着上一次的侧栏顺序，换页那一刻按换之前的比（进业务时侧栏也在变）。单独成一个钩子，ProApp 才不会因为把侧栏交给别的函数而被 React Compiler 跳过 */
function useTurnDirection(turn: string, shape: SidebarView): number {
  const order = JSON.stringify(sidebarOrder(shape));
  const [nav, setNav] = useState({ turn, order, dir: 0 });
  if (nav.turn !== turn) setNav({ turn, order, dir: direction(JSON.parse(nav.order) as string[][], JSON.parse(order) as string[][], nav.turn, turn) });
  else if (nav.order !== order) setNav({ ...nav, order });
  return nav.turn === turn ? nav.dir : 0;
}

/**
 * Pro 这一整套界面（闭源）。和 CSS 版共用 features/desk 的数据层（同一个引擎、同一个路由），所以在设置里切换时停在同一页、同一个岗位。
 * 界面代码、组件、样式、主题都是自己的；根元素 [data-pro] 上挂 Pro 的变量，切回 CSS 版时整棵树卸掉，什么都不留。
 */
export default function ProApp() {
  const { desk, route: r, world: w, phase } = useDesk();
  const look = useAppearance();
  // 弹窗、菜单、提示都渲染到 Pro 根上（变量只挂在这里）：根挂好之后再渲染内容，免得第一帧落到 <html> 上没有样式
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const act = deskActions();
  // 启动动画（电影开场）：放完之前整页藏在后面，开幕时从微微放大淡进来
  const [intro, setIntro] = useState<IntroMode | 'done'>(introOnce);
  const [curtain, setCurtain] = useState<'hold' | 'open' | 'done'>(intro === 'done' ? 'done' : 'hold');
  if (phase === 'error' && intro !== 'done') {
    setIntro('done');
    setCurtain('done');
  }
  const introView = phase === 'ready' && intro !== 'done' ? orgView(w) : null;
  // 启动先进 RawDesk 星球（老板 2026-12-07：“先进 raw 页”）：开场动画放着的时候，后面的页面就切到架构页的星球视图
  const landed = useRef(false);
  useEffect(() => {
    if (phase !== 'ready' || intro === 'done' || landed.current) return;
    landed.current = true;
    act.go('org');
  }, [phase, intro, act]);
  // 开场放完、闲下来时先把输入框玻璃的着色器编好（见 core/warm.ts）：第一次点 R.A.W 或别的岗位进对话，过渡不再卡那一下
  useEffect(() => {
    if (phase !== 'ready' || intro !== 'done') return;
    const id = requestIdleCallback(() => void import('../gl/ComposerGlassCanvas.js').then((m) => m.warmComposerGlass()), { timeout: 4000 });
    return () => cancelIdleCallback(id);
  }, [phase, intro]);
  // 业务设置关上时还要画一会儿（淡出），记住最后打开的是哪个业务
  const [business, setBusiness] = useState('');
  if (r.business && r.business.id !== business) setBusiness(r.business.id);
  const sidebar = { ...sidebarView(w, r.level), collapsed: !r.sidebar, ...(r.page === 'business' && r.node ? { node: r.node } : {}) };
  // 设置的路径（世界 › 组织）：点哪一级，关掉当前这层、打开那一层；组织那一级打开这个岗位所在节点（不在具体节点里的开组织的主节点）的设置
  const toCompany = { label: sidebar.company || '未命名世界', go: () => act.company('basics') };
  const roleOrg = sidebar.orgs.find((g) => g.roles.some((x) => x.id === r.roleId) || g.workers.some((x) => x.id === r.roleId));
  const roleNode = roleOrg && (roleOrg.nodes.find((n) => n.roles.some((x) => x.id === r.roleId))?.id ?? roleOrg.primaryNodeId);
  const rolePath = [toCompany, ...(roleOrg && roleNode ? [{ label: roleOrg.name ?? '未命名组织', go: () => act.business({ id: roleNode, section: 'basics' }) }] : [])];
  const range = r.statsRange ?? '7d';
  const live = desk instanceof LiveDesk;
  const inbox = inboxView(w);
  const alerts = w.manage?.notifications?.settings;
  // ⌘K（Windows 上 Ctrl+K）开关搜索，哪一页都行（和 CSS 版同一个路由开关 route.jump）
  const jumping = !!r.jump;
  useEffect(() => {
    if (phase !== 'ready') return;
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        act.jump(!jumping);
      }
      // ⌘,（Windows 上 Ctrl+,）开关本机设置，和 macOS 应用的习惯一样
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === ',') {
        e.preventDefault();
        act.settings(r.settings ? undefined : 'appearance');
      }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [phase, jumping, act, r.settings]);
  const names = JSON.stringify([sidebar.orgs.map((g) => g.name ?? '未命名组织'), [...sidebar.top, ...sidebar.orgs.flatMap((g) => g.roles)].map((x) => x.name)]);
  const demoStats_ = localStorage.getItem('rawdesk.pro.demoStats') === '1';
  const stats = useMemo<StatsView>(() => {
    const view = statsView(w, range);
    // 模拟引擎的数据层还不出统计：用模拟公司自己的名字出一份示例，只在浏览器预览里看效果；真引擎照数据层给的画（读不到就是骨架 + 原因）。
    // 调效果时（老板 2026-12-06：“统计页加点假数据，我们调效果”）真窗口也能换成示例数据：localStorage rawdesk.pro.demoStats = 1，页上写明“示例数据”
    if (!(live ? view.missing : demoStats_)) return withSkeleton(view);
    let [businesses, roles] = JSON.parse(names) as [string[], string[]];
    // 真公司往往只有一两个业务、三四个岗位，图画不满：太少时换一组示例名字
    if (businesses.length < 3) businesses = ['网站', '电商', '自媒体', 'RawDesk 迭代'];
    if (roles.length < 6) roles = ['RAW', '网站 Leader', '电商 Leader', '自媒体 Leader', 'PM', '设计', '运营', '客服', '内容'];
    const models = harnesses.flatMap((h) => (modelsOf[h.value]?.length ? (modelsOf[h.value] ?? []) : [h.label]).map((m): [string, string] => [m, h.label]));
    return demoStats(range, { businesses, roles: [...new Set(roles)].map((name) => ({ name })), models });
  }, [w, live, range, names, demoStats_]);
  const kind = r.page === 'inbox' || r.page === 'org' || r.page === 'stats' || r.page === 'business' ? r.page : 'chat';
  // 换页、换岗位、换业务才算换页（见上面 turnMotion）；同一页里换内容（收件箱换一张卡）不算
  const turn = phase !== 'ready' ? phase : kind === 'chat' ? `chat:${r.roleId}` : kind === 'business' ? `business:${r.node}` : kind;
  // 这次换到对话是不是从一点潜进来的：换页那一刻问一次，之后这一页一直按它
  const from = useMemo(() => (phase === 'ready' && kind === 'chat' && r.roleId ? dive.peek(r.roleId) : null), [phase, kind, r.roleId]);
  const custom: Turn = { dive: from, dir: useTurnDirection(turn, sidebar) };
  const page = (() => {
    if (phase !== 'ready') return <Setup {...setupProps(desk, phase)} />;
    switch (r.page) {
      case 'inbox':
        return <InboxPage key={r.item ? `${r.item}:${r.focus}` : 'inbox'} sidebar={sidebar} inbox={inbox} tab={r.inboxTab} {...(r.item ? { open: r.item } : {})} />;
      case 'org':
        return <OrgPage sidebar={sidebar} view={orgView(w)} />;
      case 'stats':
        return <StatsPage sidebar={sidebar} view={stats} range={range} onRange={act.statsRange} demo={!live && demoStats_} />;
      case 'business':
        return <BusinessPage sidebar={sidebar} view={businessSettingsView(w, pageNodeOf(w, r.node ?? ''))} />;
      default:
        return (
          <ChatPage
            key={r.roleId}
            sidebar={sidebar}
            chat={chatView(w)}
            focus={r.focus}
            detail={r.dock === 'assignment' || r.dock === 'role' ? assignmentView(w) : undefined}
            role={r.dock === 'role' ? rolePanelView(w, r.roleId) : undefined}
          />
        );
    }
  })();
  return (
    <div data-pro="" ref={setRoot}>
      {root && (
        <MotionConfig reducedMotion={look.reduced ? 'always' : 'never'}>
          <ActionsContext.Provider value={act}>
            <div className={styles['stage']} data-curtain={curtain}>
              {phase === 'ready' && <Backdrop />}
              <AnimatePresence initial={false} custom={custom}>
                <motion.div
                  key={turn}
                  className={styles['page']}
                  custom={custom}
                  variants={turnMotion}
                  initial="from"
                  animate="shown"
                  exit="gone"
                  {...(from ? { style: { transformOrigin: `${from.x}px ${from.y}px` } } : {})}
                >
                  {page}
                </motion.div>
              </AnimatePresence>
              {phase === 'ready' && <SidebarLayer sidebar={sidebar} page={kind} />}
            </div>
            {phase === 'ready' && (
              <>
                <SettingsDialog section={r.settings} view={settingsView(w)} />
                <CompanySettingsDialog section={r.company} view={companySettingsView(w)} />
                <RoleSettingsDialog section={r.roleSettings} view={rolePanelView(w, r.roleId)} path={rolePath} />
                <BusinessSettingsDialog section={r.business?.section} view={businessSettingsView(w, r.business?.id ?? business)} />
                <Notifier cards={inbox.pending} enabled={alerts?.enabled ?? false} sound={alerts?.sound ?? false} />
                <GlobalNotices reminders={globalReminders(w)} chat={r.page === 'chat'} />
                <QuickJump open={jumping} sidebar={sidebar} inbox={inbox} />
              </>
            )}
            <Toast text={desk.notice?.text} tone={desk.notice?.tone === 'error' ? 'error' : 'info'} />
            {intro !== 'done' && (
              <Intro
                mode={intro}
                phase={phase}
                view={introView}
                onOpen={() => setCurtain('open')}
                onDone={() => {
                  introPlayed();
                  setIntro('done');
                  setCurtain('done');
                }}
              />
            )}
          </ActionsContext.Provider>
        </MotionConfig>
      )}
    </div>
  );
}
