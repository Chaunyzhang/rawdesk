import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization, OrganizationObject, RoleAddress } from '@rawdesk/contracts/base';
import type { Org, PluginInfo } from '@rawdesk/contracts/organization';
import { createCompanyRequest } from '../../src/main/shell.js';
import type { MailUpdate } from '../../src/preload/mail.js';
import {
  emptyManage,
  position,
  type AgentSeat,
  type AgentSource,
  type OrgChartData,
  type TemplateInfo,
  type World,
} from '../../src/ui/features/desk/fixtures.js';
import { errorText } from '../../src/ui/features/desk/ops.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import {
  businessSettingsView,
  chatView,
  orgView,
  rolePanelView,
  settingsView,
  sidebarView,
} from '../../src/ui/features/desk/view.js';
import { BusinessSettingsDialog } from '../../src/ui/pages/BusinessSettingsDialog.js';
import { ChatPage } from '../../src/ui/pages/ChatPage.js';
import { OrgPage } from '../../src/ui/pages/OrgPage.js';
import { RoleSettingsDialog } from '../../src/ui/pages/RoleSettingsDialog.js';
import { SettingsDialog } from '../../src/ui/pages/SettingsDialog.js';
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

const flush = async (n = 50) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const worldAddr = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'world-1' };
const instanceAddr = { deviceId: 'dev-1', instanceId: 'inst-1' };
const worldScope = { scope: 'world' as const, worldId: worldAddr.worldId };
const roleAddr = (roleId: string): RoleAddress => ({ ...worldAddr, roleId });
const ok = (value: unknown) => ({ ok: true, value });

const companyTemplateMeta: TemplateInfo = {
  id: 'template-company',
  version: '0.1.0',
  name: '公司模板',
  description: '按业务、部门与分层岗位协作的公司模板。',
  readme: '支持多层节点与层级树。',
  defaultName: '公司',
  nodeKinds: [
    { kind: 'business', displayName: '业务', carriesBudget: true, carriesCredentials: true, parents: ['org'] },
    { kind: 'department', displayName: '部门', carriesBudget: false, carriesCredentials: false, parents: ['business'] },
  ],
  roleKinds: [
    { kind: 'leader', displayName: 'Leader', responsibility: '统筹推进', placedIn: ['business'], terminal: false },
    { kind: 'pm', displayName: 'PM', responsibility: '拆解交付', placedIn: ['department'], terminal: false },
    { kind: 'worker', displayName: 'Worker', responsibility: '执行落地', placedIn: ['department'], terminal: true },
  ],
};

