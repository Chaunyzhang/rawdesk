import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization, RoleAddress } from '@rawdesk/contracts/base';
import type { MailUpdate } from '../../src/preload/mail.js';
import { ActionsContext, type Actions } from '../../src/ui/features/desk/actions.js';
import { position, worldId, worlds, type AgentSeat, type AgentSource, type World } from '../../src/ui/features/desk/fixtures.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import { businessSettingsView, chatView, orgView, sidebarView } from '../../src/ui/features/desk/view.js';
import { BusinessSettingsDialog } from '../../src/ui/pages/BusinessSettingsDialog.js';
import { ChatPage } from '../../src/ui/pages/ChatPage.js';
import { OrgPage } from '../../src/ui/pages/OrgPage.js';
import { Sidebar } from '../../src/ui/pages/Sidebar.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  vi.useRealTimers();
});

function withWindow(win: Record<string, unknown> = {}) {
  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = win;
  cleanups.push(() => {
    (globalThis as { window?: unknown }).window = prev;
  });
}

function roleButtonHtml(html: string, name: string): string {
  const buttons = html.match(/<button[\s\S]*?<\/button>/g) ?? [];
  const found = buttons.find((b) => b.includes(`>${name}<`));
  if (!found) throw new Error(`button for ${name} not found in:\n${html}`);
  return found;
}

it('hides vendor logo, hides model selector, shows unconnected Agent card without welcome text when source is missing', () => {
  withWindow();
  const base = worlds.zero;
  const roleId = base.chat.roleId; // 'ceo' (RAW)
  const seats = new Map<string, AgentSeat>([
    [roleId, { bindingVersion: 0, occupancyGeneration: 0, scope: { scope: 'world', worldId } }],
  ]);
  const w: World = {
    ...base,
    agents: new Map<string, AgentSource>([[roleId, 'missing']]),
    seats,
  };

  // 1. 侧栏与架构页不给兜底 claude，不画 AgentLogo，同时保留行首空位对齐名字
  const sb = sidebarView(w);
  expect(sb.top[0]?.harness).toBeUndefined();
  const sidebarHtml = renderToStaticMarkup(<Sidebar shape={sb} current="chat" />);
  const roleBtn = roleButtonHtml(sidebarHtml, sb.top[0]!.name);
  expect(roleBtn).toMatch(/class="[^"]*leading[^"]*"><span aria-hidden="true"><\/span><\/span>/);
  expect(roleBtn).not.toContain('<img');
  expect(roleBtn).not.toContain('<svg');
  expect(roleBtn).not.toContain('claude');

  const org = orgView(w);
  expect(org.top[0]?.harness).toBeUndefined();
  const orgHtml = renderToStaticMarkup(<OrgPage sidebar={sb} org={w.org} view={org} />);
  const orgBtn = roleButtonHtml(orgHtml, org.top[0]!.name);
  expect(orgBtn).toContain('<span aria-hidden="true"></span>');
  expect(orgBtn).not.toContain('<img');
  expect(orgBtn).not.toContain('lucide-bot');
  expect(orgBtn).not.toContain('claude');

  // 2. chatView 没有 model、agent 为 missing
  const chat = chatView(w);
  expect(chat.agent).toBe('missing');
  expect(chat.model).toBeUndefined();

  // 3. 对话页渲染「未连接 Agent」和主按钮「连接…」，使用通用 Bot 图标，不出欢迎语，不显示模型按钮，输入框照常可发
  const chatHtml = renderToStaticMarkup(<ChatPage sidebar={sb} chat={chat} />);
  expect(chatHtml).toContain('未连接 Agent');
  expect(chatHtml).toContain('连接…');
  expect(chatHtml).toContain('lucide-bot');
  expect(chatHtml).not.toContain(`和 ${chat.role.name} 说点什么`);
  expect(chatHtml).not.toContain('说点什么');
  expect(chatHtml).not.toContain('切换模型');
  expect(chatHtml).not.toContain('默认模型');
  expect(chatHtml).toContain('<textarea');
  // 卡里只有「未连接 Agent」和「连接…」两样字，没有解释句
  const cardMatch = chatHtml.match(/<div class="[^"]*unconnected[^"]*"[\s\S]*?<\/button><\/div><\/div>/);
  expect(cardMatch).not.toBeNull();
  const cardText = cardMatch![0].replace(/<[^>]+>/g, '|').split('|').filter(Boolean);
  expect(cardText).toEqual(['未连接 Agent', '连接…']);

  // 4. 点「连接…」按 RoleMenu 写法先 act.open(roleId) 再 act.roleSettings('agent')，且卡里只有标题和主按钮两样字
  const calls: unknown[][] = [];
  const actions = {
    open: (id: string) => calls.push(['open', id]),
    roleSettings: (section: string | undefined, id?: string) => calls.push(id === undefined ? ['roleSettings', section] : ['roleSettings', section, id]),
  } as unknown as Actions;

  let connectBtn: { variant?: string; onClick?: () => void } | undefined;
  let cardTitle: string | undefined;
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isValidElement(node)) return;
    const props = node.props as Record<string, unknown>;
    if (props['title'] === '未连接 Agent' && 'action' in props) {
      cardTitle = String(props['title']);
      walk(props['action'] as ReactNode);
    }
    if (props['children'] === '连接…' && typeof props['onClick'] === 'function') {
      connectBtn = props as { variant?: string; onClick?: () => void };
    }
    if ('children' in props) walk(props['children'] as ReactNode);
  };

  function Inspect() {
    const tree = ChatPage({ sidebar: sb, chat });
    walk(tree);
    return tree;
  }

  renderToStaticMarkup(
    <ActionsContext.Provider value={actions}>
      <Inspect />
    </ActionsContext.Provider>,
  );

  expect(cardTitle).toBe('未连接 Agent');
  expect(connectBtn?.variant).toBe('primary');
  connectBtn?.onClick?.();
  expect(calls).toEqual([
    ['open', roleId],
    ['roleSettings', 'agent'],
  ]);
});

