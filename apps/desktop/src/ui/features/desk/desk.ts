import { useMemo, useSyncExternalStore } from 'react';
import { chatHistory } from './view.js';
import { withDraft } from './timeline.js';
import type { Actions } from './actions.js';
import type { World } from './state.js';
import { entering } from './levels.js';
import type { LiveDesk } from './live.js';
import type { Route } from './route.js';
import { RealDesk, type Phase } from './real.js';

export type Desk = LiveDesk | RealDesk;

/**
 * 整个窗口只有一个引擎（StrictMode 下组件会挂两次，不能每次新建）。
 * 所有界面共用它：设置里换界面时停在同一页、同一个岗位，不刷新窗口。
 */
let desk: Desk | undefined;
let createDesk: () => Desk = () => new RealDesk();

/** Only the browser preview supplies a different data source, before mounting. */
export function installPreviewDesk(factory: () => LiveDesk): void {
  if (desk) throw new Error('Desk already mounted');
  createDesk = factory;
}

export const theDesk = (): Desk => (desk ??= createDesk());

/** 每个动作对应一个接口操作；和引擎一样全窗口一份 */
let actions: Actions | undefined;
export function deskActions(): Actions {
  if (actions) return actions;
  const d = theDesk();
  // 设置同一时间只开一层（老板 2026-12-06）：开一个就把另外几个关上；关的时候只关自己
  const closed = { settings: undefined, company: undefined, business: undefined, roleSettings: undefined };
  const only = <T extends object>(open: T, on: boolean) => (on ? { ...closed, ...open } : open);
  actions = {
    open: (roleId) => d.go({ page: 'chat', roleId, ...closed, item: undefined }),
    openItem: (item) => d.go({ page: 'inbox', inboxTab: 'pending', item, focus: d.route.focus + 1, ...closed }),
    go: (page) => d.go({ page, ...closed, item: undefined }),
    inboxTab: (inboxTab) => d.go({ inboxTab }),
    settings: (settings) => d.go(only({ settings }, !!settings)),
    company: (company) => d.go(only({ company }, !!company)),
    statsRange: (statsRange) => d.go({ statsRange }),
    jump: (open) => d.go({ jump: open || undefined }),
    dock: (dock) => d.go({ dock }),
    roleSettings: (roleSettings, roleId) =>
      d.go(roleId !== undefined && roleId !== d.route.roleId ? { ...closed, page: 'chat', roleId, roleSettings, item: undefined } : only({ roleSettings }, !!roleSettings)),
    business: (business) => d.go(only({ business }, !!business)),
    sidebar: (sidebar) => d.go({ sidebar }),
    // 进业务开业务页（关掉开着的设置）；返回首页时主区跟着换成这个业务的业务页（见 levels.ts 的 entering）
    enter: (level) => d.go({ ...entering(d.route, level), ...(level !== undefined ? closed : {}) }),
    send: (text, files) => void (d instanceof RealDesk ? d.send(d.route.roleId, text, undefined, files) : d.send(d.route.roleId, text, files)),
    earlier: () => { if (d instanceof RealDesk) void d.earlier(d.route.roleId); },
    retryChat: () => { if (d instanceof RealDesk) void d.retryChat(); },
    // 模拟引擎发话是同步的、不会失败，只有真引擎有要重发的
    resend: (messageId) => {
      if (d instanceof RealDesk) void d.resend(d.route.roleId, messageId);
    },
    interrupt: () => void d.interrupt(d.route.roleId),
    approve: (itemId) => d.approve(itemId),
    reject: (itemId, reason) => d.reject(itemId, reason),
    option: (itemId, text) => d.option(itemId, text),
    reply: (roleId) => d.reply(roleId),
    pickFolder: () => d.pickFolder(),
    pickPath: () => d.pickPath(),
    refreshTemplates: () => void d.refreshTemplates(),
    ...(d instanceof RealDesk && { previewWorkerClose: (id, signal) => d.previewWorkerClose(id, signal) }),
    engine: (op) => void d.engine(op),
  };
  return actions;
}

export interface DeskState {
  desk: Desk;
  route: Route;
  /** 当前岗位眼里的公司 */
  world: World;
  /** 真引擎还没进公司时是 loading / setup / error（要先选工作区）；模拟引擎一直是 ready */
  phase: Phase['kind'];
}

/** 订阅引擎，引擎一变就重画；返回引擎、路由和当前岗位眼里的公司 */
export function useDesk(): DeskState {
  const d = theDesk();
  useSyncExternalStore(d.subscribe, d.snapshot);
  const route = d.route;
  return { desk: d, route, world: d.worldFor(route.roleId), phase: d instanceof RealDesk ? d.phase.kind : 'ready' };
}

const noDraftStream = () => () => {};

/** 草稿订阅只挂在当前对话里。设置、侧栏与历史投影不跟随逐字推送。 */
export function useChatView(desk: Desk, world: World) {
  const history = useMemo(() => chatHistory(world), [world]);
  const snapshot = () => world.chat.timeline.speechDraft;
  const draft = useSyncExternalStore(desk instanceof RealDesk ? desk.subscribeDraft : noDraftStream, snapshot, snapshot);
  return withDraft(history, draft);
}

/** 选工作区（真引擎还没进公司时的那一步）；模拟引擎没有这一步 */
export const chooseWorkspace = (d: Desk) => (d instanceof RealDesk ? d.chooseWorkspace() : Promise.resolve());

export function setupProps(desk: Desk, phase: Exclude<Phase['kind'], 'ready'>) {
  const failure = desk instanceof RealDesk && desk.phase.kind === 'error' ? desk.phase : undefined;
  return {
    phase,
    message: failure?.message,
    onChoose: () => void chooseWorkspace(desk),
    onRetry: () => { if (desk instanceof RealDesk) void desk.retry('retry'); },
    onStart: failure?.canStart && desk instanceof RealDesk ? () => void desk.retry('start') : undefined,
  };
}

export type SetupProps = ReturnType<typeof setupProps>;