function makeCompanyWorld(opts: { withTwoOrgs?: boolean; templateInstalled?: boolean } = {}) {
  const orgs: Org[] = opts.withTwoOrgs
    ? [
        { id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
        { id: 'org-media', displayName: '内容', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
      ]
    : [];

  const objects: OrganizationObject[] = [
    { subject: { kind: 'world', id: worldAddr.worldId }, version: 1, archived: false, values: { displayName: '我的世界', executionScope: worldScope } },
    { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: worldScope } },
  ];
  const roles: CreatedOrganization['roles'] = [{ address: roleAddr('raw'), displayName: 'RAW' }];

  if (opts.withTwoOrgs) {
    const specs = [
      { orgId: 'org-ecom', orgName: '跨境电商', nodeId: 'node-ecom', prefix: 'ecom' },
      { orgId: 'org-media', orgName: '内容', nodeId: 'node-media', prefix: 'media' },
    ];
    for (const s of specs) {
      const lId = `${s.prefix}-leader`;
      const pId = `${s.prefix}-pm`;
      const wId = `${s.prefix}-worker`;
      const nodeScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: s.nodeId };
      objects.push(
        {
          subject: { kind: 'org', id: s.orgId },
          version: 1,
          archived: false,
          values: {
            displayName: s.orgName,
            relations: [
              { relationId: `${s.prefix}-rel-0`, orgId: s.orgId, kind: 'link', from: { kind: 'role', id: 'raw' }, to: { kind: 'role', id: lId } },
              { relationId: `${s.prefix}-rel-1`, orgId: s.orgId, kind: 'link', from: { kind: 'role', id: lId }, to: { kind: 'role', id: pId } },
              { relationId: `${s.prefix}-rel-2`, orgId: s.orgId, kind: 'link', from: { kind: 'role', id: pId }, to: { kind: 'role', id: wId } },
            ],
          },
        },
        {
          subject: { kind: 'node', id: s.nodeId },
          version: 1,
          archived: false,
          orgId: s.orgId,
          kind: 'business',
          carriesBudget: true,
          carriesCredentials: true,
          settingsVersion: 2,
          settings: { rules: `${s.orgName}规则` },
          values: { displayName: '默认业务', executionScope: nodeScope },
        },
        { subject: { kind: 'role', id: lId }, version: 1, archived: false, orgId: s.orgId, values: { displayName: 'Leader', executionScope: nodeScope } },
        { subject: { kind: 'role', id: pId }, version: 1, archived: false, orgId: s.orgId, values: { displayName: 'PM', executionScope: nodeScope } },
        { subject: { kind: 'role', id: wId }, version: 1, archived: false, orgId: s.orgId, values: { displayName: 'Worker', executionScope: nodeScope } },
      );
      roles.push(
        { address: roleAddr(lId), displayName: 'Leader' },
        { address: roleAddr(pId), displayName: 'PM' },
        { address: roleAddr(wId), displayName: 'Worker' },
      );
    }
  }

  const created: CreatedOrganization = {
    world: worldAddr,
    version: 1,
    roles,
    structure: { orgs, objects },
  };

  const orgCharts = new Map<string, OrgChartData>();
  if (opts.withTwoOrgs) {
    const installed = opts.templateInstalled !== false;
    for (const [orgId, orgName, nodeId, prefix] of [
      ['org-ecom', '跨境电商', 'node-ecom', 'ecom'],
      ['org-media', '内容', 'node-media', 'media'],
    ] as const) {
      const nodeScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: nodeId };
      const nodes = [{ id: nodeId, displayName: '默认业务', orgId, kind: 'business', carriesBudget: true, carriesCredentials: true, executionScope: nodeScope, archived: false }];
      orgCharts.set(
        orgId,
        installed
          ? {
              templateInstalled: true,
              org: { id: orgId, displayName: orgName, plugin: { id: 'template-company', version: '0.1.0' }, archived: false },
              templateId: 'template-company',
              hierarchyLinkKinds: ['link'],
              trees: [
                {
                  roleId: `${prefix}-leader`,
                  displayName: 'Leader',
                  executionScope: nodeScope,
                  archived: false,
                  children: [
                    {
                      roleId: `${prefix}-pm`,
                      displayName: 'PM',
                      executionScope: nodeScope,
                      archived: false,
                      children: [
                        { roleId: `${prefix}-worker`, displayName: 'Worker', executionScope: nodeScope, archived: false, children: [] },
                      ],
                    },
                  ],
                },
              ],
              nodes,
              otherLinks: [],
            }
          : {
              templateInstalled: false,
              org: { id: orgId, displayName: orgName, plugin: { id: 'template-company', version: '0.1.0' }, archived: false },
              templateId: 'template-company',
              hierarchyLinkKinds: [],
              trees: [],
              nodes,
              roles: [
                { id: `${prefix}-leader`, displayName: 'Leader', orgId, archived: false },
                { id: `${prefix}-pm`, displayName: 'PM', orgId, archived: false },
                { id: `${prefix}-worker`, displayName: 'Worker', orgId, archived: false },
              ],
              otherLinks: [],
            },
      );
    }
  }

  return { created, orgCharts };
}