it('leaves unavailable and suspectedIdentityChange unchanged (no unconnected card)', () => {
  withWindow();
  for (const source of ['unavailable', 'suspectedIdentityChange'] as const) {
    const base = worlds.zero;
    const roleId = base.chat.roleId;
    const w: World = {
      ...base,
      agents: new Map<string, AgentSource>([[roleId, source]]),
    };
    const chat = chatView(w);
    expect(chat.agent).toBe(source);
    const html = renderToStaticMarkup(<ChatPage sidebar={sidebarView(w)} chat={chat} />);
    expect(html).not.toContain('未连接 Agent');
    expect(html).not.toContain('连接…');
    expect(html).toContain(`和 ${chat.role.name} 说点什么`);
  }
});

it('also hides vendor logo in business settings member row when a business role has source missing', () => {
  withWindow();
  const base = worlds.typical;
  const businessId = 'business-0';
  const roleId = 'b0-r0';
  const seats = new Map(base.seats);
  seats.set(roleId, { bindingVersion: 0, occupancyGeneration: 0, scope: { scope: 'node', worldId, scopeId: businessId } });
  const w: World = {
    ...base,
    agents: new Map<string, AgentSource>([[roleId, 'missing']]),
    seats,
  };

  const view = businessSettingsView(w, businessId);
  const target = view.members.roles.find((r) => r.id === roleId)!;
  expect(target.harness).toBeUndefined();
  const html = renderToStaticMarkup(<BusinessSettingsDialog section="basics" view={view} />);
  const rows = html.split(target.name);
  // Leader 这一行前面紧邻的容器里没有 AgentLogo（无 lucide-bot / <img>）
  const beforeLeader = rows[0]!.slice(-200);
  expect(beforeLeader).not.toContain('lucide-bot');
  expect(beforeLeader).not.toContain('<img');
});

it('keeps vendor icon, model selector, and welcome text with no unconnected card when source is explicit', () => {
  withWindow();
  const base = worlds.zero;
  const roleId = base.chat.roleId;
  const w: World = {
    ...base,
    agents: new Map<string, AgentSource>([[roleId, 'explicit']]),
  };

  const sb = sidebarView(w);
  expect(sb.top[0]?.harness).toBe('claude');
  const sidebarHtml = renderToStaticMarkup(<Sidebar shape={sb} current="chat" />);
  const roleBtn = roleButtonHtml(sidebarHtml, sb.top[0]!.name);
  expect(roleBtn).not.toContain('<span aria-hidden="true"></span>');
  expect(roleBtn).toContain('lucide-bot');

  const chat = chatView(w);
  expect(chat.agent).toBe('explicit');
  expect(chat.model).toEqual({ harness: 'claude', model: 'default', effort: '' });

  const chatHtml = renderToStaticMarkup(<ChatPage sidebar={sb} chat={chat} />);
  expect(chatHtml).toContain(`和 ${chat.role.name} 说点什么`);
  expect(chatHtml).toContain('切换模型');
  expect(chatHtml).not.toContain('未连接 Agent');
  expect(chatHtml).not.toContain('连接…');
});

