import type { StatsRange } from './view.js';
import type { ApprovalCard } from '@rawdesk/contracts/approval';
import type { Message, MessageAttachment } from '@rawdesk/contracts/base';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import type { Entry } from './timeline.js';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { RoundAttemptState, RoundRef } from '@rawdesk/contracts/round';
import { buildSampleOrgCharts, emptyManage, samplePlugins, sampleTemplates, type ManageData } from './fixtures.js';
import type { BusinessTarget, CompanySection, DockPanel, EngineOp, Notice, RoleSection } from './ops.js';
import type { PickedFolder } from './actions.js';
import { Levels } from './levels.js';
import { adoptPreviews, type PendingFile } from '../../shared/api/index.js';
import { worldId, device, inboxItem, workspace, item, message, now, occupancy, reportTimeline, sampleTimeline, role, roundRef, worlds, type World } from './fixtures.js';

/*
 * 模拟引擎（老板 2026-12-04 定：先全能点，用模拟引擎）。
 * 数据全是接口里的类型（和 fixtures 同一套），动作照接口的操作名：
 *   conversation.send（说话 / 插话）、occupancy.interrupt（打断这一轮）、approvals.approve / reject、回快捷回复。
 * Agent 收到话以后一步一步干活（每步先出工具调用和进度，再出结果），最后说一段话；要动不可逆的东西时停下来发批准卡。
 * 以后接真引擎：页面不动，把这一层换成 preload 的接口。
 */

/** business 是业务页（老板 2026-12-08）：点侧栏的业务进来，看的是 Route.node 那个业务 */
export type Page = 'chat' | 'inbox' | 'org' | 'stats' | 'business';
export type InboxTab = 'pending' | 'done';
/** 本机设置（“设置”窗口，⌘,）的分区：换一个世界还在的（老板 2026-12-06）。agents 是 Agent 登录（原“账号”），files 是文件访问（原本机的“工作目录”），templates 是模板 */
export type SettingsSection = 'appearance' | 'notifications' | 'agents' | 'files' | 'templates' | 'versions';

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

/** 一步：工具调用 → 进度 → 结果 */
interface Step {
  kind: RoundActivityItem['activity']['kind'];
  tool: string;
  text: string;
  progress: string;
}

interface Plan {
  steps: Step[];
  reply: string;
  /** 干完要停下来等老板批准的事 */
  approval?: { repository: string; number: number; report: string; options: string[] };
  /** 这一轮做完把这个岗位开着的非批准类事项标成处理完（老板回了话） */
  resolves?: boolean;
}