function mountRealDesk(options: {
  created: CreatedOrganization;
  activePlugins?: PluginInfo[];
  allPlugins?: PluginInfo[];
  tools?: { name: string; pluginId?: string }[];
  templates?: TemplateInfo[];
  orgCharts?: Map<string, OrgChartData>;
  rawMissing?: boolean;
  onOrgCommand?: (req: { method: string; target: unknown; params: Record<string, unknown> }) => unknown;
  onMailSend?: (req: unknown) => unknown;
}) {
  vi.useFakeTimers();
  const orgCommands: { method: string; target: unknown; params: Record<string, unknown> }[] = [];
  const activePlugins: PluginInfo[] = options.activePlugins ?? [
    { id: 'template-runner', version: '0.1.0', name: '模板运行器', description: '运行器', kind: 'module', source: 'preinstalled', available: true },
    { id: 'template-company', version: '0.1.0', name: '公司模板', description: '按业务与部门协作', kind: 'template', source: 'preinstalled', available: true },
  ];
  const allPlugins = options.allPlugins ?? activePlugins;
  const listedTools = options.tools ?? [
    { name: 'templates.list', pluginId: 'template-runner' },
    { name: 'templates.createOrganization', pluginId: 'template-runner' },
    { name: 'templates.orgChart', pluginId: 'template-runner' },
  ];
  const templates = options.templates ?? [companyTemplateMeta];
  const orgCharts = options.orgCharts ?? new Map<string, OrgChartData>();

  const rawSource: AgentSource = options.rawMissing ? 'missing' : 'explicit';
  const bindingsPlain = options.created.roles.map((r) => ({
    role: r.address,
    scope: worldScope,
    displayName: r.displayName,
    source: r.address.roleId === 'raw' ? rawSource : 'explicit',
    bindingVersion: 1,
    occupancyGeneration: 0,
    ...(r.address.roleId === 'raw' && options.rawMissing ? {} : { selection: { accountRef: 'login-1', driverId: 'claude', model: 'default' } }),
  }));
  const bindingsAgents = options.created.roles.map((r) => ({
    role: r.address,
    scope: worldScope,
    displayName: r.displayName,
    source: r.address.roleId === 'raw' ? rawSource : 'explicit',
    bindingVersion: 1,
    occupancyGeneration: 0,
    ...(r.address.roleId === 'raw' && options.rawMissing
      ? {}
      : { agent: { driverId: 'claude', execution: instanceAddr }, model: 'default' }),
  }));

  const applied = async () => ({ commandId: 'c', status: 'applied', result: {} });
  withWindow({
    rawdeskMail: {
      current: async () => ok({ instanceId: 'inst-1', company: options.created }),
      chooseWorkspace: async () => ok({ instanceId: 'inst-1', company: options.created }),
      send: async (req: unknown) => (options.onMailSend ? options.onMailSend(req) : { commandId: 'c', status: 'applied', result: {} }),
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
        if (req.method === 'occupancy.status') return ok({ role: req.target ?? roleAddr('raw'), commitSequence: 1, occupancyGeneration: 0, paused: false });
        return ok({});
      },
      command: applied,
    },
    rawdeskIntervention: { query: async () => ok({ messages: [], corrections: [], processed: [], position: position('d') }), command: applied },
    rawdeskOriginals: { timeline: async () => ok({ entries: [], position: position('r') }) },
    rawdeskApproval: {
      approval: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      rules: async () => ok({ version: 1, rules: [] }),
    },
    rawdeskOrganization: {
      query: async (req: { method: string; params?: { includeUninstalled?: boolean } }) => {
        if (req.method === 'organization.read') return ok({ worlds: [options.created] });
        if (req.method === 'plugins.list') {
          return ok({ plugins: req.params?.includeUninstalled ? allPlugins : activePlugins, errors: [] });
        }
        if (req.method === 'tools.list') {
          return ok({
            tools: listedTools.map((t) => ({
              name: t.name,
              pluginId: t.pluginId ?? 'template-runner',
              pluginName: '模板运行器',
              description: '',
              inputSchema: {},
              mcpName: t.name.replace(/\./g, '_'),
            })),
          });
        }
        return ok({});
      },
      command: async (req: { method: string; target: unknown; params: Record<string, unknown> }) => {
        orgCommands.push({ method: req.method, target: req.target, params: req.params });
        if (options.onOrgCommand) {
          const custom = options.onOrgCommand(req);
          if (custom !== undefined) return custom;
        }
        if (req.method === 'tools.call' && req.params['name'] === 'templates.list') {
          return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: 'templates.list', output: { templates } } };
        }
        if (req.method === 'tools.call' && req.params['name'] === 'templates.orgChart') {
          const orgId = (req.params['input'] as { orgId?: string } | undefined)?.orgId ?? '';
          const chart = orgCharts.get(orgId);
          return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: 'templates.orgChart', output: chart } };
        }
        if (req.method === 'tools.call' && req.params['name'] === 'templates.createOrganization') {
          return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: 'templates.createOrganization', output: { orgId: 'org-new', revision: 1 } } };
        }
        return { commandId: 'c', status: 'applied', result: {} };
      },
      folders: async () => [],
    },
    rawdeskHarness: {
      query: async (req: { method: string; params?: { view?: string } }) => {
        if (req.method === 'agents.bindings') return ok({ roles: req.params?.view === 'agents' ? bindingsAgents : bindingsPlain });
        if (req.method === 'agents.list') return ok({ catalog: [] });
        return ok({});
      },
      command: applied,
    },
    rawdeskCollaboration: { query: async () => ok({ settings: { enabled: false, sound: false }, version: 1 }), command: applied },
    rawdeskRuntime: { status: async () => ({ status: ok({}) }) },
    rawdeskAgents: { icons: async () => ({}), logins: async () => [], models: async () => [], canLogin: () => false },
  });
  cleanups.push(() => vi.clearAllTimers());

  const desk = new RealDesk();
  return { desk, orgCommands };
}

