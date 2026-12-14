import { errorText } from '../../src/ui/features/desk/ops.js';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization, RoleAddress } from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { MailUpdate } from '../../src/preload/mail.js';
import { position } from '../../src/ui/features/desk/fixtures.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import { businessSettingsView, cardView, chatView, rolePanelView } from '../../src/ui/features/desk/view.js';

// 引擎 92ceb575 起岗位用的 Agent 不在岗位设置里：用 agents.bindings 读、occupancy.selectAgent 写；业务规则在业务（节点）设置里

const worldAddr = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'world-1' };
const worldScope = { scope: 'world' as const, worldId: worldAddr.worldId };
const nodeScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'site' };
const rawRole: RoleAddress = { ...worldAddr, roleId: 'raw' };
const pmRole: RoleAddress = { ...worldAddr, roleId: 'pm' };
const newRole: RoleAddress = { ...worldAddr, roleId: 'new' };

const org: CreatedOrganization = {
  world: worldAddr,
  version: 1,
  roles: [
    { address: rawRole, displayName: 'RAW' },
    { address: pmRole, displayName: 'PM' },
    { address: newRole, displayName: '新岗位' },
  ],
  structure: {
    objects: [
      { subject: { kind: 'world', id: worldAddr.worldId }, version: 1, archived: false, values: { displayName: '我的世界', executionScope: worldScope } },
      { subject: { kind: 'node', id: 'site' }, version: 2, archived: false, settingsVersion: 5, settings: { rules: '先写测试' }, values: { displayName: '网站', executionScope: nodeScope } },
      { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: worldScope } },
      { subject: { kind: 'role', id: 'pm' }, version: 1, archived: false, values: { displayName: 'PM', executionScope: nodeScope } },
      { subject: { kind: 'role', id: 'new' }, version: 1, archived: false, values: { displayName: '新岗位', executionScope: worldScope } },
    ],
  },
};

const claude = { driverId: 'claude', execution: { deviceId: 'dev-1', instanceId: 'inst-1' } };
const seat = (role: RoleAddress, scope: typeof worldScope | typeof nodeScope, bindingVersion: number) => ({
  role,
  scope,
  displayName: role.roleId,
  source: 'explicit',
  bindingVersion,
  occupancyGeneration: 2,
});