it('shows no unconnected card before agents bindings are loaded or when the role is absent from World.agents', () => {
  withWindow();
  const base = worlds.zero;

  // 情形一：World.agents 和 seats 均未读到
  const unloaded: World = { ...base };
  delete unloaded.agents;
  delete unloaded.seats;
  expect(sidebarView(unloaded).top[0]?.harness).toBeUndefined();
  const unloadedChat = chatView(unloaded);
  expect(unloadedChat.agent).toBeUndefined();
  expect(unloadedChat.model).toBeUndefined();
  const unloadedHtml = renderToStaticMarkup(<ChatPage sidebar={sidebarView(unloaded)} chat={unloadedChat} />);
  expect(unloadedHtml).not.toContain('未连接 Agent');
  expect(unloadedHtml).not.toContain('连接…');
  expect(unloadedHtml).toContain(`和 ${unloadedChat.role.name} 说点什么`);

  // 情形二：World.agents 存在但不含当前岗位
  const absent: World = {
    ...base,
    agents: new Map<string, AgentSource>([['other-role', 'missing']]),
  };
  const absentChat = chatView(absent);
  expect(absentChat.agent).toBeUndefined();
  const absentHtml = renderToStaticMarkup(<ChatPage sidebar={sidebarView(absent)} chat={absentChat} />);
  expect(absentHtml).not.toContain('未连接 Agent');
  expect(absentHtml).not.toContain('连接…');
});

it('shows neither unconnected card nor model selector for a temporary worker, and does not fall back to claude when parent has no Agent', () => {
  withWindow();
  const base = worlds.typical;
  const worker = base.workers.workers[0]!;
  const workerId = worker.worker.role.roleId;
  const parentId = worker.worker.initiatorRole.roleId;

  // 父岗位没连 Agent 时，临时 Worker 也没有厂商图标、没有模型选择、不出未连接卡
  const seats = new Map(base.seats);
  seats.delete(parentId);
  seats.delete(workerId);
  const w: World = {
    ...base,
    agents: new Map<string, AgentSource>([[parentId, 'missing']]),
    seats,
    chat: {
      ...base.chat,
      roleId: workerId,
      rounds: { ...base.chat.rounds, rounds: [] },
      conversation: { ...base.chat.conversation, messages: [], deliveries: [] },
      deliveries: { ...base.chat.deliveries, messages: [], corrections: [], processed: [] },
    },
  };

  const sb = sidebarView(w, 'business-0');
  const workerRow = [...sb.workers, ...sb.businesses.flatMap((b) => b.workers)].find((x) => x.id === workerId)!;
  expect(workerRow.harness).toBeUndefined();
  expect(orgView(w).workers.find((x) => x.id === workerId)?.harness).toBeUndefined();

  const chat = chatView(w);
  expect(chat.agent).toBeUndefined();
  expect(chat.model).toBeUndefined();

  const html = renderToStaticMarkup(<ChatPage sidebar={sb} chat={chat} />);
  expect(html).not.toContain('未连接 Agent');
  expect(html).not.toContain('连接…');
  expect(html).not.toContain('切换模型');
  expect(html).toContain(`和 ${chat.role.name} 说点什么`);
});