it('createCompanyRequest omits presetId; new world shows only RAW, centered 新建组织… in sidebar, and unconnected card in chat', async () => {
  const req = createCompanyRequest(instanceAddr, { ownerDeviceId: 'dev-1', rootId: 'r1', localPath: '/Users/demo/world' });
  expect(req.method).toBe('organization.create');
  expect(req.params).not.toHaveProperty('presetId');

  const { created } = makeCompanyWorld({ withTwoOrgs: false });
  const { desk } = mountRealDesk({ created, rawMissing: true });
  await flush();

  expect(desk.route.roleId).toBe('raw');
  const w = desk.worldFor('raw');
  const sb = sidebarView(w);
  expect(sb.orgs).toEqual([]);
  expect(sb.top.map((r) => r.name)).toEqual(['RAW']);

  const sidebarHtml = renderToStaticMarkup(<Sidebar shape={sb} current="chat" />);
  expect(sidebarHtml).toContain('RAW');
  expect(sidebarHtml).toContain('data-empty-org=""');
  expect(sidebarHtml).toContain('新建组织…');

  const chat = chatView(w);
  expect(chat.agent).toBe('missing');
  const chatHtml = renderToStaticMarkup(<ChatPage sidebar={sb} chat={chat} />);
  expect(chatHtml).toContain('未连接 Agent');
  expect(chatHtml).toContain('连接…');
  expect(chatHtml).toContain('暂无 Agent');
  // 对话区正中的未连接卡不被新建组织挤占
  const cardMatch = chatHtml.match(/<div class="[^"]*unconnected[^"]*"[\s\S]*?<\/button><\/div>/);
  expect(cardMatch?.[0]).not.toContain('新建组织');
});

it('org.create calls tools.call templates.createOrganization with templateId and name', async () => {
  const { created } = makeCompanyWorld({ withTwoOrgs: false });
  const { desk, orgCommands } = mountRealDesk({ created });
  await flush();

  orgCommands.length = 0;
  await desk.engine({ kind: 'org.create', templateId: 'template-company', name: '跨境电商' });
  await flush();

  expect(orgCommands.some((c) =>
    c.method === 'tools.call' &&
    JSON.stringify(c.target) === JSON.stringify(worldAddr) &&
    c.params['name'] === 'templates.createOrganization' &&
    JSON.stringify(c.params['input']) === JSON.stringify({ templateId: 'template-company', name: '跨境电商' }),
  )).toBe(true);
});