/** 默认看法：带 selection（用的哪个登录）；按 Agent 看：带哪家、模型、思考强度、权限模式 */
const bindings = {
  plain: {
    roles: [
      { ...seat(rawRole, worldScope, 7), selection: { accountRef: 'login-raw', driverId: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high', permissionMode: 'plan' } },
      { ...seat(pmRole, nodeScope, 3), selection: { accountRef: 'login-pm', driverId: 'claude' } },
      { role: newRole, scope: worldScope, displayName: '新岗位', source: 'missing', bindingVersion: 0, occupancyGeneration: 0 },
    ],
  },
  agents: {
    roles: [
      { ...seat(rawRole, worldScope, 7), agent: claude, model: 'claude-opus-5-5', reasoningEffort: 'high', permissionMode: 'plan' },
      { ...seat(pmRole, nodeScope, 3), agent: claude },
      { role: newRole, scope: worldScope, displayName: '新岗位', source: 'missing', bindingVersion: 0, occupancyGeneration: 0 },
    ],
  },
};

const catalog = {
  catalog: [
    {
      agent: claude,
      name: 'Claude Code',
      installed: true,
      state: 'available',
      logins: [],
      models: {
        state: 'listed',
        models: [],
        permissionModes: [
          { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
          { mode: 'plan', displayName: 'Plan mode', asks: true },
          { mode: 'bypassPermissions', displayName: 'Bypass permissions', asks: false },
        ],
      },
    },
  ],
};

type Sent = { view: string; method: string; target: unknown; params: Record<string, unknown>; expectedVersion?: number };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  vi.useRealTimers();
});

async function flush(n = 40) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

const ok = (value: unknown) => ({ ok: true, value });
const applied = async () => ({ commandId: 'c', status: 'applied', result: {} });

async function mount(inbox: InboxItem[] = [], listing = Promise.resolve(ok(catalog))) {
  vi.useFakeTimers();
  const sent: Sent[] = [];
  const capture = (view: string) => async (req: Omit<Sent, 'view'>) => {
    sent.push({ view, ...req });
    return { commandId: 'c', status: 'applied', result: {} };
  };
  let subscribed = false;
  let probes = 0;
  const win: Record<string, unknown> = {
    rawdeskMail: {
      current: async () => ok({ instanceId: 'inst-1', company: org }),
      chooseWorkspace: async () => ok({ instanceId: 'inst-1', company: org }),
      send: applied,
      read: async () => ok({ messages: [], deliveries: [], position: position('snap') }),
      follow: (_role: RoleAddress, _view: string, _after: number, _cb: (u: MailUpdate) => void) => {
        subscribed = true;
        return () => {};
      },
    },
    rawdeskOwner: {
      inboxList: async () => ok({ items: inbox, position: position('in') }),
      systemMessages: async () => ok({ messages: [], position: position('sys') }),
      inboxRead: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      budget: async () => ok({ company: worldAddr }),
      grants: async () => ok({ grants: [], position: position('g') }),
    },
    rawdeskWork: {
      query: async (req: { method: string; target?: RoleAddress }) => {
        if (req.method === 'organization.listWorkers') return ok({ workers: [], position: position('w') });
        if (req.method === 'occupancy.status') return ok({ role: req.target ?? rawRole, commitSequence: 1, occupancyGeneration: 2, paused: false });
        return ok({});
      },
      command: capture('work'),
    },
    rawdeskIntervention: { query: async () => ok({ messages: [], corrections: [], processed: [], position: position('d') }), command: applied },
    rawdeskOriginals: { timeline: async () => ok({ entries: [], position: position('r') }) },
    rawdeskApproval: {
      approval: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      rules: async () => ok({ version: 1, rules: [] }),
    },
    rawdeskOrganization: {
      query: async (req: { method: string }) => (req.method === 'organization.read' ? ok({ worlds: [org] }) : ok({})),
      command: capture('organization'),
      folders: async () => [],
    },
    rawdeskHarness: {
      query: async (req: { method: string; params: { view?: string } }) => {
        if (req.method === 'agents.bindings') return ok(req.params.view === 'agents' ? bindings.agents : bindings.plain);
        if (req.method === 'agents.list') { probes++; return listing; }
        return ok({});
      },
      command: capture('harness'),
    },
    rawdeskCollaboration: { query: async () => ok({ settings: { enabled: false, sound: false }, version: 1 }), command: capture('collaboration') },
    rawdeskRuntime: { status: async () => ({ status: ok({}) }) },
    rawdeskAgents: { icons: async () => ({}), logins: async () => [], models: async () => [], canLogin: () => false },
  };
  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = win;
  cleanups.push(() => {
    vi.clearAllTimers();
    (globalThis as { window?: unknown }).window = prev;
  });
  const desk = new RealDesk();
  await flush();
  if (!subscribed) throw new Error('RealDesk did not finish mounting');
  const selections = () => sent.filter((s) => s.method === 'occupancy.selectAgent');
  return { desk, sent, selections, probes: () => probes };
}

it('reads the Agent, login, model, effort and permission mode from agents.bindings, and the modes from agents.list', async () => {
  const { desk } = await mount();
  const w = desk.worldFor('raw');
  expect(w.seats?.get('raw')).toEqual({
    bindingVersion: 7,
    occupancyGeneration: 2,
    scope: worldScope,
    driverId: 'claude',
    loginRef: 'login-raw',
    model: 'claude-opus-5-5',
    reasoningEffort: 'high',
    permissionMode: 'plan',
  });
  // 没选 Agent 的岗位：没有 driverId，界面按“未设置”
  expect(w.seats?.get('new')?.driverId).toBeUndefined();
  expect(w.permissionModes?.get('claude')?.map((m) => [m.mode, m.asks])).toEqual([
    ['default', true],
    ['plan', true],
    ['bypassPermissions', false],
  ]);

  const chat = chatView(w);
  expect(chat.model).toEqual({ harness: 'claude', model: 'claude-opus-5-5', effort: 'high' });
  expect(chat.permission?.current).toBe('plan');

  const panel = rolePanelView(w, 'raw');
  expect(panel.agent?.loginRef).toBe('login-raw');
  expect(panel.permissionModes['claude']).toEqual(chat.permission?.modes);
  expect(rolePanelView(w, 'new').agent).toBeUndefined();
});

it('changing only the model or effort sends the whole selection again, keeping the login and permission mode', async () => {
  const { desk, selections } = await mount();
  await desk.engine({ kind: 'role.model', roleId: 'raw', effort: 'low' });
  expect(selections()).toEqual([
    {
      view: 'harness',
      method: 'occupancy.selectAgent',
      target: rawRole,
      commandId: expect.any(String),
      expectedVersion: 7,
      params: {
        agent: claude,
        loginRef: 'login-raw',
        model: 'claude-opus-5-5',
        reasoningEffort: 'low',
        permissionMode: 'plan',
        scope: worldScope,
        occupancyGeneration: 2,
      },
    },
  ]);
  expect(desk.notice?.text).toContain('下一轮生效');
});

it('changing only the permission mode keeps the model and effort; an empty mode clears it', async () => {
  const { desk, selections } = await mount();
  await desk.engine({ kind: 'role.permission', roleId: 'raw', mode: '' });
  expect(selections()[0]?.params).toMatchObject({ agent: claude, loginRef: 'login-raw', model: 'claude-opus-5-5', reasoningEffort: 'high', permissionMode: null });
  expect(selections()[0]?.params).not.toHaveProperty('mode');
  expect(selections()[0]?.params).not.toHaveProperty('carryContext');
  expect(desk.notice?.text).toBe('已切换到 自动批准，下一轮生效');
});

it('role settings choose the Agent in one selectAgent; an empty login is left to the engine', async () => {
  const { desk, sent, selections } = await mount();
  await desk.engine({ kind: 'role.agent', handoff: 'carry', roleId: 'pm', driverId: 'codex', loginRef: '', model: 'gpt-5', effort: '', permissionMode: 'auto' });
  const params = selections()[0]?.params;
  expect(params).toEqual({
    agent: { driverId: 'codex', execution: { deviceId: 'dev-1', instanceId: 'inst-1' } },
    model: 'gpt-5',
    reasoningEffort: null,
    permissionMode: 'auto',
    scope: nodeScope,
    occupancyGeneration: 2,
    carryContext: true,
  });
  expect(selections()[0]?.expectedVersion).toBe(3);
  // 岗位设置里不再写 Agent
  expect(sent.some((s) => s.method === 'organization.reviseSettings')).toBe(false);
  expect(sent.some((s) => s.method === 'occupancy.bindAccount')).toBe(false);
});

it('connecting a role in place selects the Agent with its model and effort, and writes nothing into role settings', async () => {
  const { desk, sent, selections } = await mount();
  await desk.engine({ kind: 'role.connect', roleId: 'new', driverId: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
  expect(selections()[0]?.params).toEqual({
    agent: claude,
    model: 'claude-sonnet-5-5',
    reasoningEffort: 'medium',
    permissionMode: null,
    scope: worldScope,
    occupancyGeneration: 0,
  });
  expect(sent.filter((s) => s.method !== 'occupancy.selectAgent')).toEqual([]);
});

it('a role without an Agent cannot switch model or mode; nothing is sent', async () => {
  const { desk, selections } = await mount();
  await desk.engine({ kind: 'role.model', roleId: 'new', model: 'claude-opus-5-5' });
  expect(selections()).toEqual([]);
  expect(desk.notice).toEqual({ tone: 'error', text: '无法切换：这个岗位还没连接 Agent' });
});

it('business rules live on the business (node settings) and are saved there', async () => {
  const { desk, sent } = await mount();
  const view = businessSettingsView(desk.worldFor('pm'), 'site');
  expect(view.rules).toBe('先写测试');
  expect(view.settingsVersion).toBe(5);
  await desk.engine({ kind: 'business.rules', businessId: 'site', rules: '先写测试，再合并' });
  expect(sent).toEqual([
    {
      view: 'organization',
      method: 'organization.reviseSettings',
      target: worldAddr,
      commandId: expect.any(String),
      expectedVersion: 5,
      params: { subject: { kind: 'node', id: 'site' }, settings: { rules: '先写测试，再合并' } },
    },
  ]);
});

// ---------- 选了会问的权限模式：Agent 动手前老板收到“请求权限”卡 ----------

const round = { role: rawRole, roundId: 'round-9', attemptId: 'att-9', sessionId: 'sess-9', occupancyGeneration: 2 };
const permissionCard = (input: Record<string, unknown>, extra: Partial<InboxItem> = {}): InboxItem => ({
  itemId: '["execution.permissionPending","req-1"]',
  kind: 'execution.permissionPending',
  sourceId: 'action-1',
  sourceRole: rawRole,
  conversationId: 'owner/raw',
  scope: 'world',
  worldId: worldAddr.worldId,
  visibility: 'owner',
  status: 'open',
  createdAtMs: 1,
  version: 4,
  body: 'Bash\n' + JSON.stringify(input),
  permissionRequest: { round, toolCallId: 'call-1', vendorRequestId: 'v-1', toolName: 'Bash', input },
  ...extra,
});

it('a permission card shows the command from permissionRequest, answers only allow or deny, and waits at the end of the conversation', async () => {
  const { desk } = await mount([permissionCard({ command: 'git push origin main' })]);
  const w = desk.worldFor('raw');
  const card = cardView(w, w.inbox.items[0]!);
  expect(card.report).toBe('请求运行 `git push origin main`');
  expect(card.options).toEqual(['允许', '拒绝']);
  expect(card).toMatchObject({ answerable: true, choiceOnly: true });
  // 还没答：接在消息流最后，不是横幅提醒
  const chat = chatView(w);
  expect(chat.asks.map((a) => a.id)).toEqual([card.id]);
  expect(chat.reminders).toEqual([]);

  // 多行命令另起代码块
  const long = cardView(w, permissionCard({ command: 'pnpm install\npnpm test' }));
  expect(long.report).toBe('请求执行 `Bash`\n\n```sh\npnpm install\npnpm test\n```');
});

it('answering a permission card replies allow or deny on that tool call', async () => {
  const { desk, sent } = await mount([permissionCard({ command: 'rm -rf build' })]);
  await desk.engine({ kind: 'item.answer', itemId: '["execution.permissionPending","req-1"]', option: '拒绝' });
  expect(sent).toEqual([
    {
      view: 'collaboration',
      method: 'inbox.reply',
      target: worldAddr,
      commandId: expect.any(String),
      expectedVersion: 4,
      params: { kind: 'answer', itemId: '["execution.permissionPending","req-1"]', messageId: expect.any(String), causeKind: 'action', causeId: 'action-1', option: 'deny' },
    },
  ]);
});

it('an answered permission card shows the chosen answer and no longer waits at the end of the conversation', async () => {
  const answered = permissionCard({ file_path: 'src/app.ts' }, { status: 'resolved', responses: [{ kind: 'answer', option: 'allow', messageId: 'm', at: 2 } as never] });
  const { desk } = await mount([answered]);
  const w = desk.worldFor('raw');
  const card = cardView(w, answered);
  expect(card.report).toBe('请求执行 `Bash`：`src/app.ts`');
  expect(card.answer).toBe('允许');
  expect(chatView(w).asks).toEqual([]);
});

it('shows the saved model and permission while the vendor catalog is pending', async () => {
  let finish!: (value: ReturnType<typeof ok>) => void;
  const { desk } = await mount([], new Promise(resolve => { finish = resolve; }));
  const chat = () => chatView(desk.worldFor('raw'));
  expect(chat().model?.effort).toBe('high');
  expect(chat().permission).toMatchObject({ current: 'plan', pendingLabel: '计划模式', modes: [] });
  finish(ok(catalog));
  await flush();
  expect(chat().permission?.modes.length).toBeGreaterThan(0);
});

it('reports missing handoff capacity separately from desktop protocol errors', () => {
  for (const location of ['handoff.targetCapacity', 'handoff.summary.capacityUnknown']) {
    const message = errorText({ location, code: 'PROTOCOL_UNSUPPORTED', correlationId: 'test', retry: 'none' });
    expect(message).toContain('上下文容量');
    expect(message).not.toContain('版本不匹配');
  }
});

it('honors summary on manual replacement and leaves a native model change in the existing session', async () => {
  const { desk, selections } = await mount();
  await desk.engine({ kind: 'role.agent', roleId: 'pm', driverId: 'codex', model: 'new', handoff: 'summary' });
  await desk.engine({ kind: 'role.connect', roleId: 'pm', driverId: 'codex', model: 'new', handoff: 'summary' });
  await desk.engine({ kind: 'role.agent', roleId: 'raw', driverId: 'claude', loginRef: 'login-raw', model: 'new' });
  expect(selections()[0]?.params).toMatchObject({ carryContext: false, occupancyGeneration: 2 });
  expect(selections()[1]?.params).toMatchObject({ carryContext: false, occupancyGeneration: 2 });
  expect(selections()[2]?.params).not.toHaveProperty('carryContext');
});

it('does not probe the vendor on idle refresh after a usable catalog, and still supports explicit retry', async () => {
  const { desk, probes } = await mount();
  expect(probes()).toBe(1);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(probes()).toBe(1);
  await desk.engine({ kind: 'agents.retry' });
  await flush();
  expect(probes()).toBe(2);
});

it('backs off incomplete catalogs without hiding the selected model', async () => {
  const { desk, probes } = await mount([], Promise.resolve(ok({ catalog: [] })));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(probes()).toBe(2);
  expect(desk.worldFor('raw').seats?.get('raw')?.model).toBe('claude-opus-5-5');
});