interface Run {
  ref: RoundRef;
  view: RoundActivityView;
  plan: Plan;
  /** 下一步做第几件 */
  at: number;
  /** 开头想过一下了（模拟引擎每轮先报一条思考，像 Claude Code 的 thinking 块） */
  thought?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** 预览里每种通知事件对应哪些找老板的事，照引擎的默认（packages/domains/owner-inbox 的 notificationKinds） */
const previewKinds = {
  ownerAction: ['approval', 'material', 'question', 'decision', 'execution.formPending', 'execution.permissionPending'],
  problems: ['execution.VENDOR_ERROR', 'execution.ACCOUNT_LOGIN_REQUIRED', 'execution.ACCOUNT_QUOTA_EXHAUSTED', 'execution.accountMissing', 'execution.invalidReport', 'execution.unsent', 'execution.processStopFailed', 'budget.alert'],
  system: ['runtime.failed', 'runtime.buildFailed'],
};

const tick = 650;

/** 逐字说话（流式输出）：每 30–50 毫秒吐 2–6 个字（2026-12-06 定的节奏） */
const between = (low: number, high: number) => low + Math.floor(Math.random() * (high - low + 1));

const cmd = (text: string, progress: string): Step => ({ kind: 'command', tool: 'Bash', text, progress });
const read = (text: string): Step => ({ kind: 'toolCall', tool: 'Read', text, progress: '读取中' });
const search = (text: string): Step => ({ kind: 'toolCall', tool: 'Grep', text, progress: '搜索中' });
const edit = (text: string): Step => ({ kind: 'fileChange', tool: 'Edit', text, progress: '写入中' });

/** 岗位属于哪个业务（照组织数据），决定它干活时碰哪些文件 */
const areaOf = (roleId: string) => (roleId.startsWith('b0-') ? 'web' : roleId.startsWith('b1-') ? 'orders' : roleId.startsWith('worker-') ? 'web' : 'ceo');

const shorten = (text: string, n = 24) => (text.length > n ? `${text.slice(0, n)}…` : text);

const wantsShip = (text: string) => /合并|上线|发布|部署|merge|提\s*PR|发版/i.test(text);

function planFor(roleId: string, said: string | undefined, round: number): Plan {
  const area = areaOf(roleId);
  const ask = said ? `「${shorten(said)}」` : '';
  if (area === 'ceo') {
    return {
      steps: [read('网站 Leader 今天的汇报'), read('企业订单 Leader 今天的汇报'), search('找老板的事里还开着的件')],
      reply: said
        ? `收到${ask}。我已经转给对应业务的 Leader：\n\n- 网站：今天内给改版方案\n- 企业订单：先把报价单的折扣规则理清，再给方案\n\n他们会照这个格式回我：\n\n\`\`\`\n进度：做到哪了\n卡在：缺什么、等谁\n要老板定：哪几件\n\`\`\`\n\n有结果我在这里汇总给你。`
        : '今天的进度：网站首页改版代码已就绪，卡在素材；企业订单的报价单服务等你批准合并。其余都在按计划走。',
    };
  }
  const ship = !!said && wantsShip(said);
  const steps =
    area === 'web'
      ? [read('src/pages/index.tsx'), search('Hero|PricingTable'), edit('src/components/PricingTable.tsx'), cmd('pnpm test', '跑测试 37/52'), cmd('pnpm build', '打包中')]
      : [read('quote-service/src/pricing.ts'), edit('quote-service/src/pricing.ts'), cmd('pnpm test', '跑测试 28/42'), cmd('node scripts/preview-quote.js', '生成预览报价单')];
  const reply = said
    ? ship
      ? `按${ask}改好了，PR 已提。合并会直接部署到正式环境，在下面等你批准。`
      : area === 'web'
        ? `按${ask}改完了：\n\n- 价格表换成三档，改在 \`src/components/PricingTable.tsx\`\n- 测试 **52/52** 全过，本地构建通过\n\n| 档位 | 原价 | 新价 |\n|---|---|---|\n| 基础 | ¥99 | ¥79 |\n| 专业 | ¥199 | ¥169 |\n\n要上线的话跟我说一声，我提 PR。`
        : `按${ask}改完了：\n\n1. 报价单按客户等级打折，改在 \`quote-service/src/pricing.ts\`\n2. 测试 **42/42** 全过\n\n\`\`\`\nnode scripts/preview-quote.js --client acme\n\`\`\`\n\n用上面这条能本地生成一张预览报价单。要上线的话跟我说一声，我提 PR。`
    : '接着上次的活做完了，测试全过。';
  return {
    steps,
    reply,
    resolves: !!said,
    ...(ship
      ? {
          approval: {
            repository: area === 'web' ? 'yiren/website' : 'yiren/quote-service',
            number: 200 + round,
            report: `${said ? `按你说的${ask}改完了。` : ''}改动在 ${area === 'web' ? '首页和价格页' : '报价单生成'}，测试全过，预览环境验证过。\n\n合并到 main 会自动部署到正式环境，客户马上能看到。`,
            options: ['先部署到预览环境给我看', '今晚 10 点后再合并'],
          },
        }
      : {}),
  };
}

const continuation = (approved: boolean, reason: string | undefined, number: number): Plan =>
  approved
    ? {
        steps: [cmd(`gh pr merge ${number} --squash`, '合并中'), cmd('等正式环境部署完成', '部署 3/4'), cmd('curl -sI https://yiren.example.com', '检查线上')],
        reply: `合并好了，#${number} 已部署到正式环境，线上检查通过。`,
      }
    : {
        steps: [read(`PR #${number} 的改动`)],
        reply: `收到，不合并${reason ? `。按你的意见「${shorten(reason, 30)}」` : ''}，我改完再提给你。`,
      };

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${++sequence}`;

function emptyChat(roleId: string) {
  return {
    roleId, messages: [] as Message[], deliveries: [] as MessageDelivery[], rounds: [] as RoundActivityView[],
    drafts: {} as Record<string, string>, inserts: new Map<string, string>(), history: [] as Entry[],
  };
}

/** 模拟引擎在开轮和插话处直接标出读入点。 */
function snapshot(c: ReturnType<typeof emptyChat>) {
  const timeline = sampleTimeline(c.rounds, c.drafts[c.rounds.at(-1)?.round.roundId ?? '']);
  const entries = [...c.history];
  const messages = new Map(c.messages.map(m => [m.messageId, m]));
  const letter = (id: string, ref?: RoundRef, readMode: 'start' | 'insert' = 'start') => {
    entries.push({ kind: 'message', commitSequence: entries.length, value: messages.get(id)!,
      ...(ref ? { readRound: ref, readMode, status: 'consumed' as const } : { status: 'pending' as const }) });
  };
  const inserted = new Set(c.inserts.values());
  for (const e of timeline.entries) {
    if (e.kind === 'round') {
      for (const d of c.deliveries) {
        if (d.round?.attemptId === e.round.attemptId && !inserted.has(d.message.messageId)) letter(d.message.messageId, e.round);
      }
    }
    const id = e.kind === 'activity' && c.inserts.get(e.value.sourceId);
    if (id && e.kind === 'activity') letter(id, e.value.round, 'insert');
    else entries.push({ ...e, commitSequence: entries.length });
  }
  for (const d of c.deliveries) if (!d.round) letter(d.message.messageId);
  return { ...timeline, entries };
}

function approvalCard(roleId: string, ref: RoundRef, a: NonNullable<Plan['approval']>): ApprovalCard {
  const actionId = nextId(`${roleId}-action`);
  return {
    version: 1,
    report: a.report,
    options: a.options,
    round: ref,
    approval: { approvalId: `${actionId}-approval`, actionId, itemId: `${actionId}-item`, state: 'pending' },
    action: {
      bindingDigest: '0'.repeat(64),
      coverage: [],
      binding: {
        actionId,
        worldId,
        scope: 'world',
        execution: device,
        mailbox: { role: role(roleId), conversationId: `${roleId}-chat`, messageId: `${actionId}-mail` },
        operation: 'pullRequest.merge',
        parameterDigest: '0'.repeat(64),
        request: { kind: 'session', connectionId: 'connection-1', requestId: `${actionId}-request` },
        target: { kind: 'pullRequestMerge', pullRequest: { repository: a.repository, number: a.number }, headSha: 'a'.repeat(40), strategy: 'squash', targetBranch: 'main' },
        originalAction: {
          sourceId: `${actionId}-source`,
          commandId: `${actionId}-command`,
          causeId: `${actionId}-cause`,
          holder: device,
          round: ref,
          settingsVersion: '1',
          originalRef: `${actionId}-original`,
          worldId,
          scope: 'world',
        },
        grantVersion: 1,
        ruleVersion: 1,
        expiresAtMs: now + 7 * 60 * 60_000,
      },
    },
  };
}

export class LiveDesk {
  world: World;
  route: Route;
  /** 侧栏跟到哪一层、每个业务上次打开的人 */
  readonly levels = new Levels();
  private chats = new Map<string, ReturnType<typeof emptyChat>>();
  private runs = new Map<string, Run>();
  private rounds = new Map<string, number>();
  private version = 0;
  private listeners = new Set<() => void>();
  notice: Notice | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private manage: ManageData = {
    ...emptyManage(),
    notifications: { settings: { enabled: false, sound: false }, kinds: previewKinds, version: 0 },
    // 预览用：这台电脑登记了一个目录（就是各业务在用的那个），引擎有上一版可退
    folders: [{ ownerDeviceId: 'device-1', rootId: 'root-1', localPath: '~/yiren' }],
    runtime: { build: '8c1f2a94e7', stage: 'idle', previous: '3b7d0e15c2' },
    // 预览用的预算：钱是百万分之一美元，订阅窗口的额度是万分比
    budget: {
      commitSequence: 1,
      world: { scope: { kind: 'world', scopeId: 'company-0', currency: 'USD' }, used: 41_820_000, reserved: 1_200_000, correction: 0, limit: 100_000_000, limitVersion: 1 },
      accountWindows: [
        { scope: { kind: 'accountWindow', scopeId: 'claude-main', windowId: '5h' }, used: 4_200, reserved: 0, correction: 0, limit: 8_000, limitVersion: 1 },
        { scope: { kind: 'accountWindow', scopeId: 'claude-main', windowId: '7d' }, used: 2_600, reserved: 0, correction: 0, limitVersion: 0 },
      ],
    },
    businessBudgets: new Map([
      ['business-0', { commitSequence: 1, world: { scope: { kind: 'world', scopeId: 'company-0', currency: 'USD' }, used: 0, reserved: 0, correction: 0, limitVersion: 0 }, accountWindows: [], node: { scope: { kind: 'node', scopeId: 'business-0', currency: 'USD' }, used: 28_400_000, reserved: 1_200_000, correction: 0, limit: 60_000_000, limitVersion: 1 } }],
      ['business-1', { commitSequence: 1, world: { scope: { kind: 'world', scopeId: 'company-0', currency: 'USD' }, used: 0, reserved: 0, correction: 0, limitVersion: 0 }, accountWindows: [], node: { scope: { kind: 'node', scopeId: 'business-1', currency: 'USD' }, used: 13_420_000, reserved: 0, correction: 0, limitVersion: 0 } }],
    ]),
  };

  constructor() {
    this.world = structuredClone(worlds.typical);
    // 预览用：每个业务都在登记过的那个目录里干活（业务设置 › 工作目录看得到“首选”）
    for (const o of this.world.organization.worlds[0]?.structure?.objects ?? [])
      if (o.subject.kind === 'node') o.values.roots = { roots: [{ kind: 'folder', workspace }], preferredRoot: workspace };
    this.world.inbox.items = [];
    this.world.approvals = new Map();
    for (const id of [...this.world.occupancy.keys()]) this.world.occupancy.set(id, occupancy(id, 'none'));
    this.world.rules = {
      version: 1,
      rules: [
        { ruleId: 'rule-1', operation: 'pullRequest.merge', repository: 'yiren/website', targetBranch: 'main' },
        { ruleId: 'rule-2', operation: 'pullRequest.merge', repository: 'yiren/quote-service', targetBranch: 'main' },
        { ruleId: 'rule-3', operation: 'git.push', repository: 'yiren/website', targetBranch: 'main' },
        { ruleId: 'rule-4', operation: 'release.publish' },
        { ruleId: 'rule-5', operation: 'payment.send' },
      ],
    };
    this.world.grants.grants = [
      { version: 1, grant: { scope: 'node', worldId, scopeId: 'business-0', execution: device, credentialRef: 'GitHub（yiren 组织）', granted: true } },
      { version: 1, grant: { scope: 'node', worldId, scopeId: 'business-0', execution: device, credentialRef: 'Vercel 部署令牌', granted: true } },
      { version: 1, grant: { scope: 'node', worldId, scopeId: 'business-0', execution: device, credentialRef: 'Stripe 正式密钥', granted: false } },
    ];
    this.manage.templates = structuredClone(sampleTemplates);
    this.manage.plugins = structuredClone(samplePlugins);
    this.manage.orgCharts = buildSampleOrgCharts(this.world.organization.worlds[0], new Set(this.manage.templates.map((t) => t.id)));
    this.route = { page: 'chat', roleId: 'ceo', inboxTab: 'pending', dock: false, sidebar: true, focus: 0 };
    this.seed();
  }

  // ---------- 给 React 的订阅 ----------

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.version;

  private changed() {
    this.version++;
    for (const l of this.listeners) l();
  }

  /** 某个岗位的对话：页面的 view 函数按“当前对话”读 World.chat */
  worldFor(roleId: string): World {
    return { ...this.world, manage: this.manage, chat: { roleId, timeline: snapshot(this.chat(roleId)) } };
  }

  private chat(roleId: string) {
    let c = this.chats.get(roleId);
    if (!c) {
      c = emptyChat(roleId);
      this.chats.set(roleId, c);
    }
    return c;
  }

  // ---------- 去处 ----------

  go(route: Partial<Route>) {
    this.route = this.levels.follow(this.route, route, this.world);
    this.changed();
  }

  // ---------- 接口动作 ----------

  /** conversation.send：没在干活就开一轮；在干活就是插话，下一步之前插进这一轮。带的文件记成假附件，图接着用托盘里的预览 */
  send(roleId: string, text: string, files?: readonly PendingFile[]) {
    const body = text.trim();
    if (!body && !files?.length) return;
    const c = this.chat(roleId);
    const id = nextId(`${roleId}-message`);
    const attachments = files?.map((f, i) => fakeAttachment(`${id}-${i}`, f));
    if (files && attachments) adoptPreviews(files, attachments);
    c.messages.push({ ...message(id, `${roleId}-chat`, body, roleId), ...(attachments?.length ? { attachments } : {}) });
    const run = this.runs.get(roleId);
    const delivery: MessageDelivery = { message: { role: role(roleId), conversationId: `${roleId}-chat`, messageId: id }, commandId: `${id}-command`, state: 'queued' };
    c.deliveries.push(delivery);
    if (!run) this.start(roleId, body, [delivery]);
    this.changed();
  }

  /** occupancy.interrupt：这一轮停在这里，还没进轮的话留着，下一轮带上；正说到一半的停在当前位置，说出来的那半段记成这轮的话 */
  interrupt(roleId: string) {
    const run = this.runs.get(roleId);
    if (!run) return;
    clearTimeout(run.timer);
    const c = this.chat(roleId);
    const half = c.drafts?.[run.ref.roundId];
    if (half !== undefined) {
      if (half) run.view.items.push(item(run.ref, run.view.items.length, 'speech', half));
      delete c.drafts?.[run.ref.roundId];
    }
    this.runs.delete(roleId);
    run.view.state = 'terminated';
    delete run.view.latestProgress;
    this.setState(roleId, 'none');
    this.changed();
  }

  approve(itemId: string) {
    this.decide(itemId, 'approved');
  }

  reject(itemId: string, reason: string) {
    this.decide(itemId, 'rejected', reason.trim() || undefined);
  }

  /** 回 Agent 给的快捷回复：把那句话发进对话，Agent 撤回这次申请、照这句话重来 */
  option(itemId: string, text: string) {
    const card = this.world.approvals.get(itemId);
    const entry = this.world.inbox.items.find((i) => i.itemId === itemId);
    if (!card || !entry || card.approval.state !== 'pending') return;
    card.approval.state = 'requestClosed';
    entry.status = 'resolved';
    this.moveToEnd(entry);
    const roleId = entry.sourceRole.roleId;
    this.setState(roleId, 'none');
    this.send(roleId, text);
  }

  /**
   * 选工作目录（预览里没有系统选目录框）：轮流假装选了两个——登记目录 ~/yiren 下面的 website（换算成 root-1 + website），
   * 和一个没登记过的 ~/clients/acme（顺手登记成 root-2）
   */
  pickFolder(): Promise<PickedFolder | undefined> {
    const outside = this.picks++ % 2 === 1;
    if (!outside) return Promise.resolve({ ref: { ownerDeviceId: 'device-1', rootId: 'root-1', relativePath: 'website' }, path: '~/yiren/website' });
    if (!this.manage.folders.some((f) => f.rootId === 'root-2')) {
      this.manage.folders = [...this.manage.folders, { ownerDeviceId: 'device-1', rootId: 'root-2', localPath: '~/clients/acme' }];
      this.changed();
    }
    return Promise.resolve({ ref: { ownerDeviceId: 'device-1', rootId: 'root-2', relativePath: '.' }, path: '~/clients/acme' });
  }

  private picks = 0;

  /** 选本机路径（预览里没有系统选目录框）：假装选了一个目录 */
  pickPath(): Promise<string | undefined> {
    return Promise.resolve('~/rawdesk-templates/custom');
  }

  /** 预览模式模板列表已在内存中，刷新为无操作 */
  refreshTemplates(): Promise<void> {
    return Promise.resolve();
  }

  /** “自己回复”：去它的对话，光标放进输入框 */
  reply(roleId: string) {
    this.go({ page: 'chat', roleId, settings: undefined, company: undefined, focus: this.route.focus + 1 });
  }

  // ---------- 引擎里的一轮 ----------

  private start(roleId: string, said: string | undefined, deliveries: MessageDelivery[], plan?: Plan) {
    const n = (this.rounds.get(roleId) ?? 1) + 1;
    this.rounds.set(roleId, n);
    const ref = roundRef(roleId, n);
    const view: RoundActivityView = { round: ref, state: 'inRound', items: [], unavailable: [] };
    this.chat(roleId).rounds.push(view);
    for (const d of deliveries) Object.assign(d, { state: 'consumed', round: ref });
    const run: Run = { ref, view, plan: plan ?? planFor(roleId, said, n), at: 0 };
    this.runs.set(roleId, run);
    this.setState(roleId, 'inRound', ref);
    this.step(roleId);
  }

  private step(roleId: string) {
    const run = this.runs.get(roleId);
    if (!run) return;
    run.timer = setTimeout(() => {
      // 插话：下一步之前进到这一轮
      const waiting = this.chat(roleId).deliveries.filter((d) => d.state === 'queued');
      for (const d of waiting) {
        Object.assign(d, { state: 'consumed', round: run.ref });
        const marker = item(run.ref, run.view.items.length, 'intervention', '');
        this.chat(roleId).inserts.set(marker.sourceId, d.message.messageId);
        run.view.items.push(marker);
      }
      // 每轮开头先想一下：一条思考记录，带内容和用了多久（真引擎从开源仓的 thinking 活动起才有；契约加上 thinking 前按字符串塞）
      if (!run.thought) {
        run.thought = true;
        const thinking = 'thinking' as RoundActivityItem['activity']['kind'];
        run.view.items.push(item(run.ref, run.view.items.length, thinking, '先看一下相关的文件和最近的改动，再决定从哪里下手。',
          { durationMs: 3200 } as Partial<RoundActivityItem['activity']>));
        this.changed();
        this.step(roleId);
        return;
      }
      const step = run.plan.steps[run.at];
      const open = run.view.items.findLast((i) => i.activity.toolCallId && i.activity.kind !== 'toolResult');
      const done = open && !run.view.items.some((i) => i.activity.kind === 'toolResult' && i.activity.toolCallId === open.activity.toolCallId);
      if (done && open.activity.toolCallId) {
        // 上一步出结果
        run.view.items.push(item(run.ref, run.view.items.length, 'toolResult', '', { toolCallId: open.activity.toolCallId }));
        delete run.view.latestProgress;
      } else if (step) {
        const callId = nextId(`${run.ref.roundId}-call`);
        run.view.items.push(item(run.ref, run.view.items.length, step.kind, step.text, { toolName: step.tool, toolCallId: callId }));
        run.view.latestProgress = [{ toolCallId: callId, sourceSequence: 1, body: step.progress }];
        run.at++;
      } else {
        this.finish(roleId, run, waiting.length > 0 ? waiting : []);
        this.changed();
        return;
      }
      this.changed();
      this.step(roleId);
    }, tick);
  }

  private finish(roleId: string, run: Run, heard: MessageDelivery[]) {
    const interjected = this.chat(roleId).deliveries.filter((d) => d.round?.roundId === run.ref.roundId).length > 1 || heard.length > 0;
    const reply = interjected ? `${run.plan.reply}（中途你插的话也照着改了。）` : run.plan.reply;
    this.speak(roleId, run, reply);
  }

  /**
   * 逐字说出这轮的回复（流式输出）：说到哪记在 chat.drafts 里，每吐一次就通知页面；说完把整段记成一条 speech、删掉 draft，再收尾。
   * 说的时候这轮还在跑：可以打断（停在当前位置），老板发的话照旧排着，收尾时接着开下一轮。
   */
  private speak(roleId: string, run: Run, reply: string) {
    const c = this.chat(roleId);
    const drafts = c.drafts;
    const roundId = run.ref.roundId;
    drafts[roundId] = '';
    const next = () => {
      run.timer = setTimeout(() => {
        const said = drafts[roundId] ?? '';
        if (said.length < reply.length) {
          drafts[roundId] = reply.slice(0, said.length + between(2, 6));
          this.changed();
          next();
          return;
        }
        delete drafts[roundId];
        run.view.items.push(item(run.ref, run.view.items.length, 'speech', reply));
        this.wrap(roleId, run);
        this.changed();
      }, between(30, 50));
    };
    next();
  }

  /** 这轮说完了：收尾（关掉找老板的事、停下来等批准，或者回到空闲、接着开下一轮） */
  private wrap(roleId: string, run: Run) {
    this.runs.delete(roleId);
    if (run.plan.resolves) {
      for (const i of this.world.inbox.items) {
        if (i.status === 'open' && i.kind !== 'approval' && i.sourceRole.roleId === roleId) {
          i.status = 'resolved';
          this.moveToEnd(i);
        }
      }
    }
    if (run.plan.approval) {
      const card = approvalCard(roleId, run.ref, run.plan.approval);
      this.world.approvals.set(card.approval.itemId, card);
      // 这一轮刚来的事：创建时间是现在（通知只提醒窗口开着以后来的）
      this.world.inbox.items.push(inboxItem(card.approval.itemId, 'approval', roleId, `${roleId}-chat`, card.action.binding.actionId, card.report ?? '', 'open', Date.now()));
      run.view.state = 'waitingOwner';
      this.setState(roleId, 'waitingOwner', run.ref);
      return;
    }
    run.view.state = 'idle';
    this.setState(roleId, 'none');
    // 干活时攒下的话还没进任何一轮（打断以后发的）：接着开下一轮
    const left = this.chat(roleId).deliveries.filter((d) => d.state === 'queued');
    if (left.length) this.start(roleId, this.textOf(roleId, left.at(-1)), left);
  }

  private decide(itemId: string, outcome: 'approved' | 'rejected', reason?: string) {
    const card = this.world.approvals.get(itemId);
    const entry = this.world.inbox.items.find((i) => i.itemId === itemId);
    if (!card || !entry || card.approval.state !== 'pending') return;
    const { approvalId, actionId } = card.approval;
    card.approval.state = outcome;
    card.decision = { decisionId: `${actionId}-decision`, approvalId, actionId, outcome, ...(reason ? { reason } : {}) };
    entry.status = 'resolved';
    this.moveToEnd(entry);
    const roleId = entry.sourceRole.roleId;
    const waiting = card.round ? this.chat(roleId).rounds.find((r) => r.round.roundId === card.round?.roundId) : undefined;
    if (waiting) waiting.state = 'idle';
    const target = card.action.binding.target;
    const number = target.kind === 'pullRequestMerge' ? (target.pullRequest?.number ?? 0) : 0;
    this.start(roleId, undefined, [], continuation(outcome === 'approved', reason, number));
    if (outcome === 'approved') card.result = { actionId, state: 'confirmed', resultCommit: 'b'.repeat(40) };
    this.changed();
  }

  private textOf(roleId: string, d: MessageDelivery | undefined) {
    return this.chat(roleId).messages.find((m) => m.messageId === d?.message.messageId)?.body;
  }

  /** 已处理的按处理先后排：刚处理的挪到最后 */
  private moveToEnd(entry: InboxItem) {
    const items = this.world.inbox.items;
    items.splice(items.indexOf(entry), 1);
    items.push(entry);
  }

  private setState(roleId: string, state: RoundAttemptState | 'none', ref?: RoundRef) {
    const o = occupancy(roleId, state);
    if (ref && o.attempt) o.attempt.binding.round = ref;
    this.world.occupancy.set(roleId, o);
    const worker = this.world.workers.workers.find((x) => x.worker.role.roleId === roleId);
    if (worker) worker.occupancy = o;
  }

  // ---------- 开场：一家正在运转的一人公司 ----------

  private history(roleId: string, said: string | undefined, steps: Step[], reply: string, state: RoundAttemptState = 'idle', from?: string): RoundActivityView {
    const c = this.chat(roleId);
    const n = (this.rounds.get(roleId) ?? 1) + 1;
    this.rounds.set(roleId, n);
    const ref = roundRef(roleId, n);
    if (said) {
      const id = nextId(`${roleId}-message`);
      const m: Message = message(id, `${roleId}-chat`, said, roleId, from);
      c.messages.push(m);
      c.deliveries.push({ message: { role: role(roleId), conversationId: `${roleId}-chat`, messageId: id }, commandId: `${id}-command`, state: 'consumed', round: ref });
    }
    const items: RoundActivityItem[] = [];
    for (const s of steps) {
      const callId = nextId(`${ref.roundId}-call`);
      items.push(item(ref, items.length, s.kind, s.text, { toolName: s.tool, toolCallId: callId }));
      items.push(item(ref, items.length, 'toolResult', '', { toolCallId: callId }));
    }
    items.push(item(ref, items.length, 'speech', reply));
    const view: RoundActivityView = { round: ref, state, items, unavailable: [] };
    c.rounds.push(view);
    return view;
  }

  private seed() {
    const report = reportTimeline('ceo');
    this.chat('ceo').history = report.entries;
    for (const e of report.entries) if (e.kind === 'card') this.world.inbox.items.push(e.value);
    // CEO：老板交代的事 + 它自己醒来汇总的一轮
    this.history(
      'ceo',
      '这周重点是网站改版和企业订单的报价流程，你帮我盯着进度。',
      [read('组织架构和各业务的目标'), read('网站 Leader 的排期'), read('企业订单 Leader 的排期')],
      '收到。网站这边 Leader 把改版拆成了首页、价格页、案例页三块，PM 在排期；企业订单在改报价单服务，周三前给你看。\n\n我每天傍晚在这里汇总一次进度。',
    );
    this.history(
      'ceo',
      undefined,
      [read('网站 Leader 今天的汇报'), read('企业订单 Leader 今天的汇报')],
      '今天的进度：网站首页改版代码好了，卡在新素材，网站 Leader 在找老板的事里问你要；企业订单的报价单服务做完了，等你批准合并。',
    );

    // 网站 Leader：问老板要素材，等你
    const leader = this.history(
      'b0-r0',
      '首页改版这周能上吗？',
      [read('src/pages/index.tsx'), search('hero-image|case-study'), cmd('pnpm build', '打包中')],
      '代码这边今天就能好，卡在素材上，在下面问你要。',
      'waitingOwner',
    );
    this.world.inbox.items.push(
      inboxItem(
        'b0-r0-material',
        'material',
        'b0-r0',
        'b0-r0-chat',
        leader.round.roundId,
        '首页改版要用新的品牌主图和三张客户案例截图，仓库里只有旧版的。\n\n能把新主图（建议 2400×1200）和案例截图发我吗？没有的话我先用占位图上线，后面再换。',
      ),
    );
    this.setState('b0-r0', 'waitingOwner', leader.round);

    // 网站 PM：老板刚交代了价格页，正在干活
    this.history('b0-r1', '价格页先列个方案给我。', [read('src/pages/pricing.tsx')], '方案：三档套餐（基础 / 专业 / 企业）横向对比，移动端改成可以左右滑的卡片。你看行就开做。');
    const c = this.chat('b0-r1');
    const id = nextId('b0-r1-message');
    c.messages.push(message(id, 'b0-r1-chat', '行，就这么做，移动端一定要能横滑。', 'b0-r1'));
    const d: MessageDelivery = { message: { role: role('b0-r1'), conversationId: 'b0-r1-chat', messageId: id }, commandId: `${id}-command`, state: 'queued' };
    c.deliveries.push(d);
    this.start('b0-r1', '价格页三档套餐对比，移动端横滑', [d]);

    // 企业订单 Leader：报价单服务做完，等老板批准合并
    const orders = this.history(
      'b1-r0',
      '报价单服务改完直接给我看。',
      [read('quote-service/src/pricing.ts'), edit('quote-service/src/pricing.ts'), cmd('pnpm test', '跑测试'), cmd('node scripts/preview-quote.js', '生成预览报价单')],
      '改完了，PR 已提，合并会直接部署到正式环境，在下面等你批准。',
      'waitingOwner',
    );
    const card = approvalCard('b1-r0', orders.round, {
      repository: 'yiren/quote-service',
      number: 128,
      report:
        '报价单服务改好了：按客户等级自动打折，导出的 PDF 带公司抬头和有效期。\n\n42 个测试全过，预览环境里用三家老客户的数据核对过报价单。合并到 main 会自动部署到正式环境，客户下次下单就用新报价单。',
      options: ['先只给一家客户试用', '等我周五一起看', '合并后通知销售'],
    });
    this.world.approvals.set(card.approval.itemId, card);
    this.world.inbox.items.push(inboxItem(card.approval.itemId, 'approval', 'b1-r0', 'b1-r0-chat', card.action.binding.actionId, card.report ?? ''));
    this.setState('b1-r0', 'waitingOwner', orders.round);

    // 系统消息（预算、未配置 Agent、登录过期）独立放在 systemMessages，不进“找老板的事”（老板 2026-12-06）
    this.world.systemMessages = [
      {
        itemId: 'ceo-budget',
        kind: 'budget.alert',
        category: 'notification',
        body: '本月模型用量已经用到预算的 **85%**，照这周的速度 12 月 20 日左右会用完。\n\n要提高预算，还是让各岗位换成便宜一点的模型？',
        details: { threshold: 80 },
        scope: 'world',
        worldId,
        sourceRole: role('ceo'),
        createdAtMs: this.world.now,
        updatedAtMs: this.world.now,
      },
      {
        itemId: 'ceo-account',
        kind: 'execution.accountMissing',
        category: 'reminder',
        state: 'active',
        body: '未配置执行 Agent',
        details: {},
        scope: 'world',
        worldId,
        sourceRole: role('ceo'),
        createdAtMs: this.world.now,
        updatedAtMs: this.world.now,
      },
      {
        itemId: 'b0-r0-login',
        kind: 'execution.ACCOUNT_LOGIN_REQUIRED',
        category: 'reminder',
        state: 'active',
        body: '网站 Leader 用的 Claude Agent 登录过期了，正在做的首页改版停在打包这一步。\n\n请在设置 → Agent 登录里重新登录，登录好它会接着做。',
        details: {},
        scope: 'world',
        worldId,
        sourceRole: role('b0-r0'),
        createdAtMs: this.world.now,
        updatedAtMs: this.world.now,
      },
    ];
    // 其他几件等老板的事（Agent 发的卡）：问冲突、要材料
    this.world.inbox.items.push(
      inboxItem('b1-r1-conflict-2', 'decision', 'b1-r1', 'b1-r1-chat', 'seed-conflict', '两家老客户的合同里折扣写法不一样：一家写“九折”，一家写“立减 10%（不含运费）”。\n\n新报价单按哪种算？要不要两种都支持？'),
      inboxItem('b1-r0-material', 'material', 'b1-r0', 'b1-r0-chat', 'seed-material', '新报价单的 PDF 要放公司的新 Logo 和电子公章，仓库里只有旧 Logo。\n\n能把两张图发我吗？PNG 透明底最好。'),
    );

    // 已处理的几件：上周批过的合并、回过的问题
    const old = this.history('b0-r0', undefined, [cmd('gh pr merge 96 --squash', '合并中')], '导航栏改版已合并上线。');
    const merged = approvalCard('b0-r0', old.round, { repository: 'yiren/website', number: 96, report: '导航栏改版：手机上改成底部标签栏。测试全过。', options: [] });
    merged.approval.state = 'approved';
    merged.decision = { decisionId: 'old-decision', approvalId: merged.approval.approvalId, actionId: merged.approval.actionId, outcome: 'approved' };
    merged.result = { actionId: merged.approval.actionId, state: 'confirmed', resultCommit: 'b'.repeat(40) };
    this.world.approvals.set(merged.approval.itemId, merged);
    this.world.inbox.items.unshift(inboxItem(merged.approval.itemId, 'approval', 'b0-r0', 'b0-r0-chat', merged.action.binding.actionId, merged.report ?? '', 'resolved'));
    this.world.inbox.items.unshift(inboxItem('b1-r1-conflict', 'decision', 'b1-r1', 'b1-r1-chat', 'old', '报价模板里“含税价”和财务给的口径不一样，以哪个为准？', 'resolved'));
    // 网站 Leader 那轮老板还没回：把它挪回最后
    const last = this.chat('b0-r0').rounds;
    last.push(...last.splice(last.indexOf(leader), 1));
  }

  /** 预览里的管理类操作：仅在内存中写入演示对象并刷新组织图，模板规则校验、自动连上下级与默认帮手均以引擎和模板运行器为准 */
  engine(op: EngineOp) {
    if (op.kind === 'item.skip' || op.kind === 'item.answer') {
      const card = this.world.inbox.items.find(i => i.itemId === op.itemId);
      if (!card || card.status !== 'open') return;
      card.status = 'resolved';
      card.version = (card.version ?? 0) + 1;
      card.questionState = op.kind === 'item.skip' ? 'skipped' : 'answered';
      if (op.kind === 'item.answer') this.send(card.sourceRole.roleId, op.option ?? op.body ?? '');
      this.changed();
      return;
    }
    let text = `预览中不可更改（${op.kind}）`;
    const created = this.world.organization.worlds[0];
    const rebuildCharts = () => {
      this.manage.orgCharts = buildSampleOrgCharts(created, new Set((this.manage.templates ?? []).map((t) => t.id)));
    };
    if (op.kind === 'notifications') {
      this.manage.notifications = { settings: { enabled: op.enabled, sound: op.sound }, kinds: previewKinds, version: (this.manage.notifications?.version ?? 0) + 1 };
      text = '已保存（预览）';
    } else if (op.kind === 'org.create') {
      const tpl = this.manage.templates?.find((t) => t.id === op.templateId);
      if (tpl && created?.structure) {
        const orgId = nextId('org');
        created.structure.orgs = [
          ...(created.structure.orgs ?? []),
          { id: orgId, displayName: op.name, plugin: { id: tpl.id, version: tpl.version }, revision: 1, archived: false },
        ];
        created.structure.objects.push({
          subject: { kind: 'org', id: orgId },
          version: 1,
          archived: false,
          values: { displayName: op.name, relations: [] },
        });
        rebuildCharts();
        text = `已创建组织“${op.name}”`;
      }
    } else if (op.kind === 'org.addNode') {
      const org = created?.structure?.orgs?.find((o) => o.id === op.orgId && !o.archived);
      const tpl = org?.plugin?.id ? this.manage.templates?.find((t) => t.id === org.plugin?.id) : undefined;
      const kindDef = tpl?.nodeKinds.find((nk) => nk.kind === op.nodeKind);
      if (org && created?.structure) {
        const nodeId = nextId('node');
        const carriesBudget = kindDef?.carriesBudget === true;
        const carriesCredentials = kindDef?.carriesCredentials === true;
        const executionScope =
          carriesBudget || carriesCredentials
            ? { scope: 'node' as const, worldId, scopeId: nodeId }
            : { scope: 'world' as const, worldId };
        created.structure.objects.push({
          subject: { kind: 'node', id: nodeId },
          version: 1,
          archived: false,
          orgId: op.orgId,
          ...(op.parentNodeId ? { parentId: op.parentNodeId } : {}),
          kind: op.nodeKind,
          carriesBudget,
          carriesCredentials,
          values: { displayName: op.name, executionScope },
        });
        rebuildCharts();
        text = `已添加${kindDef?.displayName ?? op.kindLabel ?? op.nodeKind}“${op.name}”`;
      }
    } else if (op.kind === 'org.addTemplateRole') {
      const org = created?.structure?.orgs?.find((o) => o.id === op.orgId && !o.archived);
      const tpl = org?.plugin?.id ? this.manage.templates?.find((t) => t.id === org.plugin?.id) : undefined;
      const roleDef = tpl?.roleKinds?.find((rk) => rk.kind === op.roleKind);
      const targetNode = op.nodeId
        ? created?.structure?.objects.find((o) => o.subject.kind === 'node' && o.subject.id === op.nodeId && !o.archived)
        : undefined;
      if (org && created?.structure) {
        const roleId = nextId(`role-${op.roleKind}`);
        const roleName = op.name?.trim() || roleDef?.displayName || op.roleKindLabel || op.roleKind;
        const executionScope = targetNode?.values.executionScope ?? { scope: 'world' as const, worldId };
        created.structure.objects.push({
          subject: { kind: 'role', id: roleId },
          version: 1,
          archived: false,
          orgId: op.orgId,
          kind: op.roleKind,
          ...(op.nodeId ? { nodeId: op.nodeId } : {}),
          settings: {
            selectedConfiguration: 'daily',
            configurations: [{ name: 'daily' }],
            ...(roleDef ? { terminal: roleDef.terminal } : {}),
          },
          values: {
            displayName: roleName,
            ...(roleDef?.responsibility ? { responsibility: roleDef.responsibility } : {}),
            executionScope,
          },
        });
        created.roles.push({ address: role(roleId), displayName: roleName });
        this.world.occupancy.set(roleId, occupancy(roleId, 'none'));
        rebuildCharts();
        text = `已添加岗位“${roleName}”`;
      }
    } else if (op.kind === 'org.addRole') {
      if (created?.structure) {
        const roleId = nextId('role');
        const node = created.structure.objects.find(o => o.subject.kind === 'node' && o.subject.id === op.nodeId);
        const executionScope = node && !node.carriesBudget && !node.carriesCredentials
          ? node.values.executionScope ?? { scope: 'world' as const, worldId }
          : op.nodeId ? { scope: 'node' as const, worldId, scopeId: op.nodeId } : { scope: 'world' as const, worldId };
        created.structure.objects.push({
          subject: { kind: 'role', id: roleId },
          version: 1,
          archived: false,
          ...(op.orgId ? { orgId: op.orgId } : {}),
          ...(op.nodeId ? { nodeId: op.nodeId } : {}),
          settings: { selectedConfiguration: 'daily', configurations: [{ name: 'daily' }] },
          values: { displayName: op.name, responsibility: op.responsibility, executionScope },
        });
        created.roles.push({ address: role(roleId), displayName: op.name });
        this.world.occupancy.set(roleId, occupancy(roleId, 'none'));
        rebuildCharts();
        text = `已创建岗位“${op.name}”`;
      }
    } else if (op.kind === 'plugin.uninstall') {
      this.manage.plugins = (this.manage.plugins ?? []).flatMap((p) =>
        p.id !== op.id ? [p] : p.source === 'preinstalled' ? [{ ...p, status: 'uninstalled' as const }] : [],
      );
      this.manage.templates = (this.manage.templates ?? []).filter((t) => t.id !== op.id);
      rebuildCharts();
      text = '已卸载模板';
    } else if (op.kind === 'plugin.restore') {
      this.manage.plugins = (this.manage.plugins ?? []).map((p) => (p.id === op.id ? { ...p, status: 'available' as const } : p));
      const base = sampleTemplates.find((t) => t.id === op.id);
      if (base && !(this.manage.templates ?? []).some((t) => t.id === op.id)) {
        this.manage.templates = [...(this.manage.templates ?? []), structuredClone(base)];
      }
      rebuildCharts();
      text = '已装回模板';
    } else if (op.kind === 'plugin.install') {
      const name = op.path.split('/').filter(Boolean).pop() ?? 'custom-template';
      const id = `user-${name}`;
      if (!(this.manage.plugins ?? []).some((p) => p.id === id)) {
        this.manage.plugins = [
          ...(this.manage.plugins ?? []),
          { id, version: '0.1.0', name, description: `从 ${op.path} 安装的模板`, kind: 'template', source: 'user', status: 'available' },
        ];
        this.manage.templates = [
          ...(this.manage.templates ?? []),
          {
            id,
            version: '0.1.0',
            name,
            description: `从 ${op.path} 安装的模板`,
            readme: '',
            defaultName: name,
            nodeKinds: [],
            roleKinds: [{ kind: 'member', displayName: '成员', responsibility: '协作执行', placedIn: ['org'], terminal: false }],
            hierarchy: [],
            hierarchyLinkKinds: [],
          },
        ];
      }
      text = '已安装模板';
    }
    this.notice = { tone: 'ok', text };
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.notice = undefined;
      this.changed();
    }, 4000);
    this.changed();
  }
}

/** 演示用的附件：摘要按消息和顺序编出来；浏览器里选的文件拿不到大小，记个 240 KB */
function fakeAttachment(key: string, f: PendingFile): MessageAttachment {
  const digest = [...key].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, '0').repeat(8);
  return {
    asset: { scope: { scope: 'world', worldId }, version: { holder: device, artifactId: `attachment/${digest}`, version: 1, digest } },
    name: f.name, mediaType: f.mediaType || 'application/octet-stream', byteLength: f.byteLength ?? 240 * 1024,
  };
}