it('renders two company-template orgs as separate sidebar groups, draws OrgPage trees with template node kind, and flattens with generic kind when template is uninstalled', async () => {
  const { created, orgCharts } = makeCompanyWorld({ withTwoOrgs: true, templateInstalled: true });
  const { desk } = mountRealDesk({ created, orgCharts });
  await flush();

  const w = desk.worldFor('raw');
  const sb = sidebarView(w);
  expect(sb.top.map((r) => r.name)).toEqual(['RAW']);
  expect(sb.orgs.map((o) => o.name)).toEqual(['跨境电商', '内容']);
  expect(sb.orgs[0]?.roles.map((r) => r.name)).toEqual(['Leader', 'PM', 'Worker']);
  expect(sb.orgs[1]?.roles.map((r) => r.name)).toEqual(['Leader', 'PM', 'Worker']);
  expect(sb.orgs[0]?.nodes[0]?.kindLabel).toBe('业务');

  // 侧栏首页列出两个组织，进入单个组织二级页展示它的岗位
  const homeHtml = renderToStaticMarkup(<Sidebar shape={sb} current="chat" />);
  expect(homeHtml).toContain('跨境电商');
  expect(homeHtml).toContain('内容');
  const insideHtml = renderToStaticMarkup(<Sidebar shape={sidebarView(w, 'org-ecom')} current="chat" />);
  expect(insideHtml).toContain('跨境电商');
  expect(insideHtml).toContain('Leader');
  expect(insideHtml).toContain('PM');
  expect(insideHtml).toContain('Worker');

  // 组织图按 templates.orgChart 画树并显示模板提供的类别名“业务”
  const ov = orgView(w);
  expect(ov.orgs.map((o) => o.mode)).toEqual(['tree', 'tree']);
  expect(ov.orgs[0]?.trees[0]?.name).toBe('Leader');
  expect(ov.orgs[0]?.trees[0]?.children[0]?.name).toBe('PM');
  expect(ov.orgs[0]?.trees[0]?.children[0]?.children[0]?.name).toBe('Worker');
  const treeHtml = renderToStaticMarkup(<OrgPage sidebar={sb} org={{ groups: [], workers: 0 }} view={ov} />);
  expect(treeHtml).toContain('data-org-layout="tree"');
  expect(treeHtml).toContain('>业务<');
  expect(treeHtml).not.toContain('模板未安装 · 平铺');

  // 节点设置用模板给的类别名“业务”
  const bsv = businessSettingsView(w, 'node-ecom');
  expect(bsv.kindLabel).toBe('业务');
  expect(bsv.rules).toBe('跨境电商规则');
  const bsHtml = renderToStaticMarkup(<BusinessSettingsDialog section="basics" view={bsv} />);
  expect(bsHtml).toContain('业务设置');
  expect(bsHtml).toContain('业务规则');

  // 卸载模板后：templates.orgChart 返回 templateInstalled: false，组织图切为平铺，类别名退回占位通用词“节点”
  const { orgCharts: flatCharts } = makeCompanyWorld({ withTwoOrgs: true, templateInstalled: false });
  const manageUninstalled = emptyManage();
  manageUninstalled.templates = [];
  manageUninstalled.orgCharts = flatCharts;
  const uninstalledWorld: World = { ...w, manage: manageUninstalled };

  const flatView = orgView(uninstalledWorld);
  expect(flatView.orgs.map((o) => o.mode)).toEqual(['flat', 'flat']);
  expect(flatView.orgs[0]?.nodes[0]?.kindLabel).toBe('节点');
  const flatHtml = renderToStaticMarkup(<OrgPage sidebar={sidebarView(uninstalledWorld)} org={{ groups: [], workers: 0 }} view={flatView} />);
  expect(flatHtml).toContain('data-org-layout="flat"');
  expect(flatHtml).toContain('模板未安装 · 平铺');
  expect(flatHtml).toContain('>节点<');
  expect(flatHtml).not.toContain('>业务<');

  const flatBsv = businessSettingsView(uninstalledWorld, 'node-ecom');
  expect(flatBsv.kindLabel).toBe('节点');
  const flatBsHtml = renderToStaticMarkup(<BusinessSettingsDialog section="basics" view={flatBsv} />);
  expect(flatBsHtml).toContain('节点设置');
  expect(flatBsHtml).toContain('节点规则');
});

it('displays available, unavailable (with reason), and uninstalled preinstalled templates and sends exact plugin commands', async () => {
  const { created } = makeCompanyWorld({ withTwoOrgs: false });
  const activePlugins: PluginInfo[] = [
    { id: 'template-runner', version: '0.1.0', name: '模板运行器', description: '运行器', kind: 'module', source: 'preinstalled', available: true },
    { id: 'template-company', version: '0.1.0', name: '公司模板', description: '公司结构模板', kind: 'template', source: 'preinstalled', available: true },
    {
      id: 'template-broken',
      version: '0.2.0',
      name: '失效模板',
      description: '缺依赖的模板',
      kind: 'template',
      source: 'user',
      available: false,
      reason: '缺少接口：template-runner@2',
    },
  ];
  const allPlugins: PluginInfo[] = [
    ...activePlugins,
    { id: 'template-preinstalled-removed', version: '0.1.0', name: '已卸预装模板', description: '之前卸掉的预装模板', kind: 'template', source: 'preinstalled', available: true },
  ];
  const { desk, orgCommands } = mountRealDesk({ created, activePlugins, allPlugins });
  desk.go({ settings: 'templates' });
  await flush();

  const sv = settingsView(desk.worldFor('raw'));
  expect(sv.templates.map((t) => [t.id, t.status])).toEqual([
    ['template-company', 'available'],
    ['template-broken', 'unavailable'],
    ['template-preinstalled-removed', 'uninstalled'],
  ]);
  const settingsHtml = renderToStaticMarkup(<SettingsDialog section="templates" view={sv} />);
  expect(settingsHtml).toContain('公司模板');
  expect(settingsHtml).toContain('可用');
  expect(settingsHtml).toContain('失效模板');
  expect(settingsHtml).toContain('不可用');
  expect(settingsHtml).toContain('缺少接口：template-runner@2');
  expect(settingsHtml).toContain('已卸预装模板');
  expect(settingsHtml).toContain('装回');
  expect(settingsHtml).toContain('从文件夹安装…');

  orgCommands.length = 0;
  await desk.engine({ kind: 'plugin.uninstall', id: 'template-company' });
  await desk.engine({ kind: 'plugin.restore', id: 'template-preinstalled-removed' });
  await desk.engine({ kind: 'plugin.install', path: '/Users/demo/my-template' });
  await flush();

  expect(orgCommands.filter((c) => c.method.startsWith('plugins.'))).toEqual([
    { method: 'plugins.uninstall', target: instanceAddr, params: { id: 'template-company' } },
    { method: 'plugins.restore', target: instanceAddr, params: { id: 'template-preinstalled-removed' } },
    { method: 'plugins.install', target: instanceAddr, params: { path: '/Users/demo/my-template' } },
  ]);
});