it('re-reads agents.bindings after saving role.agent in RealDesk so the unconnected card closes automatically', async () => {
  vi.useFakeTimers();
  const worldAddr = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'world-1' };
  const worldScope = { scope: 'world' as const, worldId: worldAddr.worldId };
  const rawRole: RoleAddress = { ...worldAddr, roleId: 'raw' };
  const claude = { driverId: 'claude', execution: { deviceId: 'dev-1', instanceId: 'inst-1' } };
  const org: CreatedOrganization = {
    world: worldAddr,
    version: 1,
    roles: [{ address: rawRole, displayName: 'RAW' }],
    structure: {
      objects: [
        { subject: { kind: 'world', id: worldAddr.worldId }, version: 1, archived: false, values: { displayName: '我的世界', executionScope: worldScope } },
        { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: worldScope } },
      ],
    },
  };

  let bound = false;
  let bindingsReads = 0;
  const ok = (value: unknown) => ({ ok: true, value });
  const applied = async () => ({ commandId: 'c', status: 'applied', result: {} });

  withWindow({
    rawdeskMail: {
      current: async () => ok({ instanceId: 'inst-1', company: org }),
      chooseWorkspace: async () => ok({ instanceId: 'inst-1', company: org }),
      send: applied,
      read: async () => ok({ messages: [], deliveries: [], position: position('snap') }),
      follow: (_role: RoleAddress, _view: string, _after: number, _cb: (u: MailUpdate) => void) => () => {},
    },
    rawdeskOwner: {
      inboxList: async () => ok({ items: [], position: position('in') }),
      systemMessages: async () => ok({ messages: [], position: position('sys') }),
      inboxRead: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      budget: async () => ok({ company: worldAddr }),
      grants: async () => ok({ grants: [], position: position('g') }),
    },
    rawdeskWork: {
      query: async (req: { method: string; target?: RoleAddress }) => {
        if (req.method === 'organization.listWorkers') return ok({ workers: [], position: position('w') });
        if (req.method === 'occupancy.status') return ok({ role: req.target ?? rawRole, commitSequence: 1, occupancyGeneration: 0, paused: false });
        return ok({});
      },
      command: applied,
    },
    rawdeskIntervention: { query: async () => ok({ messages: [], corrections: [], processed: [], position: position('d') }), command: applied },
    rawdeskOriginals: { rounds: async () => ok({ rounds: [], position: position('r') }) },
    rawdeskApproval: {
      approval: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      rules: async () => ok({ version: 1, rules: [] }),
    },
    rawdeskOrganization: {
      query: async (req: { method: string }) => (req.method === 'organization.read' ? ok({ worlds: [org] }) : ok({})),
      command: applied,
      folders: async () => [],
    },
    rawdeskHarness: {
      query: async (req: { method: string; params: { view?: string } }) => {
        if (req.method === 'agents.bindings') {
          bindingsReads += 1;
          if (!bound) {
            return ok({ roles: [{ role: rawRole, scope: worldScope, displayName: 'RAW', source: 'missing', bindingVersion: 0, occupancyGeneration: 0 }] });
          }
          return ok({
            roles: [
              req.params.view === 'agents'
                ? { role: rawRole, scope: worldScope, displayName: 'RAW', source: 'explicit', bindingVersion: 1, occupancyGeneration: 0, agent: claude, model: 'claude-opus-5-5' }
                : { role: rawRole, scope: worldScope, displayName: 'RAW', source: 'explicit', bindingVersion: 1, occupancyGeneration: 0, selection: { accountRef: 'login-1', driverId: 'claude', model: 'claude-opus-5-5' } },
            ],
          });
        }
        if (req.method === 'agents.list') return ok({ catalog: [] });
        return ok({});
      },
      command: async (req: { method: string }) => {
        if (req.method === 'occupancy.selectAgent') bound = true;
        return { commandId: 'c', status: 'applied', result: {} };
      },
    },
    rawdeskCollaboration: { query: async () => ok({ settings: { enabled: false, sound: false }, version: 1 }), command: applied },
    rawdeskRuntime: { status: async () => ({ status: ok({}) }) },
    rawdeskAgents: { icons: async () => ({}), logins: async () => [], models: async () => [], canLogin: () => false },
  });
  cleanups.push(() => vi.clearAllTimers());

  const flush = async (n = 40) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };

  const desk = new RealDesk();
  await flush();

  // 保存前：未连接
  const before = desk.worldFor('raw');
  expect(chatView(before).agent).toBe('missing');
  expect(chatView(before).model).toBeUndefined();
  expect(sidebarView(before).top[0]?.harness).toBeUndefined();

  const readsBefore = bindingsReads;
  await desk.engine({ kind: 'role.agent', roleId: 'raw', driverId: 'claude', loginRef: '', model: 'claude-opus-5-5', effort: '', permissionMode: '' });
  await flush();

  // 保存后：自动重读 agents.bindings，source 不再是 missing，模型与厂商出现、卡收起
  expect(bindingsReads).toBeGreaterThan(readsBefore);
  const after = desk.worldFor('raw');
  expect(chatView(after).agent).toBe('explicit');
  expect(chatView(after).model).toEqual({ harness: 'claude', model: 'claude-opus-5-5', effort: '' });
  expect(sidebarView(after).top[0]?.harness).toBe('claude');
  const afterHtml = renderToStaticMarkup(<ChatPage sidebar={sidebarView(after)} chat={chatView(after)} />);
  expect(afterHtml).not.toContain('未连接 Agent');
  expect(afterHtml).toContain('切换模型');
});
