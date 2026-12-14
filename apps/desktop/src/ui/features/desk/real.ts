import type { ApprovalCard } from '@rawdesk/contracts/approval';
import type { CommandError, CreatedOrganization, ExecutionScope, RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { InboxItem, SystemMessage } from '@rawdesk/contracts/owner';
import type { BudgetSnapshot, OccupancyStatus } from '@rawdesk/contracts/round';
import { adoptPreviews, agentLogin, desk, pickDirectory, reportFault, reportTiming, uploadPending, type PendingFile } from '../../shared/api/index.js';
import { publishAgentModels } from '../../shared/api/agents.js';
import type { PickedFolder } from './actions.js';
import { impactUnavailable, workerClosePreview } from './worker-impact.js';
import { WorldFeed } from './world-feed.js';
import { InboxPages } from './inbox-pages.js';
import { emptyManage, emptyPosition } from './initial-state.js';
import type { AccountSettings, AgentSeat, AgentSource, ChatWorld, ManageData, OrgChartData, Sending, TemplateInfo, TemplatePluginItem, World } from './state.js';
import { handoffNotice, PendingHandoffs, type WatchedHandoff } from './summary-handoff.js';
import { permissionMode } from './permission-modes.js';
import { rolePlacements } from './placement.js';
import { effortName, harnessName } from './agents.js';
import { errorText, repeats, type EngineOp, type Notice, type Repeat, type Subject } from './ops.js';
import { DEFAULT_NODE_KIND_LABEL, hierarchyEdges, permissionAnswers, permissionAsk, statsUsageParams, type StatsRange } from './view.js';
import { acceptedDeliveryId, dispatchedIn, reconcileDispatch } from './dispatch.js';
import { appendDraft, staleDraft, type SeenDraft } from './draft-gate.js';
import { latestItems, roundIndex, type Timeline } from './timeline.js';
import type { NotificationStatus, WakeStatus } from '@rawdesk/contracts/collaboration';
import type { AgentModelTable, CapacityStatus, RecoveryStatus } from '@rawdesk/contracts/harness';
import type { AssignmentRevision, AssignmentView } from '@rawdesk/contracts/work';
import type { OrganizationRelation, PluginInfo, PluginListResult, PluginToolList, RevisionSummary } from '@rawdesk/contracts/organization';
import type { Route } from './route.js';
import { Levels } from './levels.js';
import { engineSubject, ledgerKind, nodeOf, nodeScope, scopeOf, worldScope } from './scope.js';

/*
 * preload 的类型是 legacy 视图，页面的 view 函数按 wire 视图写；view 读的字段两边一样，这里在边界上转一次。
 * 真引擎：和模拟引擎（live.ts）同一个样子，页面不用动。数据和动作全走 Electron preload 的接口（shared/api/desk），
 * 调用方式照旧界面（src/renderer）里已经跑通的那一套：
 *   公司和组织 mail.current；临时 Worker organization.listWorkers；状态 occupancy.status；
 *   找老板的事 owner.inboxList + owner.systemMessages（引擎自己的提醒）+ approval.approval；对话 conversation.timeline；
 *   说话 mail.send；打断 occupancy.interrupt；批准 / 驳回 owner.prepare + owner.confirm（主进程做本人确认）；
 *   快捷回复当成对那个动作的纠正发给它（不算批准，和旧界面一样）。
 * 当前对话订着 mail.follow（conversation.subscribe），推送只补眼前的对话和岗位，另有事项才补收件箱。
 * 订阅世界提交范围，旧引擎和断线时才定时核对水位。窗口隐藏时只跟进提醒，露出来马上补读。
 */

export type Phase = { kind: 'loading' } | { kind: 'setup' } | { kind: 'ready' } | { kind: 'error'; message: string; canStart: boolean };

const worldErrors: Partial<Record<CommandError['code'], string>> = {
  HOST_OFFLINE: '无法连接后台服务',
  INSTANCE_MISMATCH: '后台服务实例不匹配',
  PEER_IDENTITY_MISMATCH: '后台服务身份不匹配',
  PROTOCOL_UNSUPPORTED: '界面与引擎版本不匹配',
  ACCESS_DENIED: '无权访问后台服务',
  CONFIG_CORRUPT: '实例配置损坏',
};

const sameWorld = (a: WorldAddress, b: WorldAddress) =>
  a.worldId === b.worldId && a.instanceId === b.instanceId && a.deviceId === b.deviceId;
const sameRole = (a: RoleAddress, b: RoleAddress) => a.roleId === b.roleId && sameWorld(a, b);

// Older preload/host pairs may reject an unknown method or return the old
// single-result shape. Never fan out on a real outage or permission failure.
const unsupportedBatch = (error?: CommandError) => !error ||
  error.code === 'PROTOCOL_UNSUPPORTED' || error.code === 'INVALID_ARGUMENT' || error.code === 'NOT_FOUND';
const validStatus = (status: OccupancyStatus) => status?.role && typeof status.role.roleId === 'string' &&
  Number.isSafeInteger(status.commitSequence) && status.commitSequence >= 0 && typeof status.paused === 'boolean';

const pollMs = 1500;
const settingsMs = 30_000;
const catalogMs = 60_000;
type WorldMark = { engineLaunchId: string; commitSequence: number };
type Refresh = 'all' | 'poll' | 'inbox';
const windowHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** 驳回不问理由（老板 2026-12-04 定），接口要求理由不能为空，先写明是老板没写理由（Spec §3 接口缺） */
const noReason = '老板直接驳回，没写理由';

const id = () => crypto.randomUUID();

// 首屏标签绑定岗位、写入代次与会话版本。只有同一快照的历史页能随首屏一起复用。
const sameSnapshot = (a: Timeline, b: Timeline) =>
  a.position.connectionGeneration === b.position.connectionGeneration && a.position.watermark === b.position.watermark &&
  ((a.position.connectionGeneration !== undefined && a.position.watermark !== undefined) ||
    (!!a.historyTag && a.historyTag === b.historyTag));

function pageBounds(cursor: string, page: Timeline) {
  return { cursor, count: page.entries.length, ...(page.historyTag && { tag: page.historyTag }),
    ...(page.position.nextCursor && { next: page.position.nextCursor }) };
}

/** 还没读过的对话：loading 一直挂到第一次读回来（页面这时不画“空对话”，读回来的话也不当成刚发的） */
function emptyChat(roleId: string): ChatWorld {
  return {
    roleId,
    loading: true,
    paged: true,
    timeline: { entries: [], position: emptyPosition(roleId) },
  };
}

export class RealDesk {
  world: World;
  route: Route;
  /** 侧栏跟到哪一层、每个业务上次打开的人 */
  readonly levels = new Levels();
  phase: Phase = { kind: 'loading' };
  private company: CreatedOrganization | undefined;
  private chats = new Map<string, ChatWorld>();
  /** 每个岗位最近一单（停靠栏“派单与交货”），读过才有 */
  private assignments = new Map<string, World['assignment']>();
  /** 岗位设置、设置、用量的读数 */
  private manage: ManageData = emptyManage();
  private version = 0;
  private listeners = new Set<() => void>();
  private draftListeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerDue = 0;
  private pluginRetry = false;
  private reading = false;
  private again: Refresh | undefined;
  private mark: WorldMark | undefined;
  private readonly feed = new WorldFeed();
  private nextSettingsRead = 0;
  private nextPluginRead = 0;
  private inboxRetry = false;
  private bindingRetry = false;
  private statusRetry = false;
  private rosterRetry = false;
  private catchUp = false;
  private dispatchRetry = new Set<string>();
  /** 正订着推送的岗位；切岗位、离开对话页时退订，断了下次核对时重订 */
  private following: { roleId: string; stop: () => void; base?: SeenDraft; receivedAt?: number } | undefined;
  /** 推送来的补读正在路上；路上又来推送就读完再补一遍 */
  private statusReads = new Set<string>();
  private pullAgain = new Set<string>();
  private timelineReads = new Map<string, Promise<void>>();
  /** 每个岗位最后显示过的正在说的话；收掉以后也留着，记成 closed（见 staleDraft） */
  private draftSeq = new Map<string, SeenDraft>();
  /** 最近一次经推送写入草稿时的 ticket，避免更早发出的 readChat 误清空之后刚推送来的新草稿 */
  private draftTicket = new Map<string, number>();
  /** 撤回、转派、退回等操作成功后标记“要重读”的单号（不删缓存，避免重读回来前状态标签闪烁） */
  private rereadDispatches = new Set<string>();
  private legacyDispatchOffset = new Map<string, number>();
  /** 同一样东西两遍读撞上（推送补读和整遍轮询）：先发出去的晚回来，不能盖掉后发出去的。key → 已用上的最新一遍的号 */
  private ticket = 0;
  private readerGeneration = 0;
  private landed = new Map<string, number>();
  private responding = new Set<string>();
  private readonly handoffs = new PendingHandoffs();
  private pageCount = new Map<string, number>();
  /** 空闲时正在先读一个岗位的对话（见 prefetch） */
  private prefetching = false;
  private prefetched = false;
  /** 上次拉取模板列表与组织图时的插件/组织指纹 */
  private pluginFingerprint = '';
  private hasOrgChart = false;
  private orgChartFingerprint = '';
  /** 进入架构页后是否已经做过一次补读（停留期间不再按 1.5s 无条件重读） */
  private orgPageSynced = false;

  constructor() {
    this.world = {
      org: { groups: [], workers: 0 },
      organization: { worlds: [] },
      occupancy: new Map(),
      workers: { workers: [], position: emptyPosition('workers') },
      inbox: { items: [], position: emptyPosition('inbox') },
      systemMessages: [],
      approvals: new Map(),
      dispatches: new Map(),
      dispatchesWorked: new Set(),
      dispatchBaselines: new Map(),
      rules: { version: 0, rules: [] },
      grants: { grants: [], position: emptyPosition('grants') },
      chat: emptyChat(''),
      now: Date.now(),
    };
    this.route = { page: 'chat', roleId: '', inboxTab: 'pending', dock: false, sidebar: true, focus: 0 };
    // 窗口隐藏期间只维护提醒所需数据，恢复显示时核对当前页面。
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          // Refresh on return, not every 30 seconds while the window sits open.
          if (!this.world.permissionModes?.size || Date.now() - this.catalogStartedAt >= 30_000)
            this.catalogRefreshAt = 0;
          this.nextSettingsRead = this.nextPluginRead = 0;
          void this.refresh();
        }
      });
    }
    void this.start();
  }

  // ---------- 给 React 的订阅 ----------

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.version;

  subscribeDraft = (listener: () => void) => {
    this.draftListeners.add(listener);
    return () => this.draftListeners.delete(listener);
  };

  private draftChanged() {
    for (const listener of this.draftListeners) listener();
  }

  private changed() {
    this.version++;
    for (const l of this.listeners) l();
  }

  private chatOf(roleId: string): ChatWorld {
    const existing = this.chats.get(roleId);
    if (existing) return existing;
    const created = emptyChat(roleId);
    this.chats.set(roleId, created);
    return created;
  }

  worldFor(roleId: string): World {
    const assignment = this.assignments.get(roleId);
    return { ...this.world, manage: this.manage, chat: this.chats.get(roleId) ?? emptyChat(roleId), ...(assignment ? { assignment } : {}) };
  }

  go(route: Partial<Route>) {
    const before = this.route;
    const next = this.levels.follow(this.route, route, this.world);
    if (next.page !== 'org') this.orgPageSynced = false;
    this.route = next;
    if (next.page === 'chat' && (before.page !== 'chat' || before.roleId !== next.roleId)) {
      // An empty prefetch can predate the first assignment.
      const chat = this.chatOf(next.roleId);
      if (!chat.timeline.entries.length) chat.loading = true;
      // Queue the new role before subscription catch-up or sidebar effects.
      void this.pull();
    }
    this.changed();
    this.watch();
    if (before.page === next.page && before.roleId === next.roleId && before.node === next.node &&
        before.settings === next.settings && before.roleSettings === next.roleSettings && before.company === next.company &&
        before.business === next.business && before.dock === next.dock && before.statsRange === next.statsRange) return;
    this.nextSettingsRead = 0;
    if (next.settings === 'templates') this.nextPluginRead = 0;
    void this.refresh();
  }

  // ---------- 开局：有没有公司 ----------

  async retry(action: 'retry' | 'start') {
    if (this.phase.kind !== 'error' || (action === 'start' && !this.phase.canStart)) return;
    this.phase = { kind: 'loading' };
    this.changed();
    await this.start(action);
  }

  private async start(action?: 'retry' | 'start') {
    try {
      const outcome = await desk.mail().current(action);
      if (outcome.ok) return this.take(outcome.value.company);
      const reason = outcome.failure === 'timeout' ? '后台服务连接超时'
        : outcome.failure === 'launch' ? '后台服务启动失败'
        : worldErrors[outcome.error.code] ?? '引擎读取失败';
      this.fail(`无法加载世界：${reason}`, outcome.canStart);
    } catch (error) {
      reportFault(error, 'loadWorld');
      this.fail('无法加载世界：桌面服务未响应');
    }
  }

  /** 还没有公司：选一个工作目录，引擎在那里按默认预设建公司 */
  async chooseWorkspace() {
    const clicked = performance.now();
    const outcome = await desk.mail().chooseWorkspace();
    reportTiming('createWorld.receipt', performance.now() - clicked, outcome.ok ? 'ok' : outcome.error.code, outcome.ok ? undefined : outcome.error.correlationId);
    if (!outcome.ok) return this.fail(`无法创建世界：${worldErrors[outcome.error.code] ?? '工作目录不可用'}`);
    // 从点下到首屏读完：首轮整遍读完时记下，每一项各记一笔
    this.firstRound = { clicked, segment: 'createWorld.visible' };
    this.take(outcome.value.company);
  }

  /** 首轮整遍读：点下的时刻和要记的分段名；读完一遍就清掉 */
  private firstRound: { clicked: number; segment: string } | undefined;

  /** 首轮里每一项读各记一笔耗时，之后的轮不记 */
  private timedRead<T>(name: string, read: Promise<T>): Promise<T> {
    if (!this.firstRound) return read;
    const started = performance.now();
    return read.then(
      (value) => { reportTiming('firstRead.' + name, performance.now() - started); return value; },
      (error: unknown) => { reportTiming('firstRead.' + name, performance.now() - started, 'failed'); throw error; },
    );
  }

  private hiddenRoles = new Set<string>();

  private checkPlacements(company: CreatedOrganization) {
    const { invalid } = rolePlacements(company);
    for (const [roleId, code] of invalid) {
      if (!this.hiddenRoles.has(roleId)) reportFault({ code }, 'orphanRole', { correlationId: roleId });
    }
    this.hiddenRoles = new Set(invalid.keys());
  }

  private take(company: CreatedOrganization | undefined) {
    if (!company || !this.company || !sameWorld(this.company.world, company.world)) {
      this.feed.reset();
      this.mark = undefined;
      this.nextSettingsRead = this.nextPluginRead = 0;
      this.following?.stop();
      this.following = undefined;
      this.chats.clear();
      this.pageCount.clear();
      this.draftSeq.clear();
      this.draftTicket.clear();
      this.timelineReads.clear();
      this.pullAgain.clear();
      ++this.bindingRead;
      delete this.world.bindingFailed;
      delete this.world.waitingLaunch;
      this.invalidateCatalog();
      delete this.world.seats;
      delete this.world.agents;
    }
    this.company = company;
    if (!company) {
      this.phase = { kind: 'setup' };
      this.changed();
      return;
    }
    this.checkPlacements(company);
    this.world.organization = { worlds: [company] };
    if (!this.route.roleId) this.route = this.levels.follow(this.route, { roleId: company.roles[0]?.address.roleId ?? '' }, this.world);
    this.phase = { kind: 'ready' };
    this.changed();
    void this.refresh();
  }

  private fail(message: string, canStart = false) {
    this.phase = { kind: 'error', message, canStart };
    this.changed();
  }

  // ---------- 世界水位对账，独立于对话推送 ----------

  // No recurring reconciliation while subscribed. Preserve retries and active launch queue checks.
  private scheduleRecovery() {
    const visible = !windowHidden();
    const retry = !this.feed.ready || this.catchUp || this.inboxRetry || this.rosterRetry ||
      (visible && (this.statusRetry || this.bindingRetry || this.dispatchRetry.has(this.route.roleId) ||
        (this.route.page === 'chat' && (!this.following || this.chats.get(this.route.roleId)?.error ||
          this.world.occupancy.get(this.route.roleId)?.attempt?.state === 'starting'))));
    const catalog = visible && this.catalogRefreshAt > 0 ? this.catalogRefreshAt - Date.now() : Infinity;
    const plugin = visible && this.pluginRetry ? this.nextPluginRead - Date.now() : Infinity;
    const settings = visible && this.route.settings === 'agents' && this.manage.errors.accounts
      ? this.nextSettingsRead - Date.now() : Infinity;
    const delay = retry ? pollMs : Math.max(pollMs, Math.min(catalog, plugin, settings));
    if (this.timer !== undefined) {
      if (retry && this.timerDue <= Date.now() + delay) return;
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!Number.isFinite(delay)) return;
    this.timerDue = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh('poll');
    }, delay);
  }

  private async refresh(request: Refresh | 'chat' = 'all'): Promise<void> {
    const company = this.company;
    if (!company) return;
    // 推送不能重置跨岗位的定时器，也不用等正在读的设置、收件箱。
    if (request === 'chat') return this.pull();
    if (this.reading) {
      if (!this.again || request === 'all' || this.again === 'inbox') this.again = request;
      if (request === 'inbox') this.inboxRetry = true;
      return;
    }
    this.reading = true;
    try {
      if (request === 'inbox') {
        await this.readAlerts(company);
        this.world.now = Date.now();
        this.changed();
      } else {
        await this.reconcile(company, request === 'all');
        this.watch();
      }
    } catch (error) {
      this.catchUp = true;
      reportFault(error, 'refresh');
    } finally {
      this.reading = false;
      const next = this.again;
      this.again = undefined;
      if (next) void this.refresh(next);
      else this.scheduleRecovery();
    }
  }

  private async reconcile(company: CreatedOrganization, force: boolean) {
    const t = <T,>(name: string, read: Promise<T>) => this.timedRead(name, read);
    const roleId = this.route.roleId;
    // 首屏、重新显示和操作回执优先发当前对话，不能等后台对账。
    const foreground = force && !windowHidden() ? t('chat', this.readChat(roleId)) : undefined;
    const runtime = desk.runtime();
    this.feed.listen(runtime, company.world.worldId, () => void this.refresh('poll'), () => {
      this.catchUp = true;
      this.scheduleRecovery();
    });
    const frame = this.feed.take();
    const result = frame && !force && !this.catchUp
      ? { ok: true as const, value: frame } : await runtime?.watermark?.(company.world.worldId);
    if (!this.company || !sameWorld(company.world, this.company.world)) return;
    if (result && !result.ok && result.error.code !== 'PROTOCOL_UNSUPPORTED') {
      // 断线时只重试探针，恢复后即使水位相同也要重新授权和补读。
      if (!this.catchUp && !windowHidden() && this.route.page === 'chat')
        this.chatReadFailed(this.chatOf(roleId), result.error);
      this.catchUp = true;
      await foreground;
      return;
    }
    // 旧 preload / 引擎没有该入口时沿用 Worker 快照水位，避免重复读取 Worker。
    const legacy = !result?.ok;
    const previous = this.mark;
    const watermark = legacy ? await t('workers', this.readWorkers(company)) : result.value.commitSequence;
    const launch = legacy ? 'legacy:' + this.world.workers.position?.connectionGeneration : result.value.engineLaunchId;
    const mark = watermark !== undefined && Number.isSafeInteger(watermark) && watermark >= 0 && launch
      ? { engineLaunchId: launch, commitSequence: watermark } : undefined;
    const restarted = mark && previous &&
      (previous.engineLaunchId !== launch || previous.commitSequence > mark.commitSequence);
    if (restarted) {
      this.resetReader();
      if (!frame || frame.engineLaunchId !== launch) this.feed.reset();
    }
    if (this.catchUp || restarted || frame?.areas.includes('all') ||
        (frame && previous && frame.afterSequence !== previous.commitSequence)) {
      this.nextSettingsRead = this.nextPluginRead = 0;
      force = true;
    }
    this.catchUp = false;
    const updated = force || !mark || previous?.commitSequence !== mark.commitSequence;
    const scoped = frame && !force && previous && previous.engineLaunchId === frame.engineLaunchId &&
      previous.commitSequence === frame.afterSequence && !frame.areas.some(area =>
        !['notifications', 'status', 'manage', 'inbox', 'bindings', 'tasks', 'chat', 'usage', 'catalog', 'accounts', 'plugins'].includes(area));
    const dirty = (area: string) => scoped ? frame.areas.includes(area) : updated;
    if (frame?.areas.includes('catalog')) {
      this.invalidateCatalog();
      this.nextSettingsRead = 0;
    }
    if (frame?.areas.includes('plugins')) this.nextPluginRead = 0;
    const visible = !windowHidden();
    const now = Date.now();
    const settings = visible && (frame?.areas.includes('catalog') || this.nextSettingsRead === 0 ||
      ((!this.feed.ready || (this.route.settings === 'agents' && !!this.manage.errors.accounts)) && now >= this.nextSettingsRead));
    const accounts = visible && !settings && this.route.settings === 'agents' && frame?.areas.includes('accounts');
    const plugins = visible && (frame?.areas.includes('plugins') || this.nextPluginRead === 0 ||
      ((!this.feed.ready || this.pluginRetry) && now >= this.nextPluginRead));
    // agy 在设备上共用一份登录。后台自动换号时，岗位的绑定编号可能完全不变。
    if (!this.feed.ready && visible && this.world.seats?.get(roleId)?.driverId === 'agy' &&
        this.catalogRefreshAt === Number.POSITIVE_INFINITY && !this.catalogPending && now - this.catalogStartedAt >= catalogMs)
      this.catalogRefreshAt = 0;
    const chat = this.chats.get(roleId);
    const needChat = visible && this.route.page === 'chat' && (force || !this.following || !chat || chat.error ||
      chat.loading || !mark || ((!frame || dirty('chat')) && ((!this.feed.ready && chat.timeline.speechDraft) || chat.sending?.some(s => !s.failed) ||
      chat.timeline.position.watermark < mark.commitSequence)));
    const alerts = dirty('inbox') || this.inboxRetry;
    const preferences = !alerts && dirty('notifications');
    const roster = dirty('roster') || this.rosterRetry;
    const bindings = visible && (dirty('bindings') || this.bindingRetry);
    const statuses = visible && (roster || dirty('status') || this.statusRetry);
    const manage = visible && (settings || dirty('manage') || (dirty('usage') && this.route.page === 'stats'));
    const tasks = visible && (settings || dirty('tasks'));
    if (visible && !bindings) this.ensureCatalog(company);
    if (visible && !statuses) void this.readStartQueue();
    // 先占本次读的时间。读到一半又开了别的设置页或收到了操作回执，不能吃掉新的刷新请求。
    if (settings || accounts) this.nextSettingsRead = now + settingsMs;
    if (plugins) this.nextPluginRead = now + catalogMs;
    const [organization, workers] = await Promise.all([
      roster ? t('organization', this.readOrganization(company)) : undefined,
      roster && !legacy ? t('workers', this.readWorkers(company)) : watermark,
      foreground,
      needChat && (!foreground || restarted) ? t('chat', this.readChat(roleId)) : undefined,
      visible && this.route.page === 'chat' && !needChat && chat && this.dispatchRetry.has(roleId) ? this.readDispatches(chat) : undefined,
      alerts ? t('inbox', this.readAlerts(company, dirty('notifications') || this.inboxRetry)) :
        preferences ? t('notifications', this.readNotifications(company).then(ok => { if (!ok) this.inboxRetry = true; })) : undefined,
      bindings ? t('agents', this.readAgents(company)) : undefined,
      tasks ? t('assignment', this.readAssignment(company, roleId)) : undefined,
      accounts ? t('accounts', this.readAccountSettings(company)) : undefined,
      manage ? t('manage', this.readManage(company, settings)) : undefined,
    ] as const);
    // 只认可在其他读取之前取得的水位。后到的 Worker / 岗位回执可能已领先。
    if (roster) this.rosterRetry = !organization || workers === undefined;
    if (mark) this.mark = mark;
    if (visible && !windowHidden()) {
      const latest = this.company ?? company;
      await Promise.all([
        statuses ? t('occupancy', this.readOccupancy(latest, workers ?? watermark,
          scoped && !roster && !this.statusRetry ? frame.roleIds : undefined)) : undefined,
        plugins ? t('pluginsAndTemplates', this.readPluginsAndTemplates(latest)) :
          roster || (legacy && this.route.page === 'org') ? this.refreshOrgCharts(latest) : undefined,
      ]);
      if (this.firstRound) {
        reportTiming(this.firstRound.segment, performance.now() - this.firstRound.clicked);
        this.firstRound = undefined;
      }
      if (roster) this.prefetched = false;
      if ((!scoped || roster) && !this.prefetched && !this.again && !this.timelineReads.size) void this.prefetch();
    }
    // 空闲核对没有新数据时，不让整个 React 树每 1.5 秒重画一次。
    if (roster || alerts || preferences || bindings || statuses || plugins || accounts || manage || tasks || needChat) {
      this.world.now = now;
      this.changed();
    }
  }

  /** 引擎重启或恢复较旧的数据库时，提交号可能重用。旧请求和旧页都不能跨代复用。 */
  private resetReader() {
    this.readerGeneration = ++this.ticket;
    this.landed.clear();
    this.timelineReads.clear();
    this.following?.stop();
    this.following = undefined;
    this.world.occupancy.clear();
    this.world.approvals.clear();
    this.world.dispatches = new Map();
    this.world.dispatchesWorked?.clear();
    this.world.dispatchBaselines?.clear();
    this.invalidateCatalog();
    this.draftSeq.clear();
    this.draftTicket.clear();
    this.agentPages = new InboxPages();
    this.systemPages = new InboxPages();
    for (const chat of this.chats.values()) {
      delete chat.timeline.historyTag;
      delete chat.timeline.speechDraft;
      delete chat.olderPages;
    }
  }

  private async readAlerts(company: CreatedOrganization, preferences = true) {
    const [inbox, notifications] = await Promise.all([
      this.readInbox(company), preferences ? this.timedRead('notifications', this.readNotifications(company)) : true,
    ]);
    this.inboxRetry = !inbox || !notifications;
  }

  // ---------- 推送：当前对话的岗位 ----------

  /** 订上当前对话的岗位（不在对话页就不订）；已经订着它就不动 */
  private watch(draftDeltas = true) {
    if (windowHidden() && !this.following) return;
    const roleId = this.route.page === 'chat' ? this.route.roleId : '';
    if (this.following?.roleId === roleId) return;
    this.following?.stop();
    this.following = undefined;
    const role = this.address(roleId);
    if (!role) return;
    // 从读过的那一版往后推；还没读过就从头推，头一下等于补读一遍
    const after = this.chats.get(roleId)?.timeline.position.watermark ?? 0;
    const watching: NonNullable<RealDesk['following']> = { roleId, stop: () => {} };
    this.following = watching;
    let received = false;
    watching.stop = desk.mail().follow(
      role,
      'owner',
      after,
      (update) => {
        if (this.following !== watching) return;
        received = true;
        if (update.itemIds?.length) void this.refresh('inbox');
        if (windowHidden()) {
          delete watching.base;
          return;
        }
        let cleared = false;
        if (update.draftCleared) {
          const chat = this.chats.get(roleId);
          if (chat) {
            this.draftTicket.set(roleId, ++this.ticket);
            cleared = this.clearDraft(chat);
            if (cleared) this.draftChanged();
          }
          delete watching.base;
        } else if (update.speechDraft || update.speechAppend) {
          const base = update.speechDraft ?? appendDraft(watching.base, update.speechAppend!);
          if (!base) {
            // 漏帧后从新订阅取得整段。旧流的后续增量、清空和结束通知一律忽略。
            this.following = undefined;
            watching.stop();
            this.watch();
            void this.refresh('chat');
            return;
          }
          watching.base = base;
          watching.receivedAt = ++this.ticket;
          if (this.draft(roleId, { speechDraft: base }, watching.receivedAt)) this.draftChanged();
        }
        const changed = update.roundsChanged || update.messages.length || update.deliveries.length ||
          update.roundReplies?.length || update.itemIds?.length || update.blindReplies?.length;
        if (changed || cleared) void this.refresh('chat');
      },
      (error) => {
        // 即使世界水位没变，断线期间也可能漏掉草稿。
        if (this.following === watching) {
          this.following = undefined;
          if (draftDeltas && !received && (error?.code === 'INVALID_ARGUMENT' || error?.code === 'PROTOCOL_UNSUPPORTED')) {
            this.watch(false);
            return;
          }
          this.catchUp = true;
          this.scheduleRecovery();
        }
      },
      draftDeltas,
    );
  }

  private clearDraft(chat: ChatWorld) {
    const visible = !!chat.timeline.speechDraft;
    delete chat.timeline.speechDraft;
    const seen = this.draftSeq.get(chat.roleId);
    if (seen && !seen.closed) this.draftSeq.set(chat.roleId, { ...seen, text: '', closed: true });
    return visible;
  }

  private draft(roleId: string, update: { speechDraft?: SeenDraft }, pushedAt?: number) {
    const chat = this.chats.get(roleId);
    const d = update.speechDraft;
    if (!chat || !d) return false;
    const current = chat.timeline.entries.findLast(e => e.kind === 'round' && e.round.roundId === d.roundId);
    if (current?.kind !== 'round' || (current.state !== 'inRound' && current.state !== 'starting')) return false;
    if (d.attemptId && current.round.attemptId !== d.attemptId) return false;
    const incoming = { ...d, attemptId: current.round.attemptId };
    if (staleDraft(incoming, this.draftSeq.get(roleId))) return false;
    const prior = chat.timeline.speechDraft;
    if (prior?.attemptId === incoming.attemptId && prior.sequence === incoming.sequence && prior.text === incoming.text) return false;
    chat.timeline.speechDraft = incoming;
    this.draftSeq.set(roleId, incoming);
    if (pushedAt !== undefined) this.draftTicket.set(roleId, pushedAt);
    return true;
  }

  /** 推送与切岗合并到下一次首屏读。慢状态和派单查询不占用对话的读取位置。 */
  private async pull() {
    const roleId = this.route.roleId;
    const role = this.address(roleId);
    if (!role || windowHidden() || this.route.page !== 'chat') return;
    if (this.timelineReads.has(roleId)) {
      this.pullAgain.add(roleId);
      return;
    }
    const chat = this.readChat(roleId);
    if (!this.statusReads.has(roleId)) {
      this.statusReads.add(roleId);
      void this.readStatus([role]).then(() => {
        if (this.route.page !== 'chat' || this.route.roleId !== roleId || windowHidden()) return;
        this.world.now = Date.now();
        this.changed();
      }).catch(error => reportFault(error, 'pull')).finally(() => this.statusReads.delete(roleId));
    }
    await chat.catch(error => reportFault(error, 'pull'));
  }

  /** 这一遍读回来的东西还能不能用：同一个 key 已经用上了更晚发出去的那遍，就扔掉 */
  private fresh(key: string, seq: number) {
    if (seq < (this.landed.get(key) ?? this.readerGeneration)) return false;
    this.landed.set(key, seq);
    return true;
  }

  /** 创建回执没有完整结构，首屏和世界发生变化时补上业务、岗位、上下级和岗位设置。 */
  private async readOrganization(company: CreatedOrganization) {
    const { deviceId, instanceId } = company.world;
    const query = (params: { worldId?: string }) =>
      desk.organization().query({ method: 'organization.read', target: { deviceId, instanceId }, params });
    let read = await query(desk.runtime()?.followWorld ? { worldId: company.world.worldId } : {});
    if (!read.ok && desk.runtime()?.followWorld && unsupportedBatch(read.error)) read = await query({});
    if (!read.ok) return;
    const snapshot = read.value as World['organization'];
    const mine = snapshot.worlds.find((c) => sameWorld(c.world, company.world));
    if (!mine) return;
    this.company = mine;
    this.checkPlacements(mine);
    this.world.organization = { ...snapshot, worlds: [mine] };
    return true;
  }

  async previewWorkerClose(roleId: string, signal: AbortSignal) {
    const worker = this.world.workers.workers.find(w => w.worker.role.roleId === roleId && !w.worker.archived);
    if (!worker || !this.company || !sameWorld(this.company.world, worker.worker.role)) return impactUnavailable;
    const roles = this.company.roles;
    return workerClosePreview(desk.work(), worker.worker.role, other =>
      roles.find(r => sameRole(r.address, other))?.displayName ?? other.roleId.slice(0, 8), signal);
  }

  /** 停靠栏开着时读当前岗位最近一单：assignments.list 取最后一单，再 assignments.read 读接单、交货 */
  private async readAssignment(company: CreatedOrganization, roleId: string) {
    const role = this.address(roleId);
    if (!role || this.route.dock !== 'assignment' || this.route.page !== 'chat') return;
    const query = (params: { latestOnly?: true }) =>
      desk.work().query({ method: 'assignments.list', target: role, params } as never);
    let list = await query(desk.runtime()?.followWorld ? { latestOnly: true } : {});
    if (!list.ok && desk.runtime()?.followWorld && unsupportedBatch(list.error)) list = await query({});
    if (!list.ok) return;
    const result = list.value as { latestAssignmentId?: string; assignments: { assignmentId: string }[] };
    const assignmentId = result.latestAssignmentId ?? result.assignments.at(-1)?.assignmentId;
    if (!assignmentId) return void this.assignments.delete(roleId);
    const read = await desk.work().query({ method: 'assignments.read', target: company.world, params: { assignmentId } } as never);
    if (read.ok) this.assignments.set(roleId, read.value as unknown as World['assignment']);
  }

  /** 通知偏好有独立的提交信号。 */
  private async readNotifications(company: CreatedOrganization) {
    const x = await desk.collaboration().query({ method: 'notifications.status', target: company.world, params: {} });
    if (x.ok) {
      this.manage.notifications = x.value as NotificationStatus;
      delete this.manage.errors.notifications;
    } else this.manage.errors.notifications = `无法读取通知设置：${errorText(x.error)}`;
    return x.ok;
  }

  /**
   * 岗位用的 Agent（agents.bindings）：没选的对话里出“未连接”卡，不用等唤醒它失败才知道。
   * 桌面视图一次返回登录引用和模型配置。旧版引擎分两次读取并核对代次。
   * 各家能选的权限模式在 agents.list 里
   */
  private catalogPending: object | undefined;
  private catalogStartedAt = 0;
  private catalogBackoff = 30_000;
  private catalogRefreshAt = 0;
  private bindingRead = 0;

  private invalidateCatalog() {
    this.catalogPending = undefined;
    this.catalogRefreshAt = 0;
    this.catalogBackoff = 30_000;
    delete this.world.permissionModes;
    publishAgentModels([]);
  }

  private ensureCatalog(company: CreatedOrganization) {
    // 登录和权限表独立于岗位绑定，正常读岗位不重复拉完整目录。
    if (!this.catalogPending && Date.now() >= this.catalogRefreshAt) {
      const request = {};
      this.catalogPending = request;
      this.catalogStartedAt = Date.now();
      this.catalogRefreshAt = Number.POSITIVE_INFINITY;
      void this.readPermissionCatalog(company, request)
        .catch(error => { console.error('读取权限模式失败', error); return undefined; })
        .then(complete => {
          if (this.catalogPending !== request) return;
          this.catalogPending = undefined;
          // 首次读取断线时下一次核对就重试，目录缺项或持续失败时退避。
          if (!complete && this.catalogRefreshAt !== 0) {
            const delay = complete === undefined && this.catalogBackoff === 30_000 ? pollMs : this.catalogBackoff;
            this.catalogRefreshAt = Date.now() + delay;
          }
          this.catalogBackoff = complete ? 30_000 : Math.min(600_000, this.catalogBackoff * 4);
          if (this.feed.ready && !complete && !this.reading) this.scheduleRecovery();
        });
    }
  }

  private async readAgents(company: CreatedOrganization) {
    type Row = { role: RoleAddress; source: AgentSource; bindingVersion: number; occupancyGeneration: number; scope: ExecutionScope };
    type Chosen = { agent?: { driverId: string }; model?: string | null; reasoningEffort?: string | null; permissionMode?: string | null };
    this.ensureCatalog(company);
    this.bindingRetry = true;
    const read = ++this.bindingRead;
    const combined = desk.runtime()?.followWorld
      ? await desk.harness().query({ method: 'agents.bindings', target: company.world, params: { view: 'desktop' } })
      : undefined;
    const [plain, chosen] = combined && (combined.ok || !unsupportedBatch(combined.error))
      ? [combined, combined] : await Promise.all([
      desk.harness().query({ method: 'agents.bindings', target: company.world, params: {} }),
      desk.harness().query({ method: 'agents.bindings', target: company.world, params: { view: 'agents' } }),
    ]);
    if (read !== this.bindingRead || company.world.worldId !== this.company?.world.worldId) return;
    if (plain.ok && chosen.ok) {
      const { roles } = plain.value as { roles: (Row & { loginRef?: string; selection?: { accountRef: string } })[] };
      const agents = new Map((chosen.value as { roles: (Row & Chosen)[] }).roles.map((r) => [r.role.roleId, r] as const));
      // Do not combine an older login with a newer model if the two snapshots straddle a write.
      if (roles.length !== agents.size || roles.some(r => {
        const chosen = agents.get(r.role.roleId);
        return !chosen || chosen.bindingVersion !== r.bindingVersion || chosen.occupancyGeneration !== r.occupancyGeneration ||
          chosen.role.worldId !== r.role.worldId || chosen.role.instanceId !== r.role.instanceId || chosen.role.deviceId !== r.role.deviceId;
      })) return;
      // An uncovered driver must still get a chance to populate its menu.
      if (!this.catalogPending && this.catalogRefreshAt === Number.POSITIVE_INFINITY &&
          [...agents.values()].some(a => a.agent && !this.world.permissionModes?.has(a.agent.driverId))) {
        this.catalogRefreshAt = Date.now() + this.catalogBackoff;
        this.catalogBackoff = Math.min(600_000, this.catalogBackoff * 4);
      }
      const switched = roles.some(r => {
        const previous = this.world.seats?.get(r.role.roleId);
        return previous && (previous.loginRef !== (r.loginRef ?? r.selection?.accountRef) ||
          previous.driverId !== agents.get(r.role.roleId)?.agent?.driverId);
      });
      this.bindingRetry = false;
      delete this.world.bindingFailed;
      this.world.agents = new Map(roles.map((r) => [r.role.roleId, r.source]));
      this.world.seats = new Map(
        roles.map((r) => {
          const a = agents.get(r.role.roleId);
          const loginRef = r.loginRef ?? r.selection?.accountRef;
          const seat: AgentSeat = {
            bindingVersion: r.bindingVersion,
            occupancyGeneration: r.occupancyGeneration,
            scope: r.scope,
            ...(a?.agent ? { driverId: a.agent.driverId } : {}),
            ...(loginRef ? { loginRef } : {}),
            ...(a?.model ? { model: a.model } : {}),
            ...(a?.reasoningEffort ? { reasoningEffort: a.reasoningEffort } : {}),
            ...(a?.permissionMode ? { permissionMode: a.permissionMode } : {}),
          };
          return [r.role.roleId, seat];
        }),
      );
      if (switched) {
        this.invalidateCatalog();
        if (!windowHidden()) this.ensureCatalog(company);
      }
      this.changed();
    } else if (!this.world.seats) {
      this.world.bindingFailed = true;
      this.changed();
    }
  }

  private async readPermissionCatalog(company: CreatedOrganization, request: object) {
    const listed = await desk.harness().query({ method: 'agents.list', target: company.world, params: { view: 'agents' } });
    if (this.catalogPending === request && listed.ok && this.company && sameWorld(company.world, this.company.world)) {
      const { catalog = [] } = listed.value as { catalog?: { agent: { driverId: string }; models?: AgentModelTable }[] };
      publishAgentModels(catalog);
      const available = new Map(
        catalog.flatMap((c) => {
          if (c.models?.state !== 'listed' || c.models.stale) return [];
          const modes = (c.models.permissionModes ?? []).map((mode) => permissionMode(c.agent.driverId, mode));
          return modes.length ? [[c.agent.driverId, modes] as const] : [];
        }),
      );
      this.world.permissionModes = available;
      this.changed();
      return !!available.size && [...(this.world.seats?.values() ?? [])].every(seat => !seat.driverId || available.has(seat.driverId));
    }
    return undefined;
  }

  private async readWorkers(company: CreatedOrganization) {
    const previous = this.world.workers.workers;
    const includeRoleIds = previous.filter(({ worker }) => worker.role.roleId === this.route.roleId ||
      this.handoffs.get(worker.role)).map(({ worker }) => worker.role.roleId);
    const query = (params: { activeOnly?: boolean; includeRoleIds?: string[] }) =>
      desk.work().query({ method: 'organization.listWorkers', target: company.world, params });
    const scoped = desk.runtime()?.followWorld && includeRoleIds.length <= 256;
    let page = await query(scoped ? { activeOnly: true, ...(includeRoleIds.length && { includeRoleIds }) } : {});
    if (!page.ok && scoped && unsupportedBatch(page.error)) page = await query({});
    if (!page.ok || !this.company || !sameWorld(company.world, this.company.world)) return;
    this.world.workers = page.value as unknown as World['workers'];
    const live = new Set(this.world.workers.workers.map(({ worker }) => worker.role.roleId));
    for (const { worker } of previous) {
      if (!live.has(worker.role.roleId)) this.world.occupancy.delete(worker.role.roleId);
    }
    return this.world.workers.position?.watermark;
  }

  private async readOccupancy(company: CreatedOrganization, watermark?: number, changedRoles?: string[]) {
    // The worker list and the roster may be from different refreshes. Never
    // substitute a same-named role from another world in a local batch.
    const world = company.world ?? this.company?.world;
    if (!world) return;
    const roles = new Map<string, RoleAddress>();
    for (const { address } of company.roles) if (sameWorld(address, world)) roles.set(address.roleId, address);
    for (const { worker } of this.world.workers.workers) {
      if (sameWorld(worker.role, world)) roles.set(worker.role.roleId, worker.role);
    }
    const affected = changedRoles?.length ? new Set(changedRoles) : undefined;
    const stale = [...roles.values()].filter(role => {
      if (affected && !affected.has(role.roleId)) return false;
      const known = this.world.occupancy.get(role.roleId);
      return watermark === undefined || known?.commitSequence !== watermark || !sameRole(known.role, role);
    });
    this.statusRetry = false;
    if (!stale.length) return;
    // A pending handoff needs the receipt for its exact id. The ordinary status
    // snapshot only describes the current handoff, which may already differ.
    const tracked: RoleAddress[] = [];
    const batch: RoleAddress[] = [];
    for (const role of stale) (this.handoffs.get(role) ? tracked : batch).push(role);
    if (batch.length === 1) tracked.push(batch.pop()!);
    const reads = tracked.length ? [this.readStatus(tracked)] : [];
    for (let i = 0; i < batch.length; i += 256) reads.push(this.readStatusBatch(world, batch.slice(i, i + 256)));
    await Promise.all(reads);
    this.statusRetry = stale.some(role => {
      const known = this.world.occupancy.get(role.roleId);
      return !known || !sameRole(known.role, role) || known.commitSequence < (watermark ?? 0);
    });
  }

  private async readStatusBatch(world: WorldAddress, roles: RoleAddress[]) {
    const seq = ++this.ticket;
    const roleIds = roles.map(r => r.roleId) as [string, ...string[]];
    const read = await desk.work().query({ method: 'occupancy.statuses', target: world, params: { roleIds } }).catch(() => undefined);
    if (windowHidden() || !this.company || !sameWorld(world, this.company.world) ||
        (read && !read.ok && !unsupportedBatch(read.error))) return;
    const statuses = read?.ok && Array.isArray(read.value?.statuses) ? read.value.statuses : [];
    const byRole = new Map<string, OccupancyStatus>();
    for (const status of statuses) {
      if (validStatus(status) && sameWorld(status.role, world)) byRole.set(status.role.roleId, status);
    }
    const missing = [];
    for (const role of roles) {
      const status = byRole.get(role.roleId);
      if (status) this.applyStatus(role, undefined, status, seq);
      else if ((this.landed.get(`status:${role.roleId}`) ?? 0) <= seq) missing.push(role);
    }
    if (missing.length) await this.readStatus(missing);
    if (!byRole.size) return;
    this.trackDispatchWork();
    if (roles.some(r => r.roleId === this.route.roleId)) void this.readStartQueue();
  }

  private applyStatus(role: RoleAddress, tracked: WatchedHandoff | undefined, status: OccupancyStatus, seq: number) {
    if (!sameRole(role, status.role) || !this.company || !sameWorld(role, this.company.world) || this.handoffs.get(role) !== tracked) return;
    const previous = this.world.occupancy.get(role.roleId);
    if (previous && sameRole(previous.role, role) && previous.commitSequence > status.commitSequence) return;
    if (!this.fresh(`status:${role.roleId}`, seq)) return;
    this.world.occupancy.set(role.roleId, status);
    this.observeHandoff(role, tracked, status);
  }

  private async readStatus(roles: RoleAddress[]) {
    const seq = ++this.ticket;
    const requests = roles.map(role => this.handoffs.get(role));
    const reads = await Promise.all(roles.map((role, index) => {
      const tracked = requests[index];
      return desk.work().query({ method: 'occupancy.status', target: role, params: tracked ? { handoffId: tracked.id } : {} }).catch(() => undefined);
    }));
    reads.forEach((r, i) => {
      const role = roles[i];
      if (r?.ok && role && validStatus(r.value)) this.applyStatus(role, requests[i], r.value, seq);
    });
    this.trackDispatchWork();
    if (roles.some(r => r.roleId === this.route.roleId)) void this.readStartQueue();
  }

  private observeHandoff(role: RoleAddress, tracked: WatchedHandoff | undefined, status: OccupancyStatus) {
    const summary = status.summaryHandoff;
    const generation = status.occupancyGeneration ?? 0;
    const notes = this.world.handoffNotices ??= new Map();
    if (!summary) {
      if (tracked && generation > tracked.generation) {
        this.handoffs.set(role);
        notes.delete(role.roleId);
      } else if (tracked) {
        // A successful targeted read found neither a running handoff nor its receipt.
        // An offline read never reaches this branch. Do not leave the controls locked.
        this.handoffs.set(role);
        notes.set(role.roleId, { pending: false, text: '未查到交接回执，请核对当前 Agent' });
      }
      return;
    }
    if (tracked && summary.handoffId !== tracked.id) return;
    const notice = handoffNotice(summary);
    if (notice.pending) {
      this.handoffs.set(role, { id: summary.handoffId, generation });
      notes.set(role.roleId, notice);
      return;
    }
    if (!tracked) return;
    this.handoffs.set(role);
    // A newer binding wins even when a previous request finishes after reconnecting.
    if (generation > (summary.occupancyGeneration ?? tracked.generation)) {
      notes.delete(role.roleId);
      return;
    }
    notes.set(role.roleId, notice);
    this.say({ tone: summary.phase === 'failed' ? 'error' : 'ok', text: notice.text });
    if (summary.phase === 'applied' && this.company)
      void this.readAgents(this.company).catch(error => reportFault(error, 'handoff-bindings'));
  }

  private capacityPending = false;
  private nextCapacityRead = 0;

  // 只查当前对话的本机启动。容量采样可能慢，不阻塞时间线、状态和推送。
  private async readStartQueue() {
    const roleId = this.route.roleId;
    const attempt = this.world.occupancy.get(roleId)?.attempt;
    const world = this.company?.world;
    const launchId = attempt?.tree?.launchId;
    if (this.route.page !== 'chat' || !world || !launchId || attempt?.state !== 'starting' ||
        attempt.binding.execution.deviceId !== world.deviceId || attempt.binding.execution.instanceId !== world.instanceId) {
      delete this.world.waitingLaunch;
      this.nextCapacityRead = 0;
      return;
    }
    if (this.capacityPending || Date.now() < this.nextCapacityRead || windowHidden()) return;
    this.capacityPending = true;
    this.nextCapacityRead = Date.now() + 3000;
    const attemptId = attempt.binding.round.attemptId;
    const { deviceId, instanceId } = world;
    let queued = false;
    try {
      const answer = await desk.harness().query({ method: 'occupancy.capacity', target: { deviceId, instanceId }, params: {} });
      if (answer.ok) {
        const sample = answer.value as CapacityStatus;
        queued = sample.execution.deviceId === deviceId && sample.execution.instanceId === instanceId &&
          sample.queuedLaunchIds.includes(launchId);
      }
    } catch (error) {
      reportFault(error, 'occupancy.capacity');
    } finally {
      this.capacityPending = false;
    }
    const current = this.world.occupancy.get(roleId)?.attempt;
    if (this.route.roleId !== roleId || this.route.page !== 'chat' || current?.state !== 'starting' ||
        current.binding.round.attemptId !== attemptId || current.tree?.launchId !== launchId) return;
    if (queued) this.world.waitingLaunch = { attemptId, launchId };
    else delete this.world.waitingLaunch;
    this.changed();
  }

  /** 记录每张派单的目标岗位是否已经开过工（见过运行，或出现不同于派单初见基线的新 attemptId） */
  private trackDispatchWork() {
    const dispatches = this.world.dispatches;
    if (!dispatches?.size) return;
    const worked = (this.world.dispatchesWorked ??= new Set());
    const baselines = (this.world.dispatchBaselines ??= new Map());
    for (const [assignmentId, a] of dispatches) {
      if (worked.has(assignmentId)) continue;
      const to = a.state?.assignee ?? a.claim?.claimant.role ?? a.assignment.offeredTo;
      const status = to && this.world.occupancy.get(to.roleId);
      if (!to || !status || !sameRole(status.role, to)) continue;
      const attempt = status.attempt;
      const attemptId = attempt?.binding?.round?.attemptId ?? null;
      const running = attempt?.state === 'starting' || attempt?.state === 'inRound';
      if (running) {
        worked.add(assignmentId);
        continue;
      }
      if (!baselines.has(assignmentId)) {
        baselines.set(assignmentId, attemptId);
      } else if (attemptId !== null && attemptId !== baselines.get(assignmentId)) {
        worked.add(assignmentId);
      }
    }
  }

  private agentPages = new InboxPages<InboxItem>();
  private systemPages = new InboxPages<SystemMessage>();

  private async readInbox(company: CreatedOrganization) {
    const { world } = company;
    const [agent, system] = await Promise.all([
      this.agentPages.read(world, async cursor => {
        const page = await desk.owner().inboxList(world, cursor === undefined ? {} : { cursor });
        if (!page.ok) return page.error?.code === 'ACCESS_DENIED' ? 'denied' : undefined;
        return { rows: page.value.items, position: page.value.position };
      }),
      this.systemPages.read(world, async cursor => {
        const page = await desk.owner().systemMessages(world, cursor === undefined ? {} : { cursor });
        if (!page.ok) return page.error?.code === 'ACCESS_DENIED' ? 'denied' : undefined;
        return { rows: page.value.messages, position: page.value.position };
      }).catch(() => undefined),
    ]);
    if (!this.company || !sameWorld(this.company.world, world)) return;
    if (system !== undefined) this.world.systemMessages = system;
    if (!agent) return;
    const approvals = this.world.approvals;
    const ids = new Set(agent.filter(item => item.kind === 'approval').map(item => item.itemId));
    for (const id of approvals.keys()) if (!ids.has(id)) approvals.delete(id);
    this.world.inbox = { ...this.world.inbox, items: agent };
    // A resolved item can still have the previous pending card. Re-read it until the decision is known.
    let complete = system !== undefined;
    await Promise.all(agent.filter(item => {
      if (!ids.has(item.itemId)) return false;
      const cached = approvals.get(item.itemId);
      return item.status === 'open' || !cached || cached.approval.state === 'pending';
    }).map(async item => {
      const card = await desk.approval().approval(world, { itemId: item.itemId });
      if (!this.company || !sameWorld(this.company.world, world)) return;
      if (card.ok) approvals.set(item.itemId, card.value as unknown as ApprovalCard);
      else if (card.error?.code === 'ACCESS_DENIED') approvals.delete(item.itemId);
      else complete = false;
    }));
    return complete;
  }

  /** 翻页只前插，不覆盖正在接收的最新页。刷新先校验首屏，水位变了才沿游标重读。 */
  async earlier(roleId: string) {
    const chat = this.chats.get(roleId);
    const role = this.address(roleId);
    const cursor = chat?.timeline.position.nextCursor;
    if (!chat || !role || !cursor || chat.paging || windowHidden()) return;
    const base = chat.timeline;
    chat.paging = true;
    this.changed();
    try {
      const result = await desk.originals().timeline(role, { cursor });
      if (this.chats.get(roleId) !== chat || (base !== chat.timeline &&
          base.position.connectionGeneration !== chat.timeline.position.connectionGeneration)) return;
      if (!result.ok) return this.chatReadFailed(chat, result.error);
      if (chat.timeline.position.nextCursor !== cursor) return;
      const page = result.value as Timeline;
      if (!sameSnapshot(chat.timeline, page)) delete chat.timeline.historyTag;
      (chat.olderPages ??= []).push(pageBounds(cursor, page));
      chat.timeline.entries = [...page.entries, ...chat.timeline.entries];
      delete chat.timeline.position.nextCursor;
      if (page.position.nextCursor) chat.timeline.position.nextCursor = page.position.nextCursor;
      this.pageCount.set(roleId, (this.pageCount.get(roleId) ?? 1) + 1);
      await this.readDispatches(chat);
    } catch (error) {
      reportFault(error, 'timeline');
    } finally {
      delete chat.paging;
      this.changed();
      if (this.route.roleId === roleId) void this.pull();
    }
  }

  /** 只重读眼前的对话。与后台刷新共用正在进行的读取，保留错误直到真正恢复。 */
  async retryChat() {
    const roleId = this.route.roleId;
    const chat = this.chats.get(roleId);
    if (!chat?.error || chat.loading || chat.paging || !this.address(roleId) || this.route.page !== 'chat' || windowHidden()) return;
    chat.loading = true;
    this.changed();
    await this.readChat(roleId);
  }

  private chatReadFailed(chat: ChatWorld, error?: CommandError) {
    const { roleId } = chat;
    if (error?.code === 'ACCESS_DENIED' || error?.code === 'INSTANCE_MISMATCH' || error?.code === 'PEER_IDENTITY_MISMATCH') {
      // 已经失去访问权的快照不能再作为旧数据展示或参与差量读取。
      chat.timeline = emptyChat(roleId).timeline;
      delete chat.latestPageSize;
      delete chat.latestCursor;
      delete chat.olderPages;
      this.draftSeq.delete(roleId);
      this.draftTicket.delete(roleId);
      if (this.following?.roleId === roleId) {
        this.following.stop();
        this.following = undefined;
      }
      delete chat.deliveryStates;
      this.pageCount.delete(roleId);
    }
    delete chat.loading;
    const reason = error && (worldErrors[error.code] ?? errorText(error));
    const status = this.pageCount.has(roleId) ? '对话未同步，当前显示上次加载的内容' : '对话加载失败';
    chat.error = reason ? `${status}。${reason}` : `${status}，请稍后重试`;
    if (this.route.page === 'chat' && this.route.roleId === roleId) this.changed();
  }

  private readChat(roleId: string, ahead = false) {
    const pending = this.timelineReads.get(roleId);
    if (pending) return pending;
    const release = () => {
      if (this.timelineReads.get(roleId) !== read) return;
      this.timelineReads.delete(roleId);
      if (this.pullAgain.delete(roleId) && this.route.roleId === roleId) void this.pull();
    };
    const read = this.loadChat(roleId, ahead, release).finally(release);
    this.timelineReads.set(roleId, read);
    return read;
  }

  // A draft can finish without advancing the durable watermark. A newer
  // push arriving during this read still takes precedence over an empty page.
  private applyLiveDraft(chat: ChatWorld, roleId: string, page: Timeline, seq: number) {
    if ((this.draftTicket.get(roleId) ?? 0) > seq) return;
    // The first push can arrive before the read that introduces its round.
    const stream = this.following;
    if (stream?.roleId === roleId && stream.base && stream.receivedAt && stream.receivedAt > seq &&
        this.draft(roleId, { speechDraft: stream.base }, stream.receivedAt)) return;
    if (page.speechDraft) this.draft(roleId, page);
    else this.clearDraft(chat);
  }

  private async loadChat(roleId: string, ahead: boolean, release: () => void): Promise<void> {
    const role = this.address(roleId);
    if (!role || (!ahead && this.route.page !== 'chat')) return;
    const chat = this.chatOf(roleId);
    const seq = ++this.ticket;
    // Supersede old history immediately. It may land while this head is in flight.
    this.fresh(`chat:${roleId}`, seq);
    const limit = this.pageCount.get(roleId) ?? 1;
    let base = chat.timeline;
    const current = () => this.chats.get(roleId) === chat && chat.timeline === base && this.landed.get(`chat:${roleId}`) === seq;
    const pages: Timeline[] = [];
    const prior = base.entries;
    const older: NonNullable<ChatWorld['olderPages']> = [];
    let retained = chat.olderPages;
    let end = prior.length;
    let cursor: string | undefined;
    do {
      const bounds = cursor ? retained?.[pages.length - 1] : undefined;
      const count = cursor ? bounds?.count ?? 0 : chat.latestPageSize ?? end;
      const ifTag = cursor ? bounds?.cursor === cursor ? bounds.tag : undefined : chat.timeline.historyTag;
      if (cursor && !ifTag) retained = undefined;
      const start = end - count;
      let result;
      try {
        result = await desk.originals().timeline(role, { ...(cursor && { cursor }), ...(ifTag && { ifTag }) });
      } catch (reason) {
        reportFault(reason, 'timeline');
        if (current()) this.chatReadFailed(chat);
        return;
      }
      if (!current()) return;
      if (!result.ok) return this.chatReadFailed(chat, result.error);
      // 翻页撤权会换掉整份时间线，先前发出的请求不能把旧内容写回。
      if (windowHidden()) return;
      let page = result.value as Timeline;
      if (!cursor && (page.unchanged || (limit > 1 && ifTag && page.historyTag === ifTag && sameSnapshot(chat.timeline, page)))) {
        if (!ifTag || ifTag !== page.historyTag || chat.timeline.historyTag !== ifTag ||
            limit !== (this.pageCount.get(roleId) ?? 1) || !this.fresh(`chat:${roleId}`, seq)) return;
        const recovered = chat.loading || chat.error;
        delete chat.loading;
        delete chat.error;
        chat.timeline.position.watermark = page.position.watermark;
        const previous = chat.timeline.speechDraft;
        this.applyLiveDraft(chat, roleId, page, seq);
        if (this.route.roleId === roleId && this.route.page === 'chat') {
          if (recovered) this.changed();
          else if (previous !== chat.timeline.speechDraft) this.draftChanged();
        }
        release();
        await this.readDispatches(chat);
        return;
      }
      if (page.unchanged) {
        if (!bounds || !ifTag || page.historyTag !== ifTag || start < 0) return;
        page = { ...page, entries: prior.slice(start, end), position: {
          ...page.position, ...(bounds.next && { nextCursor: bounds.next }),
        } };
      } else if (page.entryOrder) {
        if (!ifTag || (!cursor && chat.timeline.historyTag !== ifTag)) return;
        let next = 0;
        // 每个索引只允许引用该游标的旧页，不能越界取到相邻页的内容。
        const restored = page.entryOrder.map(i => i === -1 ? page.entries[next++] : i >= 0 && i < count ? prior[start + i] : undefined);
        if (next !== page.entries.length || restored.some(entry => !entry)) {
          // Never publish a partial list. Retry once without the base tag.
          delete chat.timeline.historyTag;
          delete chat.olderPages;
          return this.loadChat(roleId, ahead, release);
        }
        page = { ...page, entries: restored as Timeline['entries'] };
      }
      end = start;
      if (cursor) older.push(pageBounds(cursor, page));
      pages.push(page);
      cursor = page.position.nextCursor;
      if (pages.length === 1 && cursor && limit > 1) {
        if (limit !== this.pageCount.get(roleId) || !this.fresh(`chat:${roleId}`, seq)) return;
        // Publish the new head before waiting for historical pages. Never
        // recycle a tail across a moved boundary or a writer change. A mixed
        // snapshot has no tag until every page has been checked again.
        const head = pages[0]!;
        const keepTail = chat.latestCursor === cursor && base.position.connectionGeneration === head.position.connectionGeneration;
        if (!keepTail) {
          retained = undefined;
          delete chat.olderPages;
        }
        const prior = keepTail ? base.entries.slice(0, base.entries.length - (chat.latestPageSize ?? base.entries.length)) : [];
        const position = { ...head.position };
        if (keepTail) {
          if (base.position.nextCursor) position.nextCursor = base.position.nextCursor;
          else delete position.nextCursor;
        }
        this.installChat(chat, { entries: [...prior, ...head.entries], position }, head, seq);
        base = chat.timeline;
        release();
      }
    } while (cursor && pages.length < limit);
    // 只补在途状态标签，信件内容、位置和读轮一律来自时间线。
    const latest = pages[0]!;
    const entries = pages.reverse().flatMap(p => p.entries);
    // Current engines include the pending state in the timeline snapshot. Only
    // query legacy rows that lack it, avoiding one extra IPC per conversation.
    const pending = new Set(entries.flatMap(e => e.kind === 'message' && !e.deliveryState &&
      e.status && e.status !== 'consumed' ? [e.value.conversationId] : []));
    if (limit !== (this.pageCount.get(roleId) ?? 1) || !this.fresh(`chat:${roleId}`, seq)) return;
    const position = { ...latest.position };
    if (cursor) position.nextCursor = cursor;
    else delete position.nextCursor;
    const reusable = latest.historyTag && pages.every(page => sameSnapshot(latest, page));
    this.pageCount.set(roleId, pages.length);
    chat.olderPages = older;
    this.installChat(chat, { entries, position, ...(reusable && { historyTag: latest.historyTag }) }, latest, seq);
    release();
    const states = await Promise.all([...pending].map(conversationId =>
      desk.intervention().query({ method: 'conversation.deliveryStatus', target: role, params: { conversationId } })));
    if (chat.timeline.entries !== entries) return;
    chat.deliveryStates = new Map(states.flatMap(s => s.ok ? s.value.messages.map(d => [d.message.messageId, d] as const) : []));
    if (pending.size && this.route.roleId === roleId && this.route.page === 'chat') this.changed();
    await this.readDispatches(chat);
  }

  private installChat(chat: ChatWorld, timeline: Timeline, latest: Timeline, seq: number) {
    const { roleId } = chat;
    const { entries } = timeline;
    const previous = chat.timeline.speechDraft;
    chat.timeline = timeline;
    if (latest.position.nextCursor) chat.latestCursor = latest.position.nextCursor;
    else delete chat.latestCursor;
    chat.latestPageSize = latest.entries.length;
    delete chat.loading;
    delete chat.error;
    delete chat.deliveryStates;
    const seen = this.draftSeq.get(roleId);
    if (previous && entries.some(e => e.kind === 'round' && e.round.attemptId === seen?.attemptId &&
      (e.state === 'starting' || e.state === 'inRound'))) chat.timeline.speechDraft = previous;
    this.applyLiveDraft(chat, roleId, latest, seq);
    if (chat.sending?.length) {
      const known = new Set(entries.flatMap(e => e.kind === 'message' ? [e.value.messageId] : []));
      for (const p of chat.sending) if (known.has(p.messageId) && p.files?.length) adoptPreviews(p.files, p.attachments);
      chat.sending = chat.sending.filter(p => !known.has(p.messageId));
    }
    if (this.route.roleId === roleId && this.route.page === 'chat') {
      this.changed();
      // Subscribe from this watermark without waiting for unrelated startup reads.
      if (!this.following && typeof desk.mail().follow === 'function') this.watch();
    }
  }

  /**
   * 空闲时先读好侧栏里别的岗位（和没收回的临时 Worker）的对话：每整遍读完读一个，没读过的先读。
   * 第一次点开就有东西看（老板 2026-12-08：“打开 Agent 会有一段加载时间”），点开时刷新时间线。
   */
  private async prefetch() {
    if (this.prefetching || !this.company) return;
    const ids = [...this.company.roles.map((r) => r.address.roleId), ...this.world.workers.workers.filter((w) => !w.worker.archived).map((w) => w.worker.role.roleId)];
    const next = ids.find((id) => id !== this.route.roleId && !this.pageCount.has(id));
    if (!next) {
      this.prefetched = true;
      return;
    }
    this.prefetching = true;
    try {
      await this.readChat(next, true);
    } catch (error) {
      reportFault(error, 'prefetch');
    } finally {
      this.prefetching = false;
    }
  }

  /** 本地命令成功后立刻跳过版本校验，先前发出的读不能消费这次刷新。 */
  private invalidateDispatch(assignmentId: string) {
    this.fresh(`dispatch:${assignmentId}`, ++this.ticket);
    this.rereadDispatches.add(assignmentId);
  }

  /** 交货后仍可被别的窗口退回、转派和验收。只批量核对版本，变更时才重读交付历史。 */
  private async readDispatches(chat: ChatWorld) {
    const company = this.company;
    if (!company || windowHidden()) return;
    const known = this.world.dispatches ??= new Map<string, AssignmentView>();
    const seq = ++this.ticket;
    this.dispatchRetry.delete(chat.roleId);
    const ids = new Set([
      ...[...roundIndex(chat.timeline.entries).values()].flatMap(r => [...dispatchedIn(r).values()]),
      ...chat.timeline.entries.flatMap(e => e.kind === 'action' && e.action === 'dispatch' && e.value.causeId ? [e.value.causeId] : []),
    ]);
    const check: string[] = [];
    const load = new Map<string, AssignmentRevision | undefined>();
    for (const id of ids) {
      const cached = known.get(id);
      if (cached?.state?.status === 'withdrawn') continue;
      // Before delivery the queued reason can change independently of task and ownership versions.
      if (!cached || (!cached.deliveries.length && cached.queueVersion === undefined) ||
          this.rereadDispatches.has(id)) load.set(id, undefined);
      else check.push(id);
    }
    const legacy: string[] = [];
    for (let i = 0; i < check.length; i += 256) {
      const assignmentIds = check.slice(i, i + 256) as [string, ...string[]];
      const result = await desk.work().query({ method: 'assignments.revisions', target: company.world, params: { assignmentIds } }).catch(() => undefined);
      if (windowHidden()) return;
      if (result && !result.ok && !unsupportedBatch(result.error)) {
        this.dispatchRetry.add(chat.roleId);
        continue;
      }
      const revisions = result?.ok && Array.isArray(result.value?.revisions) ? result.value.revisions : [];
      const versions = new Map<string, AssignmentRevision>();
      for (const revision of revisions) {
        if (typeof revision?.assignmentId === 'string' && Number.isSafeInteger(revision.version) &&
            Number.isSafeInteger(revision.stateVersion)) versions.set(revision.assignmentId, revision);
      }
      for (const id of assignmentIds) {
        const cached = known.get(id);
        const revision = versions.get(id);
        if (!revision) { legacy.push(id); continue; }
        if (!cached || cached.version !== revision.version || (cached.state?.version ?? 0) !== revision.stateVersion ||
            cached.queueVersion !== revision.queueVersion || cached.progressVersion !== revision.progressVersion ||
            acceptedDeliveryId(cached) !== revision.acceptedDeliveryId) load.set(id, revision);
      }
    }
    // With no revision support, rotate through a bounded number of old cards
    // per conversation. A missing row must not freeze a card or reload all history.
    if (legacy.length) {
      const start = this.legacyDispatchOffset.get(chat.roleId) ?? 0;
      const count = Math.min(4, legacy.length);
      for (let i = 0; i < count; i++) load.set(legacy[(start + i) % legacy.length]!, undefined);
      this.legacyDispatchOffset.set(chat.roleId, (start + count) % legacy.length);
    }
    await Promise.all([...load].map(async ([assignmentId, revision]) => {
      const read = await desk.work().query({ method: 'assignments.read', target: company.world, params: { assignmentId } }).catch(() => undefined);
      if (!read?.ok || !read.value?.assignment || !Array.isArray(read.value.deliveries)) {
        this.dispatchRetry.add(chat.roleId);
        return;
      }
      if (known !== this.world.dispatches || !this.company || !sameWorld(company.world, this.company.world)) return;
      const next = read.value;
      const prior = known.get(assignmentId);
      const state = next.state?.version ?? 0;
      if (next.assignment.assignmentId !== assignmentId || next.version < (revision?.version ?? 0) || state < (revision?.stateVersion ?? 0) ||
          prior?.state?.status === 'withdrawn' || next.version < (prior?.version ?? 0) || state < (prior?.state?.version ?? 0) ||
          !this.fresh(`dispatch:${assignmentId}`, seq)) return;
      if (prior && state !== (prior.state?.version ?? 0)) {
        this.world.dispatchesWorked?.delete(assignmentId);
        this.world.dispatchBaselines?.delete(assignmentId);
      }
      known.set(assignmentId, reconcileDispatch(prior, next, this.rereadDispatches.has(assignmentId)));
      this.rereadDispatches.delete(assignmentId);
    }));
    this.trackDispatchWork();
    if (load.size && this.route.page === 'chat' && this.route.roleId === chat.roleId) this.changed();
  }

  /**
   * 给岗位选 Agent（occupancy.selectAgent）：哪家、哪个登录、模型、思考强度、权限模式。
   * 引擎把这一次给的当成岗位用的全部，没带的模型、思考强度、权限模式会清掉；所以只改一样时，调用方把其余几样从 agents.bindings 读到的照抄过来。
   * 同一登录默认沿用原生会话。换人时使用界面选择的交接方式。
   */
  private selectAgent(
    company: CreatedOrganization,
    roleId: string,
    role: RoleAddress | undefined,
    roleObject: ReturnType<RealDesk['object']>,
    generation: number,
    pick: { handoff?: 'carry' | 'summary' | undefined; driverId: string; loginRef?: string | undefined; model?: string | undefined; effort?: string | undefined; permissionMode?: string | undefined },
  ) {
    const { deviceId, instanceId } = company.world;
    const seat = this.world.seats?.get(roleId);
    const scope = seat?.scope ?? roleObject?.values.executionScope ?? worldScope(company.world.worldId);
    const occupancyGeneration = seat?.occupancyGeneration ?? generation;
    return this.command(
      'harness',
      'occupancy.selectAgent',
      role,
      {
        agent: { driverId: pick.driverId, execution: { deviceId, instanceId } },
        ...(pick.loginRef ? { loginRef: pick.loginRef } : {}),
        model: pick.model || null,
        reasoningEffort: pick.effort || null,
        permissionMode: pick.permissionMode || null,
        scope,
        occupancyGeneration,
        ...(occupancyGeneration > 0 && pick.handoff && { carryContext: pick.handoff === 'carry' }),
      },
      seat?.bindingVersion ?? 0,
    );
  }

  /**
   * 就地连接（EngineOp role.connect）：给岗位选这台机器上的那家 Agent、模型和思考强度（引擎自己把本机登录登记成账号、绑给岗位）。
   * 选上以后引擎下一次扫等着的唤醒就会接着跑
   */
  private async connect(company: CreatedOrganization, op: Extract<EngineOp, { kind: 'role.connect' }>, role: RoleAddress | undefined, roleObject: ReturnType<RealDesk['object']>, generation: number) {
    if (!role) return { ok: false as const, text: '无法连接：找不到这个岗位' };
    // 原来选过同一家才留着它的权限模式；换了一家，那家的模式名对不上
    const seat = this.world.seats?.get(op.roleId);
    const permissionMode = seat?.driverId === op.driverId ? seat.permissionMode : undefined;
    return this.selectAgent(company, op.roleId, role, roleObject, generation, { handoff: op.handoff, driverId: op.driverId, model: op.model, effort: op.effort, permissionMode });
  }

  /** 岗位或临时 Worker 的完整地址 */
  private address(roleId: string): RoleAddress | undefined {
    return (
      this.company?.roles.find((r) => r.address.roleId === roleId)?.address ??
      this.world.workers.workers.find((w) => w.worker.role.roleId === roleId)?.worker.role
    );
  }

  // ---------- 动作 ----------

  /** 先显示、后确认：按回车就记进 chat.sending、马上通知页面出气泡，再等引擎回执（老板 2026-12-06：“不是我摁完回车就弹出去”） */
  async send(roleId: string, text: string, correctionOf?: string, files?: readonly PendingFile[]) {
    const role = this.address(roleId);
    const body = text.trim();
    if (!role || (!body && !files?.length)) return;
    const chat = this.chats.get(roleId) ?? emptyChat(roleId);
    this.chats.set(roleId, chat);
    const sending: Sending = { recipient: { ...role }, messageId: id(), commandId: id(), text: body, ...(correctionOf ? { correctionOf } : {}),
      ...(files?.length ? { files: files.map(file => ({ ...file })), uploaded: new Map() } : {}) };
    chat.sending = [...(chat.sending ?? []), sending];
    this.changed();
    await this.deliver(role, chat, sending);
  }

  /** 气泡下写“未发送”的那句再发一次：同一个 commandId、messageId，引擎已经收过的按重复命令处理 */
  async resend(roleId: string, messageId: string) {
    const role = this.address(roleId);
    const chat = this.chats.get(roleId);
    const failed = chat?.sending?.find((p) => p.messageId === messageId && p.failed);
    if (!role || !chat || !failed) return;
    if (!sameRole(failed.recipient, role)) {
      this.say({ tone: 'error', text: '收件岗位所在的公司或实例已更改，请重新撰写消息' });
      return;
    }
    const again = { ...failed };
    delete again.failed;
    delete again.failReason;
    chat.sending = (chat.sending ?? []).map((p) => (p === failed ? again : p));
    this.changed();
    await this.deliver(role, chat, again);
  }

  private async deliver(role: RoleAddress, chat: ChatWorld, sending: Sending) {
    // 只更新仍在等待回执的本地气泡。时间线可能在回执之前已经接管了这条消息。
    const update = (patch: Partial<Sending>) => {
      if (!chat.sending?.includes(sending)) return;
      chat.sending = chat.sending.map(p => p === sending ? { ...p, ...patch } : p);
      this.changed();
    };
    let accepted = false;
    try {
      if (!sending.attachments && sending.files?.length) {
        const { deviceId, instanceId, worldId } = role;
        const uploaded = await uploadPending({ deviceId, instanceId, worldId }, sending.files, sending.uploaded);
        if (!uploaded.ok) {
          const { error, name } = uploaded;
          if (error) reportFault(error, 'send', { commandId: sending.commandId });
          const cause = error?.location === 'desktop.attachment.size' ? '文件超过 50 MB'
            : error?.location === 'desktop.attachment.path' ? '无法读取文件'
            : error ? worldErrors[error.code] ?? errorText(error) : '请检查文件是否可读和引擎连接';
          update({ failed: true, failReason: `附件「${name}」上传失败。${cause}` });
          return;
        }
        // 发信后重试必须重放同一个命令及其完整参数，不再按磁盘路径重新选取文件。
        sending.attachments = uploaded.value;
        delete sending.uploaded;
      }
      const receipt = await desk.mail().send({ commandId: sending.commandId, messageId: sending.messageId, body: sending.text, recipient: role,
        ...(sending.correctionOf ? { correctionOf: sending.correctionOf } : {}), ...(sending.attachments?.length ? { attachments: sending.attachments } : {}) });
      if (receipt.status === 'received' || receipt.status === 'applied') {
        accepted = true;
        update({ receipt: 'accepted' });
      } else if ('error' in receipt) {
        const { error, hint } = receipt;
        reportFault(error, 'send', { commandId: sending.commandId });
        if (receipt.status === 'needsReconciliation' || error.retry === 'reconcileFirst') {
          update({ receipt: 'unconfirmed' });
          return;
        }
        const failReason = errorText(error, hint);
        update({ failed: true, failReason });
        if (error.code === 'CONSTRAINT_REJECTED' || error.code === 'CONSTRAINT_UNAVAILABLE') this.say({ tone: 'error', text: failReason });
      }
    } catch (reason) {
      reportFault(reason, 'send', { commandId: sending.commandId });
      update({ failed: true, failReason: '未收到发送回执，请检查引擎连接' });
    } finally {
      void this.refresh(accepted && this.feed.ready ? 'chat' : 'all');
    }
  }

  async interrupt(roleId: string) {
    const attempt = this.world.occupancy.get(roleId)?.attempt;
    if (!attempt) return;
    const round = attempt.binding.round;
    const receipt = await desk.intervention().command({ method: 'occupancy.interrupt', target: round.role, params: { round }, commandId: id() } as never);
    if ('error' in receipt) reportFault({ code: receipt.error.code }, 'interrupt', { commandId: receipt.commandId });
    void this.refresh();
  }

  approve(itemId: string) {
    void this.decide(itemId, undefined);
  }

  reject(itemId: string, reason: string) {
    void this.decide(itemId, reason.trim() || noReason);
  }

  private async decide(itemId: string, reason: string | undefined) {
    const card = this.world.approvals.get(itemId);
    if (!card || !this.company) return;
    const deciding = this.world.deciding ??= new Set<string>();
    if (deciding.has(itemId)) return;
    if (card.approval.state && card.approval.state !== 'pending') {
      this.say({ tone: 'error', text: '该审批已处理，请查看最新结果' });
      void this.refresh();
      return;
    }
    const params = { approvalId: card.approval.approvalId, actionId: card.approval.actionId, bindingDigest: card.action.bindingDigest };
    const change =
      reason === undefined
        ? { operation: 'approvals.approve', commandId: id(), company: this.company.world, params, expectedVersion: card.version }
        : { operation: 'approvals.reject', commandId: id(), company: this.company.world, params: { ...params, reason }, expectedVersion: card.version };
    deciding.add(itemId);
    this.changed();
    let confirming = false;
    const failure = (error?: CommandError) => {
      const text = error?.code === 'WRITE_CONFLICT' ? '审批内容已变化，请核对最新内容后再决定'
        : error?.code === 'EFFECT_UNKNOWN' || (!error && confirming) ? '审批结果待核实，请先查看最新状态'
        : error ? '审批未完成，' + errorText(error) : '未能读取审批内容，请检查连接';
      this.say({ tone: 'error', text });
    };
    try {
      const preview = await desk.owner().prepare(change);
      if (!preview.ok) {
        reportFault({ code: preview.error.code }, 'decide-prepare', { commandId: change.commandId });
        return failure(preview.error);
      }
      const current = this.world.approvals.get(itemId);
      if (!current || current.version !== card.version || current.approval.approvalId !== params.approvalId ||
          current.approval.actionId !== params.actionId || current.action.bindingDigest !== params.bindingDigest) {
        return this.say({ tone: 'error', text: '审批内容已变化，请核对最新内容后再决定' });
      }
      confirming = true;
      const result = await desk.owner().confirm(change, preview.value.digest);
      if (result.status === 'cancelled') return this.say({ tone: 'ok', text: '已取消，未提交审批' });
      if ('error' in result) {
        reportFault({ code: result.error?.code ?? 'EFFECT_UNKNOWN' }, 'decide', { commandId: change.commandId });
        return failure(result.status === 'needsReconciliation' ? undefined : result.error);
      }
      this.say({ tone: 'ok', text: result.status === 'received' ? '审批已提交，等待确认' : reason === undefined ? '已批准' : '已驳回' });
    } catch (error) {
      reportFault(error, confirming ? 'decide' : 'decide-prepare', { commandId: change.commandId });
      failure();
    } finally {
      deciding.delete(itemId);
      this.changed();
      void this.refresh();
    }
  }

  /** 快捷回复：当成对那个动作的纠正，发给原岗位（不算批准，和旧界面一样） */
  option(itemId: string, text: string) {
    const card = this.world.approvals.get(itemId);
    const source = card?.action.binding.originalAction;
    if (!source) return;
    void this.send(source.round.role.roleId, text, source.sourceId);
  }

  /** 选工作目录：主进程弹框、换算或登记（渲染进程不经手路径登记）；新登记的目录马上进“这台电脑登记的目录” */
  async pickFolder(): Promise<PickedFolder | undefined> {
    const x = await desk.organization().pickFolder();
    if (!x.ok) {
      this.say({ tone: 'error', text: errorText(x.error) });
      return undefined;
    }
    if (x.value) {
      this.manage.folders = await desk.organization().folders();
      this.changed();
    }
    return x.value;
  }

  /** 选本机路径（模板文件夹、账号档案）：只回路径，不登记 */
  pickPath(): Promise<string | undefined> {
    return pickDirectory();
  }

  /** 主动刷新可用模板列表（打开「新建组织…」弹窗时调用） */
  async refreshTemplates(): Promise<void> {
    const company = this.company;
    if (!company) return;
    await this.readTemplates(company);
    this.changed();
  }

  reply(roleId: string) {
    this.go({ page: 'chat', roleId, settings: undefined, company: undefined, focus: this.route.focus + 1 });
  }

  // ---------- 管理类：读（老板 2026-12-05：引擎支持的能力都要有界面可以操作） ----------

  /** 自动换账号开关和各家账号（agents.accountSettings，老板 2026-12-12「1开关2跟orca」） */
  private async readAccountSettings(company: CreatedOrganization) {
    const seq = ++this.ticket;
    const x = await desk.harness().query({ method: 'agents.accountSettings', target: company.world, params: {} } as never);
    if (!this.company || !sameWorld(company.world, this.company.world) || !this.fresh('accounts', seq)) return;
    if (x.ok) {
      const previous = this.manage.accountSettings;
      const current = (settings: AccountSettings) => settings.accounts.find(a => a.driverId === 'agy' && a.current)?.id;
      const settings = this.manage.accountSettings = x.value as AccountSettings;
      if (previous && current(previous) !== current(settings)) {
        this.invalidateCatalog();
        if (!windowHidden()) this.ensureCatalog(company);
      }
      delete this.manage.errors.accounts;
    } else this.manage.errors.accounts = `无法读取账号：${errorText(x.error)}`;
  }

  /** 世界外的版本、目录和登录在打开页面、操作或收到清单变化时刷新。 */
  private async readManage(company: CreatedOrganization, settings: boolean) {
    const r = this.route;
    const role = this.address(r.roleId);
    const m = this.manage;
    const jobs: Promise<unknown>[] = [];
    const rolePanel = (r.page === 'chat' && r.dock === 'role') || r.roleSettings;
    if (settings && (rolePanel || r.settings === 'files' || r.company || r.business || r.page === 'business'))
      jobs.push(desk.organization().folders().then((x) => (m.folders = x)));
    if (rolePanel && role) {
      jobs.push(
        desk.work().query({ method: 'occupancy.dispatchStatus', target: role, params: {} } as never).then((x) => {
          if (x.ok) m.dispatch.set(role.roleId, x.value as { paused: boolean; version: number });
        }),
        desk.collaboration().query({ method: 'wakeups.status', target: role, params: {} }).then((x) => {
          if (x.ok) {
            m.wakes.set(role.roleId, x.value as WakeStatus);
            delete m.errors.wakes;
          } else m.errors.wakes = `无法读取定时：${errorText(x.error)}`;
        }),
      );
      // 概况栏开着：读这一轮还活着的子 Agent（停子 Agent 要编号和父轮）
      if (r.page === 'chat' && r.dock === 'role') {
        jobs.push(
          desk.harness().query({ method: 'occupancy.recoveryStatus', target: role, params: {} }).then((x) => {
            m.live.set(role.roleId, x.ok ? ((x.value as RecoveryStatus).blockers ?? []) : []);
          }),
        );
      }
      if (this.object('role', role.roleId)) jobs.push(this.readRevisions(company, { kind: 'role', id: role.roleId }));
    }
    if (settings && r.settings === 'agents') jobs.push(this.readAccountSettings(company));
    if (settings && r.settings === 'versions') {
      jobs.push(
        desk.runtime().status().then((x) => {
          if (x.status.ok) {
            const s = x.status.value as { stage?: string; updateId?: string; running?: { buildId?: string }; selection?: { previousHealthyBuild?: { buildId?: string } } };
            m.runtime = {
              instance: company.world.instanceId, desktop: x.desktopBuild ?? '开发环境',
              ...(s.running?.buildId ? { build: s.running.buildId } : x.desktopBuild ? { build: x.desktopBuild } : {}),
              ...(s.stage ? { stage: s.stage } : {}),
              ...(s.updateId ? { updateId: s.updateId } : {}),
              ...(s.selection?.previousHealthyBuild?.buildId ? { previous: s.selection.previousHealthyBuild.buildId } : {}),
            };
            delete m.errors.runtime;
          } else m.errors.runtime = `无法读取版本：${errorText(x.status.error)}`;
        }),
      );
    }
    // 公司设置（老板 2026-12-06 按主体分层）：基本要本机目录（挑默认目录），用量读预算，审批规则、修改记录打开时才读
    if (r.company) {
      if (r.company === 'rules') {
        jobs.push(
          desk.approval().rules(company.world).then((x) => {
            if (x.ok) {
              this.world.rules = x.value as unknown as World['rules'];
              delete m.errors.rules;
            } else m.errors.rules = `无法读取审批规则：${errorText(x.error)}`;
          }),
        );
      }
      if (r.company === 'usage') jobs.push(this.readBudget(company));
      if (r.company === 'history') jobs.push(this.readRevisions(company, { kind: 'company', id: company.world.worldId }));
    }
    // 活动墙由引擎按本机日期边界汇总，近期明细交给 statsView。
    if (r.page === 'stats') jobs.push(this.readUsage(company, r.statsRange ?? '7d'));
    // 业务页（老板 2026-12-08）：基本信息里有本业务的预算和工作目录
    if (r.page === 'business' && r.node) jobs.push(this.readBudget(company));
    if (r.business) {
      const businessId = r.business.id;
      if (r.business.section === 'grants') {
        jobs.push(
          desk.owner().grants(company.world, nodeScope(company.world.worldId, businessId)).then((x) => {
            if (!x.ok) {
              m.errors.grants = `无法读取凭据：${errorText(x.error)}`;
              return;
            }
            const mine = x.value.grants as unknown as World['grants']['grants'];
            this.world.grants = { ...this.world.grants, grants: [...this.world.grants.grants.filter((g) => nodeOf(g.grant) !== businessId), ...mine] };
            delete m.errors.grants;
          }),
        );
      }
      // 基本里有本业务的预算那一行（只显示）；修改记录打开时才读
      if (r.business.section === 'basics') jobs.push(this.readBudget(company));
      if (r.business.section === 'history') jobs.push(this.readRevisions(company, { kind: 'node', id: businessId }));
    }
    await Promise.all(jobs);
  }

  /** revisions.list：岗位、业务、公司的修改记录，按“kind:id”存 */
  private readRevisions(company: CreatedOrganization, subject: Subject) {
    const m = this.manage;
    return desk.organization().query({ method: 'revisions.list', target: company.world, params: { subject: engineSubject(subject) } }).then((x) => {
      if (x.ok) {
        m.revisions.set(`${subject.kind}:${subject.id}`, (x.value as { revisions: RevisionSummary[] }).revisions);
        delete m.errors.revisions;
      } else m.errors.revisions = `${subject.kind === 'role' ? '无法读取历史版本' : '无法读取修改记录'}：${errorText(x.error)}`;
    });
  }

  private async readUsage(company: CreatedOrganization, range: StatsRange) {
    const m = this.manage;
    const seq = ++this.ticket;
    const params = statsUsageParams(range);
    const { fromMs, dayBoundariesMs } = params;
    let x = await desk.owner().usageHistory(company.world, params);
    if (fromMs !== undefined && !x.ok && unsupportedBatch(x.error)) {
      x = await desk.owner().usageHistory(company.world, { fromMs });
    }
    if (!this.fresh('usage', seq)) return;
    if (x.ok) {
      m.usage = { rounds: x.value.rounds, ...(fromMs !== undefined && { fromMs }),
        ...(x.value.days && dayBoundariesMs && { days: x.value.days, detailFromMs: dayBoundariesMs.at(-1)! }) };
      delete m.errors.usage;
    } else m.errors.usage = `无法读取用量：${errorText(x.error)}`;
  }

  private async readBudget(company: CreatedOrganization) {
    const m = this.manage;
    const worldId = company.world.worldId;
    const read = (params: ReturnType<typeof scopeOf>) => desk.owner().budget({ company: company.world, params });
    const whole = await read(worldScope(worldId));
    if (!whole.ok) {
      m.errors.budget = `无法读取预算：${errorText(whole.error)}`;
      return;
    }
    if (whole.value.snapshot) m.budget = whole.value.snapshot as unknown as BudgetSnapshot;
    delete m.errors.budget;
    await Promise.all(
      this.businesses().map(async (businessId) => {
        const x = await read(nodeScope(worldId, businessId));
        if (x.ok && x.value.snapshot) m.businessBudgets.set(businessId, x.value.snapshot as unknown as BudgetSnapshot);
      }),
    );
  }

  /** 读取插件列表、插件工具清单、可用模板及各组织的组织图 */
  private async readPluginsAndTemplates(company: CreatedOrganization) {
    const instance = { deviceId: company.world.deviceId, instanceId: company.world.instanceId };
    const needUninstalled = this.route.settings === 'templates';
    const [activeRes, allRes, toolsRes] = await Promise.all([
      desk.organization().query({ method: 'plugins.list', target: instance, params: {} }),
      needUninstalled ? desk.organization().query({ method: 'plugins.list', target: instance, params: { includeUninstalled: true } }) : Promise.resolve(undefined),
      desk.organization().query({ method: 'tools.list', target: instance, params: {} }),
    ]);
    this.pluginRetry = !activeRes.ok || !toolsRes.ok || allRes?.ok === false;
    if (!activeRes.ok) {
      if (needUninstalled) this.manage.errors.plugins = `无法读取模板列表：${errorText(activeRes.error)}`;
      return;
    }
    const activeVal = activeRes.value as Partial<PluginListResult> | undefined;
    if (!Array.isArray(activeVal?.plugins)) return;

    const activePlugins: PluginInfo[] = activeVal.plugins;
    const activeIds = new Set(activePlugins.map((p) => p.id));
    const merged: TemplatePluginItem[] = activePlugins.map((p) => ({
      id: p.id,
      version: p.version,
      name: p.name,
      description: p.description,
      kind: p.kind,
      source: p.source,
      status: p.available ? 'available' : 'unavailable',
      ...(p.reason ? { reason: p.reason } : {}),
      ...(p.location ? { location: p.location } : {}),
      ...(p.missingRequires?.length ? { missingRequires: p.missingRequires } : {}),
    }));
    const allVal = allRes?.ok ? (allRes.value as Partial<PluginListResult> | undefined) : undefined;
    if (Array.isArray(allVal?.plugins)) {
      for (const p of allVal.plugins) {
        if (activeIds.has(p.id)) continue;
        merged.push({
          id: p.id,
          version: p.version,
          name: p.name,
          description: p.description,
          kind: p.kind,
          source: p.source,
          status: 'uninstalled',
          ...(p.reason ? { reason: p.reason } : {}),
          ...(p.location ? { location: p.location } : {}),
        });
      }
    } else if (this.manage.plugins) {
      // 非设置页轮询没带 includeUninstalled：保留上次读到的已卸预装项（若现已重新装回则去掉）
      for (const prev of this.manage.plugins) {
        if (prev.status === 'uninstalled' && !activeIds.has(prev.id)) merged.push(prev);
      }
    }
    this.manage.plugins = merged;
    this.manage.pluginErrors = Array.isArray(allVal?.errors) ? allVal.errors : Array.isArray(activeVal.errors) ? activeVal.errors : [];
    delete this.manage.errors.plugins;

    const rawTools = toolsRes.ok ? (toolsRes.value as Partial<PluginToolList> | undefined)?.tools : undefined;
    const toolNames = new Set(Array.isArray(rawTools) ? rawTools.map((t) => t.name) : []);
    const hasTemplatesList = toolNames.has('templates.list');
    this.hasOrgChart = toolNames.has('templates.orgChart');

    const fingerprint = JSON.stringify({
      plugins: activePlugins.map((p) => [p.id, p.version, p.available]),
      tools: [...toolNames].sort(),
    });
    if (fingerprint !== this.pluginFingerprint || this.manage.templates === undefined) {
      this.pluginFingerprint = fingerprint;
      if (hasTemplatesList) {
        await this.readTemplates(company);
      } else {
        this.manage.templates = [];
        delete this.manage.errors.templates;
      }
    }

    await this.refreshOrgCharts(company);
  }

  private async refreshOrgCharts(company: CreatedOrganization) {
    const fingerprint = this.pluginFingerprint;
    const activeOrgs = (company.structure?.orgs ?? []).filter((o) => !o.archived);
    const activeOrgIds = new Set(activeOrgs.map((o) => o.id));
    for (const id of [...this.manage.orgCharts.keys()]) {
      if (!activeOrgIds.has(id)) this.manage.orgCharts.delete(id);
    }
    if (!activeOrgs.length) {
      this.orgChartFingerprint = '';
      return;
    }
    if (!this.hasOrgChart) {
      this.manage.orgCharts.clear();
      this.orgChartFingerprint = `${fingerprint}|no-orgchart`;
      return;
    }
    const objects = company.structure?.objects ?? [];
    const relKey = (rels: readonly OrganizationRelation[] | undefined) =>
      (rels ?? []).map((e) => `${e.relationId}:${e.kind}:${e.from.kind}/${e.from.id}->${e.to.kind}/${e.to.id}`).sort().join(';');
    const orgFp = `${fingerprint}|${activeOrgs
      .map((o) => {
        const orgObj = objects.find((obj) => obj.subject.kind === 'org' && obj.subject.id === o.id);
        const orgNodes = objects.filter((obj) => obj.subject.kind === 'node' && obj.orgId === o.id);
        const orgNodeIds = new Set(orgNodes.map((n) => n.subject.id));
        const orgRoles = objects.filter(
          (obj) =>
            obj.subject.kind === 'role' &&
            (obj.orgId === o.id || (nodeOf(obj.values.executionScope) !== undefined && orgNodeIds.has(nodeOf(obj.values.executionScope)!))),
        );
        const nodeFp = orgNodes.map((n) => `${n.subject.id}:${n.version}:${n.archived ? 1 : 0}:${n.parentId ?? ''}:${relKey(n.values.relations)}`).sort().join(',');
        const roleFp = orgRoles.map((r) => `${r.subject.id}:${r.version}:${r.archived ? 1 : 0}:${r.nodeId ?? ''}:${r.kind ?? ''}:${relKey(r.values.relations)}`).sort().join(',');
        return `${o.id}:${o.revision}:${o.plugin?.id ?? ''}:${orgObj?.version ?? 0}:${relKey(orgObj?.values.relations)}|${nodeFp}|${roleFp}`;
      })
      .join('||')}`;
    const enteringOrgPage = this.route.page === 'org' && !this.orgPageSynced;
    if (this.route.page === 'org') this.orgPageSynced = true;
    if (enteringOrgPage || orgFp !== this.orgChartFingerprint || activeOrgs.some((o) => !this.manage.orgCharts.has(o.id))) {
      this.orgChartFingerprint = orgFp;
      await this.readOrgCharts(company, activeOrgs.map((o) => o.id));
    }
  }

  private async readTemplates(company: CreatedOrganization) {
    const res = await this.command('organization', 'tools.call', company.world, { name: 'templates.list', input: {} });
    if (!res.ok) {
      this.manage.templates = [];
      this.manage.errors.templates = errorText(res.error, res.hint);
      return;
    }
    const out = (res.value as { output?: { templates?: unknown } } | undefined)?.output;
    this.manage.templates = Array.isArray(out?.templates) ? (out.templates as TemplateInfo[]) : [];
    delete this.manage.errors.templates;
  }

  private async readOrgCharts(company: CreatedOrganization, orgIds: string[]) {
    await Promise.all(
      orgIds.map(async (orgId) => {
        const res = await this.command('organization', 'tools.call', company.world, { name: 'templates.orgChart', input: { orgId } });
        if (!res.ok) {
          this.manage.orgCharts.delete(orgId);
          return;
        }
        const output = (res.value as { output?: OrgChartData } | undefined)?.output;
        if (output && typeof output.templateInstalled === 'boolean') {
          this.manage.orgCharts.set(orgId, output);
        } else {
          this.manage.orgCharts.delete(orgId);
        }
      }),
    );
  }

  /** 组织里承载预算的节点 ID（与引擎一致，严格 === true） */
  private businesses(): string[] {
    const objects = this.company?.structure?.objects ?? [];
    return objects.filter((o) => o.subject.kind === 'node' && !o.archived && o.carriesBudget === true).map((o) => o.subject.id);
  }

  /** 组织在已安装模板中声明的层级链接种类（来自 templates.orgChart） */
  private hierarchyLinkKindsOf(orgId: string | undefined): readonly string[] {
    if (!orgId) return [];
    const chart = this.manage.orgCharts.get(orgId);
    return chart?.templateInstalled ? chart.hierarchyLinkKinds : [];
  }

  private object(kind: Subject['kind'], objectId: string) {
    const engineKind = engineSubject({ kind, id: objectId }).kind;
    return this.company?.structure?.objects.find((o) => o.subject.kind === engineKind && o.subject.id === objectId);
  }

  // ---------- 管理类：做 ----------

  notice: Notice | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;

  private say(notice: Notice) {
    this.notice = notice;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.notice = undefined;
      this.changed();
    }, 4000);
    this.changed();
  }

  private async command(view: 'organization' | 'harness' | 'collaboration' | 'work', method: string, target: unknown, params: unknown, expectedVersion?: number) {
    const request = { method, target, params, commandId: id(), ...(expectedVersion === undefined ? {} : { expectedVersion }) };
    const api = view === 'organization' ? desk.organization() : view === 'harness' ? desk.harness() : view === 'collaboration' ? desk.collaboration() : desk.work();
    const receipt = (await (api.command as (r: unknown) => Promise<{ status?: string; actionId?: string; error?: CommandError; hint?: string; result?: unknown }>)(request)) ?? {};
    return receipt.error
      ? { ok: false as const, error: receipt.error, ...(receipt.hint ? { hint: receipt.hint } : {}) }
      : { ok: true as const, value: receipt.result,
          ...(receipt.status === 'received' && receipt.actionId && { pendingHandoff: receipt.actionId }) };
  }

  /** 要老板本人确认的改动：主进程先算出要签的内容，再弹系统确认 */
  private async ownerChange(operation: string, params: Record<string, unknown>, expectedVersion: number) {
    if (!this.company) return { ok: false as const, error: undefined };
    const change = { operation, commandId: id(), company: this.company.world, params, expectedVersion };
    const preview = await desk.owner().prepare(change);
    if (!preview.ok) return { ok: false as const, error: preview.error };
    const result = await desk.owner().confirm(change, preview.value.digest);
    if ('status' in result && result.status === 'cancelled') return { ok: false as const, error: undefined, cancelled: true };
    return 'error' in result && result.error
      ? { ok: false as const, error: result.error, ...(result.hint ? { hint: result.hint } : {}) }
      : { ok: true as const, value: result };
  }

  /**
   * 换上级：使用模板在 templates.orgChart 里声明的 hierarchyLinkKinds[0] 写入所属组织对象的 relations；
   * 拿不到层级链接种类（模板已卸或非模板组织）时只读不写，避免猜模板链接名。
   */
  private async setSupervisor(company: CreatedOrganization, roleId: string, supervisorId: string | undefined, explicitOrgId?: string) {
    const target = company.world;
    const self = this.object('role', roleId);
    const orgId = explicitOrgId ?? self?.orgId;
    const kinds = this.hierarchyLinkKindsOf(orgId);
    const primaryKind = kinds[0];
    if (!orgId || !primaryKind) {
      return { ok: false as const, text: '无法修改上级：所属组织模板未安装或未声明层级链接' };
    }
    const kindSet = new Set(kinds);
    const pointsHere = (e: OrganizationRelation) => kindSet.has(e.kind) && e.to.kind === 'role' && e.to.id === roleId;
    const selfEdges = self?.values.relations ?? [];
    if (self && selfEdges.some(pointsHere)) {
      const x = await this.command('organization', 'organization.update', target, { subject: { kind: 'role', id: roleId }, changes: { relations: selfEdges.filter((e) => !pointsHere(e)) } }, self.version);
      if (!x.ok) return x;
    }
    const orgObj = this.object('org', orgId);
    const holder = orgObj ?? this.object('company', target.worldId);
    const holderSubject = orgObj ? { kind: 'org' as const, id: orgId } : { kind: 'world' as const, id: target.worldId };
    const kept = (holder?.values.relations ?? []).filter((e) => !pointsHere(e));
    const edge: OrganizationRelation[] = supervisorId
      ? [{ relationId: JSON.stringify([primaryKind, supervisorId, roleId]), orgId, kind: primaryKind, from: { kind: 'role', id: supervisorId }, to: { kind: 'role', id: roleId } }]
      : [];
    return this.command('organization', 'organization.update', target, { subject: holderSubject, changes: { relations: [...kept, ...edge] } }, holder?.version);
  }

  /** 这个岗位最近一单（停靠栏读过的那张） */
  private findAssignment(assignmentId: string) {
    return this.world.dispatches?.get(assignmentId) ?? [...this.assignments.values()].find((a) => a?.assignment.assignmentId === assignmentId);
  }

  /** 本机登记的目录里一个子文件夹的引用 */
  private folderRef(company: CreatedOrganization, rootId: string, relativePath: string) {
    const ownerDeviceId = this.manage.folders.find((f) => f.rootId === rootId)?.ownerDeviceId ?? company.world.deviceId;
    return { ownerDeviceId, rootId, relativePath: relativePath || '.' };
  }

  /** 定时规则：“HH:MM”换成下一次的本地日期时间（今天过了就明天），加上重复方式 */
  private scheduleTime(clock: string, repeat: Repeat) {
    const now = new Date();
    const [h, mm] = clock.split(':').map(Number);
    const first = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h ?? 9, mm ?? 0);
    if (first <= now) first.setDate(first.getDate() + 1);
    const pad = (n: number) => String(n).padStart(2, '0');
    const localTime = `${first.getFullYear()}-${pad(first.getMonth() + 1)}-${pad(first.getDate())}T${pad(first.getHours())}:${pad(first.getMinutes())}`;
    const recurrence = repeats.find((r) => r.value === repeat)?.rule;
    return { localTime, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...(recurrence ? { recurrence } : {}) };
  }

  /** 引擎操作的入口：做完说一句结果，再读一遍 */
  async engine(op: EngineOp) {
    if (op.kind !== 'item.answer' && op.kind !== 'item.skip') return this.execute(op);
    if (this.responding.has(op.itemId)) return;
    this.responding.add(op.itemId);
    try {
      await this.execute(op);
    } finally {
      this.responding.delete(op.itemId);
    }
  }

  private async execute(op: EngineOp) {
    if (op.kind === 'agents.retry') {
      this.invalidateCatalog();
      delete this.world.bindingFailed;
      this.changed();
      void this.refresh();
      return;
    }
    const company = this.company;
    if (!company) return;
    let outcome: { ok: boolean; error?: CommandError | undefined; hint?: string | undefined; cancelled?: boolean };
    let done = '已完成';
    const role = 'roleId' in op ? this.address(op.roleId) : undefined;
    const roleObject = 'roleId' in op ? this.object('role', op.roleId) : undefined;
    const generation = 'roleId' in op ? (this.world.occupancy.get(op.roleId)?.occupancyGeneration ?? 0) : 0;
    const subject = 'roleId' in op ? { kind: 'role', id: op.roleId } : undefined;
    switch (op.kind) {
      case 'role.basics':
        outcome = await this.command('organization', 'organization.update', company.world, { subject, changes: { displayName: op.displayName, responsibility: op.responsibility } }, roleObject?.version);
        done = '已保存';
        break;
      case 'role.supervisor': {
        const res = await this.setSupervisor(company, op.roleId, op.supervisorId);
        if ('text' in res) return this.say({ tone: 'error', text: res.text });
        outcome = res;
        done = op.supervisorId ? '已更新上级' : '已移除上级';
        break;
      }
      case 'role.defaultRoot':
        outcome = await this.command('organization', 'organization.update', company.world, { subject, changes: { defaultRoot: op.root } }, roleObject?.version);
        done = '已更新默认目录';
        break;
      case 'role.settings':
        outcome = await this.command('organization', 'organization.reviseSettings', company.world, { subject, settings: op.settings }, roleObject?.settingsVersion ?? 0);
        done = '已保存，下一轮生效';
        break;
      case 'role.model':
      case 'role.permission': {
        // 只改一样：Agent、登录和另外几样照 agents.bindings 读到的抄过去，不然引擎会把它们清掉
        const seat = this.world.seats?.get(op.roleId);
        if (!seat?.driverId) return this.say({ tone: 'error', text: '无法切换：这个岗位还没连接 Agent' });
        const model = op.kind === 'role.model' && op.model ? op.model : seat.model;
        const effort = op.kind === 'role.model' && op.effort !== undefined ? op.effort : seat.reasoningEffort;
        const permissionMode = op.kind === 'role.permission' ? op.mode : seat.permissionMode;
        outcome = await this.selectAgent(company, op.roleId, role, roleObject, generation, { driverId: seat.driverId, loginRef: seat.loginRef, model, effort, permissionMode });
        done =
          op.kind === 'role.permission'
            ? `已切换到 ${this.world.permissionModes?.get(seat.driverId)?.find((m) => m.mode === op.mode)?.name ?? '自动批准'}，下一轮生效`
            : `已切换到 ${model || 'Agent 默认模型'}${effort ? ` · ${effortName(effort)}` : ''}，下一轮生效`;
        break;
      }
      case 'role.pause':
      case 'role.resume': {
        // 要带派活开关的版本号；从侧栏菜单来时停靠栏没读过，先读一次
        let version = this.manage.dispatch.get(op.roleId)?.version;
        if (version === undefined) {
          const x = await desk.work().query({ method: 'occupancy.dispatchStatus', target: role, params: {} } as never);
          if (x.ok) version = (x.value as { version: number }).version;
        }
        outcome = await this.command('work', op.kind === 'role.pause' ? 'occupancy.pause' : 'occupancy.resume', role, {}, version ?? 0);
        done = op.kind === 'role.pause' ? '已暂停派活' : '已恢复派活';
        break;
      }
      case 'role.reset':
        if (generation < 1) {
          this.say({ tone: 'ok', text: '暂无会话' });
          return;
        }
        outcome = await this.command('harness', 'occupancy.reset', role, { occupancyGeneration: generation });
        done = '已重开会话';
        break;
      case 'worker.close': {
        // 要带 Worker 的版本号；没跑过的 Worker 占用代数在 Worker 列表里
        const worker = this.world.workers.workers.find((x) => x.worker.role.roleId === op.roleId);
        const occupancyGeneration = worker?.occupancyGeneration ?? worker?.occupancy.occupancyGeneration ?? generation;
        outcome = await this.command('work', 'occupancy.close', role, { occupancyGeneration }, worker?.worker.version);
        done = '已收回 Worker';
        // 正开着它的对话：收回后侧栏里没有它了，回到派它的那个岗位（对话记录照旧留档）
        const parent = worker?.worker.initiatorRole.roleId;
        if (outcome.ok && parent && this.route.page === 'chat' && this.route.roleId === op.roleId) this.go({ page: 'chat', roleId: parent });
        break;
      }
      case 'role.agent':
        outcome = await this.selectAgent(company, op.roleId, role, roleObject, generation, op);
        done = `已选用 ${harnessName(op.driverId)}，下一轮生效`;
        break;
      case 'agent.login': {
        const mark = (state?: 'pending' | 'done') => {
          const chat = this.chatOf(op.roleId);
          if (state) chat.login = state;
          else delete chat.login;
          this.changed();
        };
        mark('pending');
        const result = await agentLogin(company.world, op.driverId);
        mark(result.ok ? 'done' : undefined);
        outcome = result;
        done = `已登录 ${harnessName(op.driverId)}`;
        break;
      }
      case 'agent.rescan': {
        const rescanned = await this.command('harness', 'agents.rescan', company.world, {});
        if (rescanned.ok) {
          const chat = this.chatOf(op.roleId);
          chat.scans = (chat.scans ?? 0) + 1;
          this.changed();
          this.invalidateCatalog();
          this.nextSettingsRead = 0;
          void this.refresh();
        }
        return;
      }
      case 'role.connect': {
        const mark = (state?: 'pending' | 'done') => {
          const chat = this.chatOf(op.roleId);
          if (state) chat.connect = state;
          else delete chat.connect;
          this.changed();
        };
        mark('pending');
        const result = await this.connect(company, op, role, roleObject, generation);
        mark(result.ok && !result.pendingHandoff ? 'done' : undefined);
        if ('text' in result) return this.say({ tone: 'error', text: result.text });
        outcome = result;
        done = `已连接 ${harnessName(op.driverId)}`;
        break;
      }
      case 'wake.add': {
        const scope = roleObject?.values.executionScope ?? worldScope(company.world.worldId);
        const rule = { ruleId: id(), scope, ...this.scheduleTime(op.localTime, op.repeat), overlap: 'earlier', gap: 'nextValid', missed: 'coalesce', prompt: op.prompt };
        outcome = await this.command('collaboration', 'wakeups.schedule', role, rule);
        done = '已添加定时';
        break;
      }
      case 'wake.edit': {
        const registration = this.manage.wakes.get(op.roleId)?.schedules.find((x) => x.rule.ruleId === op.ruleId);
        if (!registration) return this.say({ tone: 'error', text: '无法读取定时，请刷新后重试' });
        const old = registration.rule;
        // 只拨了开关：时间和重复不动（不然下一次会被挪到明天）
        const same = op.prompt === old.prompt && op.localTime === old.localTime.slice(11, 16) && repeats.find((r) => r.value === op.repeat)?.rule === old.recurrence;
        const base = { ...old };
        delete base.recurrence;
        const rule = same ? old : { ...base, ...this.scheduleTime(op.localTime, op.repeat), prompt: op.prompt };
        outcome = await this.command('collaboration', 'wakeups.update', role, { kind: 'schedule', rule, active: op.active }, registration.version);
        done = !same ? '已更新定时' : op.active ? '已恢复定时' : '已暂停定时';
        break;
      }
      case 'wake.remove': {
        const registration = this.manage.wakes.get(op.roleId)?.schedules.find((x) => x.rule.ruleId === op.ruleId);
        outcome = await this.command('collaboration', 'wakeups.remove', role, { ruleId: op.ruleId }, registration?.version);
        done = '已删除定时';
        break;
      }
      case 'loop.add': {
        const scope = roleObject?.values.executionScope ?? worldScope(company.world.worldId);
        outcome = await this.command('collaboration', 'wakeups.setLoop', role, { loopId: id(), scope, active: true, ...(op.prompt ? { prompt: op.prompt } : {}) });
        done = '已添加循环';
        break;
      }
      case 'loop.set': {
        const registration = this.manage.wakes.get(op.roleId)?.loops.find((x) => x.loop.loopId === op.loopId);
        if (!registration) return this.say({ tone: 'error', text: '无法读取循环，请刷新后重试' });
        outcome = await this.command('collaboration', 'wakeups.update', role, { kind: 'loop', loop: { ...registration.loop, active: op.active } }, registration.version);
        done = op.active ? '已恢复循环' : '已暂停循环';
        break;
      }
      case 'loop.remove': {
        const registration = this.manage.wakes.get(op.roleId)?.loops.find((x) => x.loop.loopId === op.loopId);
        outcome = await this.command('collaboration', 'wakeups.remove', role, { loopId: op.loopId }, registration?.version);
        done = '已删除循环';
        break;
      }
      case 'role.scope': {
        const worldId = company.world.worldId;
        const executionScope = scopeOf(worldId, op.businessId);
        outcome = await this.command('organization', 'organization.update', company.world, { subject, changes: { executionScope } }, roleObject?.version);
        done = op.businessId ? '已更新执行范围' : '执行范围已改为世界范围';
        if (outcome.ok) {
          // 上级要是不在新的范围、也不是世界直属，一并去掉，到“上级”重挑
          await this.readOrganization(company);
          const objects = this.company?.structure?.objects ?? [];
          const orgId = objects.find((o) => o.subject.kind === 'role' && o.subject.id === op.roleId)?.orgId;
          const kinds = this.hierarchyLinkKindsOf(orgId);
          const boss = hierarchyEdges(objects, orgId, kinds).find((e) => e.to.id === op.roleId)?.from.id;
          const bossNode = boss ? nodeOf(objects.find((o) => o.subject.kind === 'role' && o.subject.id === boss)?.values.executionScope) : undefined;
          if (boss && bossNode !== undefined && bossNode !== op.businessId) {
            const cut = await this.setSupervisor(this.company ?? company, op.roleId, undefined, orgId);
            if ('text' in cut) done = `${done}，${cut.text}`;
            else done = cut.ok ? `${done}，已移除原上级` : `${done}，无法移除原上级：${errorText(cut.error, cut.hint)}`;
          }
        }
        break;
      }
      case 'role.tags':
        outcome = await this.command('organization', 'organization.update', company.world, { subject, changes: { permissionTags: op.tags } }, roleObject?.version);
        done = '已更新权限标签';
        break;
      case 'role.replace': {
        // 换的是同一家的另一个登录：思考强度、权限模式照旧带上（selection 是整份换掉的）
        const seat = this.world.seats?.get(op.roleId);
        const same = seat?.driverId === op.driverId;
        const selection = {
          accountRef: op.accountRef,
          driverId: op.driverId,
          ...(op.model ? { model: op.model } : {}),
          ...(same && seat.reasoningEffort ? { reasoningEffort: seat.reasoningEffort } : {}),
          ...(same && seat.permissionMode ? { permissionMode: seat.permissionMode } : {}),
        };
        outcome = await this.command('harness', 'occupancy.replace', role, { occupancyGeneration: generation, selection, carryContext: op.mode === 'carry' });
        done = op.mode === 'carry' ? '已更换 Agent，保留上下文' : '已更换 Agent，交接上下文摘要';
        break;
      }
      case 'role.stopSubagent': {
        const child = this.manage.live.get(op.roleId)?.find((b) => b.kind === 'subagent' && b.subagentId === op.subagentId);
        if (!child) return this.say({ tone: 'error', text: '子 Agent 已停止' });
        outcome = await this.command('harness', 'occupancy.stopSubagent', role, { parent: child.target, subagentId: op.subagentId });
        done = '已停止子 Agent';
        break;
      }
      case 'skill.update': {
        const source = this.folderRef(company, op.rootId, op.relativePath);
        const x = await this.command('organization', 'extensions.updateSkill', company.world, { packageId: op.packageId, source, roleIds: [op.roleId] });
        const skill = x.ok ? (x.value as { version?: string } | undefined) : undefined;
        done = `已更新技能${skill?.version ? `：${op.packageId} ${skill.version}` : ''}`;
        outcome = x;
        break;
      }
      case 'skill.export': {
        const destination = this.folderRef(company, op.rootId, op.relativePath);
        outcome = await this.command('organization', 'extensions.shareSkill', company.world, { skill: { packageId: op.packageId, version: op.version }, destination });
        done = `已导出：${op.packageId} ${op.version}`;
        break;
      }
      case 'assignment.withdraw':
      case 'assignment.transfer': {
        const a = this.findAssignment(op.assignmentId);
        if (!a) return this.say({ tone: 'error', text: '无法读取任务，请刷新后重试' });
        const toRole = op.kind === 'assignment.transfer' ? this.address(op.toRoleId) : undefined;
        if (op.kind === 'assignment.transfer' && !toRole) return this.say({ tone: 'error', text: '未找到目标岗位' });
        const params = { actionId: id(), assignmentId: op.assignmentId, stateVersion: a.state?.version ?? a.version ?? 1, reason: op.reason, ...(toRole ? { toRole } : {}) };
        outcome = await this.command('collaboration', op.kind === 'assignment.withdraw' ? 'assignments.withdraw' : 'assignments.transfer', a.assignment.origin.role, params);
        if (outcome.ok) this.invalidateDispatch(op.assignmentId);
        done = op.kind === 'assignment.withdraw' ? '已撤回任务' : '已转派';
        break;
      }
      case 'assignment.rework': {
        const a = this.findAssignment(op.assignmentId);
        if (!a) return this.say({ tone: 'error', text: '无法读取任务，请刷新后重试' });
        outcome = await this.command('work', 'assignments.returnForRework', a.assignment.origin.role, { assignmentId: op.assignmentId, messageId: id(), body: op.body }, a.version);
        if (outcome.ok) this.invalidateDispatch(op.assignmentId);
        done = '已退回返工';
        break;
      }
      case 'revision.restore': {
        const object = this.object(op.subject.kind, op.subject.id);
        outcome = op.what === 'object'
          ? await this.command('organization', 'organization.update', company.world, { subject: engineSubject(op.subject), restoreVersion: op.version }, object?.version)
          : await this.command('organization', 'organization.reviseSettings', company.world, { subject: engineSubject(op.subject), restoreVersion: op.version }, object?.settingsVersion ?? 0);
        done = `已恢复到第 ${op.version} 版`;
        break;
      }
      case 'accounts.configure': {
        const x = await this.command('harness', 'agents.configureAccounts', company.world, op.params);
        if (x.ok && x.value) {
          this.fresh('accounts', ++this.ticket);
          this.manage.accountSettings = x.value as AccountSettings;
          delete this.manage.errors.accounts;
        }
        const p = op.params;
        done = p.action === 'automatic' ? (p.enabled ? '已开启自动换账号' : '已关闭自动换账号')
          : p.action === 'saveAgy' ? '已保存账号' : p.action === 'selectAgy' ? '已切换账号' : '已删除账号';
        outcome = x;
        break;
      }
      case 'account.register': {
        const { deviceId, instanceId } = company.world;
        const x = await this.command('harness', 'occupancy.registerAccount', company.world, { execution: { deviceId, instanceId }, driverId: op.driverId, configRef: op.configRef, authMode: op.authMode });
        if (x.ok) {
          const ref = (x.value as { accountRef?: string } | undefined)?.accountRef ?? op.configRef;
          this.manage.accounts.push({ accountRef: ref, driverId: op.driverId, configRef: op.configRef, authMode: op.authMode });
          done = `已添加 Agent：${ref}`;
        }
        outcome = x;
        break;
      }
      case 'notifications':
        // 带上刚读到的版本号引擎也报写冲突，不带才收（Chaunyzhang/rawdesk#7）
        outcome = await this.command('collaboration', 'notifications.configure', company.world, { enabled: op.enabled, sound: op.sound });
        done = '已保存';
        break;
      case 'company.rename': {
        const object = this.object('company', company.world.worldId);
        outcome = await this.command('organization', 'organization.update', company.world, { subject: { kind: 'world', id: company.world.worldId }, changes: { displayName: op.name } }, object?.version);
        done = '已更新世界名称';
        break;
      }
      case 'company.office': {
        const object = this.object('company', company.world.worldId);
        outcome = await this.command('organization', 'organization.update', company.world, { subject: { kind: 'world', id: company.world.worldId }, changes: { office: op.office } }, object?.version);
        done = '已更新默认目录';
        break;
      }
      case 'business.rename': {
        const object = this.object('node', op.businessId);
        outcome = await this.command('organization', 'organization.update', company.world, { subject: { kind: 'node', id: op.businessId }, changes: { displayName: op.name } }, object?.version);
        done = '已更新名称';
        break;
      }
      case 'business.rules': {
        const object = this.object('node', op.businessId);
        outcome = await this.command('organization', 'organization.reviseSettings', company.world, { subject: { kind: 'node', id: op.businessId }, settings: { rules: op.rules } }, object?.settingsVersion ?? 0);
        done = '已保存，下一轮生效';
        break;
      }
      case 'business.roots': {
        const object = this.object('node', op.businessId);
        outcome = await this.command('organization', 'organization.update', company.world, { subject: { kind: 'node', id: op.businessId }, changes: { roots: op.roots } }, object?.version);
        done = '已更新工作目录';
        break;
      }
      case 'runtime.rollback': {
        const updateId = this.manage.runtime?.updateId;
        const x = await desk.runtime().rollback(id(), updateId ? { updateId } : {});
        outcome = 'error' in x && x.error ? { ok: false, error: x.error } : { ok: true };
        done = '正在回退';
        break;
      }
      case 'folder.add': {
        const x = await desk.organization().chooseFolder();
        if (x.ok && !x.value) return;
        outcome = x.ok ? { ok: true } : { ok: false, error: x.error };
        done = '已添加目录';
        break;
      }
      case 'rules.set':
        outcome = await this.ownerChange('approvals.setRules', { rules: op.rules }, this.world.rules.version);
        done = '已更新审批规则';
        break;
      case 'grant.set': {
        const current = this.world.grants.grants.find((g) => nodeOf(g.grant) === op.businessId && g.grant.credentialRef === op.credentialRef);
        const { deviceId, instanceId } = company.world;
        const grant = { ...nodeScope(company.world.worldId, op.businessId), credentialRef: op.credentialRef, execution: current?.grant.execution ?? { deviceId, instanceId }, granted: op.granted };
        outcome = await this.ownerChange('privacy.setGrant', { grant }, current?.version ?? 0);
        done = op.granted ? '已授权' : '已取消授权';
        break;
      }
      case 'item.skip':
      case 'item.answer': {
        const item = latestItems(this.world.inbox.items, [...this.chats.values()].flatMap(c => c.timeline.entries)).get(op.itemId);
        if (!item || item.status !== 'open') return;
        if (op.kind === 'item.skip') {
          if (item.questionState !== 'pending') return;
          outcome = await this.command('collaboration', 'inbox.reply', company.world,
            { itemId: item.itemId, kind: 'skip', causeKind: 'message', causeId: item.sourceId }, item.version);
          done = '已跳过';
          break;
        }
        // Agent 在它自己的权限模式下问的（execution.permissionPending）：针对的是那次工具调用，回 allow / deny
        const permission = item.kind === permissionAsk;
        const option = permission ? permissionAnswers.find((a) => a.label === op.option)?.value : op.option;
        const params = {
          kind: item.kind === 'decision' ? 'decision' : 'answer', itemId: item.itemId, messageId: id(), causeKind: permission ? 'action' : 'message', causeId: item.sourceId,
          ...(option ? { option } : {}), ...(op.body ? { body: op.body } : {}),
        };
        outcome = await this.command('collaboration', 'inbox.reply', company.world, params, item.version);
        done = '已发送';
        break;
      }
      case 'limit.set': {
        const scope = op.scope;
        const balance =
          'windowId' in scope
            ? this.manage.budget?.accountWindows.find((b) => b.scope.scopeId === scope.scopeId && b.scope.windowId === scope.windowId)
            : scope.kind === 'company'
              ? this.manage.budget?.world
              : this.manage.businessBudgets.get(scope.scopeId)?.node;
        const ledger = 'windowId' in scope ? scope : { kind: ledgerKind(scope.kind), scopeId: scope.scopeId };
        outcome = await this.ownerChange('budget.setLimit', { limit: { scope: ledger, limit: op.limit } }, balance?.limitVersion ?? 0);
        done = '已更新上限';
        break;
      }
      case 'org.create': {
        outcome = await this.command('organization', 'tools.call', company.world, {
          name: 'templates.createOrganization',
          input: { templateId: op.templateId, name: op.name },
        });
        if (outcome.ok) this.orgChartFingerprint = '';
        done = `已创建组织“${op.name}”`;
        break;
      }
      case 'org.addNode': {
        outcome = await this.command('organization', 'tools.call', company.world, {
          name: 'templates.addNode',
          input: {
            orgId: op.orgId,
            kind: op.nodeKind,
            name: op.name,
            ...(op.parentNodeId ? { parentNodeId: op.parentNodeId } : {}),
          },
        });
        if (outcome.ok) this.orgChartFingerprint = '';
        done = `已添加${op.kindLabel ?? DEFAULT_NODE_KIND_LABEL}“${op.name}”`;
        break;
      }
      case 'org.addTemplateRole': {
        const roleName = op.name?.trim();
        const added = await this.command('organization', 'tools.call', company.world, {
          name: 'templates.addRole',
          input: {
            orgId: op.orgId,
            kind: op.roleKind,
            ...(op.nodeId ? { nodeId: op.nodeId } : {}),
            ...(roleName ? { name: roleName } : {}),
          },
        });
        outcome = added;
        if (added.ok) this.orgChartFingerprint = '';
        const status = added.ok && (added.value as { output?: { readiness?: { ready?: boolean | null; reasonCode?: string } } })?.output?.readiness;
        done = `已添加岗位“${roleName || op.roleKindLabel || op.roleKind}”` +
          (status && status.ready === true ? '，配置已就绪' : status && status.reasonCode === 'notConnected'
            ? '，请在岗位设置里连接 Agent 后再派单' : '，派单前请核对岗位的 Agent、模型和工作目录');
        break;
      }
      case 'org.addRole': {
        const node = company.structure?.objects.find(o => o.subject.kind === 'node' && o.subject.id === op.nodeId);
        const executionScope = node && !node.carriesBudget && !node.carriesCredentials
          ? node.values.executionScope ?? worldScope(company.world.worldId) : scopeOf(company.world.worldId, op.nodeId);
        const roleId = `role-${id().slice(0, 8)}`;
        outcome = await this.command(
          'organization',
          'organization.create',
          company.world,
          {
            kind: 'role',
            id: roleId,
            ...(op.orgId ? { orgId: op.orgId } : {}),
            ...(op.nodeId ? { nodeId: op.nodeId } : {}),
            displayName: op.name,
            executionScope,
            ...(op.responsibility ? { responsibility: op.responsibility } : {}),
          },
          0,
        );
        done = `已创建岗位“${op.name}”`;
        if (outcome.ok && op.supervisorId) {
          await this.readOrganization(company);
          const linked = await this.setSupervisor(this.company ?? company, roleId, op.supervisorId, op.orgId);
          if (!linked.ok) {
            done = 'text' in linked ? `已创建岗位“${op.name}”，${linked.text}` : `已创建岗位“${op.name}”，无法设置上级：${errorText(linked.error, linked.hint)}`;
          }
        }
        if (outcome.ok) this.orgChartFingerprint = '';
        break;
      }
      case 'org.archive': {
        const object = this.object(op.subject.kind, op.subject.id);
        const version = object?.version ?? (op.subject.kind === 'org' ? company.structure?.orgs?.find((o) => o.id === op.subject.id)?.revision : undefined);
        outcome = await this.command('organization', 'organization.archive', company.world, { subject: engineSubject(op.subject) }, version);
        if (outcome.ok) this.orgChartFingerprint = '';
        done = '已归档';
        break;
      }
      case 'skill.install': {
        const source = { ownerDeviceId: company.world.deviceId, rootId: op.rootId, relativePath: op.relativePath || '.' };
        const x = await this.command('organization', 'extensions.installSkill', company.world, { source, roleIds: [op.roleId] });
        const skill = x.ok ? (x.value as { name?: string; version?: string } | undefined) : undefined;
        done = `已安装技能${skill?.name ? `：${skill.name} ${skill.version ?? ''}` : ''}`;
        outcome = x;
        break;
      }
      case 'worker.spawn': {
        const parent = this.address(op.parentRoleId);
        outcome = await this.command('work', 'organization.spawnWorker', parent, { displayName: op.displayName, baseRoleId: op.baseRoleId });
        done = `已派出临时 Worker“${op.displayName}”`;
        break;
      }
      case 'plugin.install': {
        const instance = { deviceId: company.world.deviceId, instanceId: company.world.instanceId };
        outcome = await this.command('organization', 'plugins.install', instance, { path: op.path });
        if (outcome.ok) {
          this.pluginFingerprint = '';
          this.orgChartFingerprint = '';
        }
        done = '已安装模板';
        break;
      }
      case 'plugin.uninstall': {
        const instance = { deviceId: company.world.deviceId, instanceId: company.world.instanceId };
        outcome = await this.command('organization', 'plugins.uninstall', instance, { id: op.id });
        if (outcome.ok) {
          this.pluginFingerprint = '';
          this.orgChartFingerprint = '';
        }
        done = '已卸载模板';
        break;
      }
      case 'plugin.restore': {
        const instance = { deviceId: company.world.deviceId, instanceId: company.world.instanceId };
        outcome = await this.command('organization', 'plugins.restore', instance, { id: op.id });
        if (outcome.ok) {
          this.pluginFingerprint = '';
          this.orgChartFingerprint = '';
        }
        done = '已装回模板';
        break;
      }
    }
    if (op.kind.startsWith('plugin.')) this.nextPluginRead = 0;
    if (op.kind === 'accounts.configure' || op.kind === 'account.register' || op.kind === 'agent.login' ||
        op.kind === 'folder.add' || op.kind === 'runtime.rollback') this.nextSettingsRead = 0;
    if (outcome.ok && (op.kind === 'agent.login' || op.kind === 'account.register' ||
        (op.kind === 'accounts.configure' && (op.params.action === 'selectAgy' || op.params.action === 'saveAgy'))))
      this.invalidateCatalog();
    let watched: WatchedHandoff | undefined;
    if (outcome.ok && role && (op.kind === 'role.agent' || op.kind === 'role.connect' || op.kind === 'role.replace')) {
      const summary = (op.kind === 'role.replace' ? op.mode : op.handoff) === 'summary';
      if (summary && 'pendingHandoff' in outcome && typeof outcome.pendingHandoff === 'string') {
        this.handoffs.set(role, { id: outcome.pendingHandoff, generation: this.world.seats?.get(role.roleId)?.occupancyGeneration ?? generation });
        watched = this.handoffs.get(role);
        (this.world.handoffNotices ??= new Map()).set(role.roleId, { pending: true, text: '正在交接摘要，完成后切换 Agent' });
      } else {
        this.handoffs.set(role);
        this.world.handoffNotices?.delete(role.roleId);
      }
    }
    if (outcome.ok && 'pendingHandoff' in outcome && outcome.pendingHandoff &&
        (op.kind === 'role.agent' || op.kind === 'role.connect' || op.kind === 'role.replace')) {
      done = (op.kind === 'role.replace' ? op.mode : op.handoff) === 'summary' ? '正在交接摘要，完成后切换 Agent' : '正在交接，完成后切换 Agent';
    }
    if (outcome.ok && (op.kind === 'role.replace' || op.kind === 'role.model' || op.kind === 'role.permission' || op.kind === 'role.connect' || op.kind === 'role.agent')) {
      // 写入后的绑定优先于仍在途的旧快照。
      await this.readAgents(company).catch(error => console.error('刷新岗位设置失败', error));
    }
    // A concurrent status read may already have resolved or superseded the receipt.
    if (watched && role && this.handoffs.get(role) !== watched) return;
    if (!outcome.ok && outcome.error?.code === 'INVALID_ARGUMENT' && outcome.error.location === 'local' &&
        (op.kind === 'role.model' || op.kind === 'role.permission')) {
      this.say({ tone: 'error', text: '引擎未接受这次设置，原设置已保留。请检查桌面端与引擎版本是否匹配。' });
    } else if (outcome.cancelled) this.say({ tone: 'error', text: '已取消，未更改' });
    else this.say(outcome.ok ? { tone: 'ok', text: done } : { tone: 'error', text: errorText(outcome.error, outcome.hint) });
    // The commit notification can arrive before the command receipt.
    if (!(outcome.ok && this.feed.ready && op.kind === 'notifications')) void this.refresh();
  }
}