it('displays plugin constraint rejection reasons for CONSTRAINT_REJECTED and CONSTRAINT_UNAVAILABLE in UI', async () => {
  expect(
    errorText(
      { code: 'CONSTRAINT_REJECTED', retry: 'none', location: 'template-strict', correlationId: 'c1' },
      '【待产品定】组织插件 template-strict 拒绝了当前操作：只能从上游岗位向直属下级发消息',
    ),
  ).toBe('组织插件 template-strict 拒绝了当前操作：只能从上游岗位向直属下级发消息');

  expect(
    errorText(
      { code: 'CONSTRAINT_UNAVAILABLE', retry: 'none', location: 'template-strict', correlationId: 'c2' },
      '【待产品定】组织插件 template-strict 约束检查异常：插件未响应',
    ),
  ).toBe('组织插件 template-strict 约束检查异常：插件未响应');

  const { created } = makeCompanyWorld({ withTwoOrgs: false });
  const { desk } = mountRealDesk({
    created,
    onOrgCommand: (req) => {
      if (req.method === 'organization.create') {
        return {
          commandId: 'c-rej',
          status: 'failed',
          error: { code: 'CONSTRAINT_REJECTED', retry: 'none', location: 'template-strict', correlationId: 'c1' },
          hint: '【待产品定】组织插件 template-strict 拒绝了当前操作：该组织禁止新增岗位',
        };
      }
      if (req.method === 'organization.update') {
        return {
          commandId: 'c-unavail',
          status: 'failed',
          error: { code: 'CONSTRAINT_UNAVAILABLE', retry: 'none', location: 'template-strict', correlationId: 'c2' },
          hint: '【待产品定】组织插件 template-strict 约束检查暂不可用：进程退出',
        };
      }
      return undefined;
    },
    onMailSend: () => ({
      commandId: 'c-mail',
      status: 'failed',
      error: { code: 'CONSTRAINT_REJECTED', retry: 'none', location: 'template-strict', correlationId: 'c3' },
      hint: '【待产品定】组织插件 template-strict 拒绝了当前操作：不允许跨级发消息',
    }),
  });
  await flush();

  await desk.engine({ kind: 'org.addRole', name: '测试岗位', responsibility: '测试' });
  expect(desk.notice).toEqual({
    tone: 'error',
    text: '组织插件 template-strict 拒绝了当前操作：该组织禁止新增岗位',
  });

  await desk.engine({ kind: 'company.rename', name: '新名字' });
  expect(desk.notice).toEqual({
    tone: 'error',
    text: '组织插件 template-strict 约束检查暂不可用：进程退出',
  });

  await desk.send('raw', '跨级消息');
  expect(desk.notice?.text).toContain('不允许跨级发消息');
  const w = desk.worldFor('raw');
  const cv = chatView(w);
  expect(cv.queued[0]?.failReason).toContain('不允许跨级发消息');
  const chatHtml = renderToStaticMarkup(<ChatPage sidebar={sidebarView(w)} chat={cv} />);
  expect(chatHtml).toContain('不允许跨级发消息');
});

it('contains no hardcoded template layer or role names (业务/部门/Leader/PM) in desktop UI code', () => {
  const uiRoot = path.resolve(import.meta.dirname, '../../src/ui');
  const targets = [
    ...fs.readdirSync(path.join(uiRoot, 'pages')).filter((f) => f.endsWith('.tsx') || f.endsWith('.ts')).map((f) => path.join(uiRoot, 'pages', f)),
    ...fs.readdirSync(path.join(uiRoot, 'app')).filter((f) => f.endsWith('.tsx') || f.endsWith('.ts')).map((f) => path.join(uiRoot, 'app', f)),
    ...['view.ts', 'ops.ts', 'real.ts', 'scope.ts', 'levels.ts', 'work-text.ts', 'actions.ts', 'desk.ts'].map((f) => path.join(uiRoot, 'features/desk', f)),
  ];
  const violations: string[] = [];
  for (const file of targets) {
    const stripped = fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const [idx, line] of stripped.split('\n').entries()) {
      const code = line.replace(/\/\/.*$/, '');
      if (/业务|部门|\bLeader\b|\bPM\b/.test(code)) {
        violations.push(`${path.relative(uiRoot, file)}:${idx + 1}: ${code.trim()}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

it('decides template listing via tools.list, avoids redundant 1.5s orgChart commands on org page, uses template hierarchyLinkKinds, and keeps uninstalled supervisors read-only', async () => {
  // 1. 即使 plugins.list 里有 module，若 tools.list 没有 templates.list，也不调用 templates.list
  const { created: emptyCreated } = makeCompanyWorld({ withTwoOrgs: false });
  const { orgCommands: noToolCmds } = mountRealDesk({ created: emptyCreated, tools: [] });
  await flush();
  expect(noToolCmds.filter((c) => c.method === 'tools.call')).toEqual([]);

  // 2. 即使 plugins.list 里没有 module 类型，只要 tools.list 声明了 templates.list，也正常拉取
  const { desk: toolOnlyDesk, orgCommands: toolOnlyCmds } = mountRealDesk({
    created: emptyCreated,
    activePlugins: [{ id: 'template-company', version: '0.1.0', name: '公司模板', description: '', kind: 'template', source: 'preinstalled', available: true }],
    tools: [{ name: 'templates.list', pluginId: 'custom-provider' }],
  });
  await flush();
  expect(toolOnlyCmds.some((c) => c.method === 'tools.call' && c.params['name'] === 'templates.list')).toBe(true);
  expect(sidebarView(toolOnlyDesk.worldFor('raw')).templates).toHaveLength(1);

  // 3. 架构页停留多轮 1.5s 轮询，不重复发 templates.orgChart；改组织内岗位版本才触发重读
  const { created, orgCharts } = makeCompanyWorld({ withTwoOrgs: true, templateInstalled: true });
  // 改用自定义层级链接名 'manages' 验证不写死 'link'
  const customChart = orgCharts.get('org-ecom')!;
  orgCharts.set('org-ecom', { ...customChart, hierarchyLinkKinds: ['manages'] });
  const { desk, orgCommands } = mountRealDesk({ created, orgCharts });
  await flush();

  desk.go({ page: 'org' });
  await flush();
  const afterEnterCount = orgCommands.filter((c) => c.method === 'tools.call' && c.params['name'] === 'templates.orgChart').length;
  expect(afterEnterCount).toBeGreaterThan(0);

  // 连续推进 3 个 1.5s 轮询周期，orgChart 调用次数不增加
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  expect(orgCommands.filter((c) => c.method === 'tools.call' && c.params['name'] === 'templates.orgChart').length).toBe(afterEnterCount);

  // 组织内某个岗位版本变化，下一轮应重读 orgChart
  const pmObj = created.structure!.objects.find((o) => o.subject.kind === 'role' && o.subject.id === 'ecom-pm')!;
  pmObj.version += 1;
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  expect(orgCommands.filter((c) => c.method === 'tools.call' && c.params['name'] === 'templates.orgChart').length).toBeGreaterThan(afterEnterCount);

  // 4. 修改上级使用模板声明的 hierarchyLinkKinds[0]（'manages'），不写死 'link'
  orgCommands.length = 0;
  await desk.engine({ kind: 'role.supervisor', roleId: 'ecom-worker', supervisorId: 'ecom-leader' });
  const updateCmd = orgCommands.find((c) => c.method === 'organization.update');
  const updatedRelations = ((updateCmd?.params['changes'] as { relations?: { kind: string; from: { id: string }; to: { id: string } }[] })?.relations ?? []);
  expect(updatedRelations.some((e) => e.kind === 'manages' && e.from.id === 'ecom-leader' && e.to.id === 'ecom-worker')).toBe(true);

  // 5. 模板卸掉后：rolePanelView.supervisorEditable 为 false，界面只读且不把任意指向本岗位的链接猜成上级（不显示上级名），且 engine({ kind: 'role.supervisor' }) 拒绝写入
  const ecomOrgObj = created.structure!.objects.find((o) => o.subject.kind === 'org' && o.subject.id === 'org-ecom');
  const collabRelation = { relationId: 'rel-collab', kind: 'collaborates', from: { kind: 'role' as const, id: 'ecom-worker' }, to: { kind: 'role' as const, id: 'ecom-pm' }, orgId: 'org-ecom' };
  if (ecomOrgObj) {
    ecomOrgObj.values.relations = [...(ecomOrgObj.values.relations ?? []), collabRelation];
  } else {
    pmObj.values.relations = [...(pmObj.values.relations ?? []), collabRelation];
  }
  const flatCharts = makeCompanyWorld({ withTwoOrgs: true, templateInstalled: false }).orgCharts;
  const { desk: flatDesk, orgCommands: flatCmds } = mountRealDesk({ created, orgCharts: flatCharts });
  await flush();
  const rp = rolePanelView(flatDesk.worldFor('ecom-pm'), 'ecom-pm');
  expect(rp.supervisorEditable).toBe(false);
  expect('supervisorName' in rp).toBe(false);
  const rsHtml = renderToStaticMarkup(<RoleSettingsDialog section="basics" view={rp} />);
  expect(rsHtml).toContain('所属组织模板未安装，暂不可修改上级');
  expect(rsHtml).not.toContain('跨境 Leader');
  expect(rsHtml).not.toContain('跨境 Worker');
  flatCmds.length = 0;
  await flatDesk.engine({ kind: 'role.supervisor', roleId: 'ecom-pm', supervisorId: 'ecom-leader' });
  expect(flatCmds.filter((c) => c.method === 'organization.update')).toEqual([]);
  expect(flatDesk.notice?.tone).toBe('error');
});

it('treats missing carriesBudget/carriesCredentials as false, flattens standalone nodes without uninstalled tag, and deduplicates node name equal to org name in OrgPage', async () => {
  const { created, orgCharts } = makeCompanyWorld({ withTwoOrgs: true, templateInstalled: true });
  // 节点名改为与组织名一致（跨境电商），并新增一个缺 carriesBudget/carriesCredentials 的独立节点
  const ecomNode = created.structure!.objects.find((o) => o.subject.kind === 'node' && o.subject.id === 'node-ecom')!;
  ecomNode.values.displayName = '跨境电商';
  const standaloneScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'node-solo' };
  created.structure!.objects.push(
    { subject: { kind: 'node', id: 'node-solo' }, version: 1, archived: false, values: { displayName: '独立空间', executionScope: standaloneScope } },
    { subject: { kind: 'role', id: 'solo-r1' }, version: 1, archived: false, values: { displayName: '独立岗', executionScope: standaloneScope } },
  );
  created.roles.push({ address: roleAddr('solo-r1'), displayName: '独立岗' });

  const { desk } = mountRealDesk({ created, orgCharts });
  await flush();
  const w = desk.worldFor('raw');

  // 缺 carriesBudget / carriesCredentials 时严格 === true → false
  const soloSettings = businessSettingsView(w, 'node-solo');
  expect(soloSettings.carriesBudget).toBe(false);
  expect(soloSettings.carriesCredentials).toBe(false);

  // 独立节点在组织图里一律 flat，templateInstalled: false，且不出「模板未安装 · 平铺」标记
  const ov = orgView(w);
  const soloGroup = ov.orgs.find((o) => o.id === 'node-solo')!;
  expect(soloGroup.mode).toBe('flat');
  expect(soloGroup.templateInstalled).toBe(false);
  const html = renderToStaticMarkup(<OrgPage sidebar={sidebarView(w)} org={{ groups: [], workers: 0 }} view={ov} />);
  const soloSection = html.split('data-org-id="node-solo"')[1]?.slice(0, 800) ?? '';
  expect(soloSection).not.toContain('模板未安装 · 平铺');

  // 节点名与组织名相同时（跨境电商），卡片内只出一次“跨境电商”和类别标签“业务”
  const ecomSection = html.split('data-org-id="org-ecom"')[1]?.split('data-org-id=')[0] ?? '';
  expect(ecomSection.match(/跨境电商/g)?.length).toBe(1);
  expect(ecomSection).toContain('>业务<');
});
