import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization, OrganizationObject, RoleAddress } from '@rawdesk/contracts/base';
import type { Org, PluginInfo } from '@rawdesk/contracts/organization';
import type { MailUpdate } from '../../src/preload/mail.js';
import {
  buildSampleOrgCharts,
  emptyManage,
  position,
  type OrgChartData,
  type TemplateInfo,
  type World,
} from '../../src/ui/features/desk/fixtures.js';
import { LiveDesk } from '../../src/ui/features/desk/live.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import {
  allowedNodeKindsFor,
  allowedRoleKindsFor,
  orgView,
  sidebarView,
} from '../../src/ui/features/desk/view.js';
import { OrgPage } from '../../src/ui/pages/OrgPage.js';
import { Sidebar } from '../../src/ui/pages/Sidebar.js';
import { Toast } from '../../src/ui/shared/ui/Toast.js';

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

const worldAddr = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'world-d2' };
const instanceAddr = { deviceId: 'dev-1', instanceId: 'inst-1' };
const worldScope = { scope: 'world' as const, worldId: worldAddr.worldId };
const roleAddr = (roleId: string): RoleAddress => ({ ...worldAddr, roleId });
const ok = (value: unknown) => ({ ok: true, value });

const companyTemplate: TemplateInfo = {
  id: 'template-company',
  version: '0.1.0',
  name: '公司模板',
  description: '只管规矩的公司模板',
  readme: '按需添加业务、部门和岗位',
  defaultName: '公司',
  nodeKinds: [
    { kind: 'business', displayName: '业务', carriesBudget: true, carriesCredentials: true, parents: ['org'] },
    { kind: 'department', displayName: '部门', carriesBudget: false, carriesCredentials: false, parents: ['business'] },
  ],
  roleKinds: [
    { kind: 'leader', displayName: 'Leader', responsibility: '对本业务结果负责', placedIn: ['business'], terminal: false },
    { kind: 'pm', displayName: 'PM', responsibility: '分解需求组织交付', placedIn: ['department'], terminal: false },
    { kind: 'worker', displayName: 'Worker', responsibility: '执行具体任务', placedIn: ['department'], terminal: true },
  ],
  hierarchy: [
    { from: 'raw', to: 'leader' },
    { from: 'leader', to: 'pm' },
    { from: 'pm', to: 'worker' },
  ],
  hierarchyLinkKinds: ['link'],
  defaultHelperRole: 'worker',
};

const customThreeLayerTemplate: TemplateInfo = {
  id: 'template-matrix',
  version: '0.1.0',
  name: '矩阵模板',
  description: '三层自定义模板',
  readme: '用于验证不写死公司模板名字',
  defaultName: '矩阵',
  nodeKinds: [
    { kind: 'region', displayName: '大区', carriesBudget: true, carriesCredentials: true, parents: ['org'] },
    { kind: 'squad', displayName: '小队', carriesBudget: false, carriesCredentials: false, parents: ['org', 'region'] },
    { kind: 'pod', displayName: '单元', carriesBudget: false, carriesCredentials: false, parents: ['squad'] },
  ],
  roleKinds: [
    { kind: 'director', displayName: '大区主管', responsibility: '管大区', placedIn: ['region'], terminal: false },
    { kind: 'lead', displayName: '小队长', responsibility: '管小队', placedIn: ['squad'], terminal: false },
    { kind: 'maker', displayName: '执行人', responsibility: '干活', placedIn: ['squad', 'pod'], terminal: true },
  ],
  hierarchy: [
    { from: 'raw', to: 'director' },
    { from: 'director', to: 'lead' },
    { from: 'lead', to: 'maker' },
  ],
  hierarchyLinkKinds: ['manages'],
  defaultHelperRole: 'maker',
};

const flatPeerTemplate: TemplateInfo = {
  id: 'test-flat-peer',
  version: '0.1.0',
  name: '平级模板',
  description: '无层平级模板',
  readme: '岗位直接放在组织下',
  defaultName: '平级团队',
  nodeKinds: [],
  roleKinds: [
    { kind: 'peer-a', displayName: 'Peer A', responsibility: '同级甲', placedIn: ['org'], terminal: false },
    { kind: 'peer-b', displayName: 'Peer B', responsibility: '同级乙', placedIn: ['org'], terminal: false },
  ],
  hierarchy: [],
  hierarchyLinkKinds: [],
};

function makeWorld(opts: {
  orgs: Org[];
  objects?: OrganizationObject[];
  extraRoles?: { id: string; name: string }[];
  templates?: TemplateInfo[];
  orgCharts?: Map<string, OrgChartData>;
}): World {
  const objects: OrganizationObject[] = [
    { subject: { kind: 'world', id: worldAddr.worldId }, version: 1, archived: false, values: { displayName: '测试世界', executionScope: worldScope } },
    { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: worldScope } },
    ...opts.orgs.map(
      (o): OrganizationObject => ({
        subject: { kind: 'org', id: o.id },
        version: 1,
        archived: false,
        values: { displayName: o.displayName, relations: [] },
      }),
    ),
    ...(opts.objects ?? []),
  ];
  const created: CreatedOrganization = {
    world: worldAddr,
    version: 1,
    roles: [
      { address: roleAddr('raw'), displayName: 'RAW' },
      ...(opts.extraRoles ?? []).map((r) => ({ address: roleAddr(r.id), displayName: r.name })),
    ],
    structure: { orgs: opts.orgs, objects },
  };
  const manage = emptyManage();
  manage.templates = opts.templates ?? [];
  manage.orgCharts = opts.orgCharts ?? buildSampleOrgCharts(created, new Set(manage.templates.map((t) => t.id)));
  return {
    now: 0,
    organization: { worlds: [created] },
    occupancy: new Map(),
    workers: { workers: [], position: position('w') },
    inbox: { items: [], position: position('in') },
    approvals: new Map(),
    chat: {
      roleId: 'raw',
      conversation: { messages: [], deliveries: [], position: position('c') },
      deliveries: { messages: [], corrections: [], processed: [], position: position('d') },
      rounds: { rounds: [], position: position('r') },
    },
    rules: { version: 1, rules: [] },
    grants: { grants: [], position: position('g') },
    org: { groups: [], workers: 0 },
    manage,
  };
}

function mountRealDesk(options: {
  created: CreatedOrganization;
  templates?: TemplateInfo[];
  orgCharts?: Map<string, OrgChartData>;
  onOrgCommand?: (req: { method: string; target: unknown; params: Record<string, unknown> }) => unknown;
}) {
  vi.useFakeTimers();
  const orgCommands: { method: string; target: unknown; params: Record<string, unknown> }[] = [];
  const activePlugins: PluginInfo[] = [
    { id: 'template-runner', version: '0.1.0', name: '模板运行器', description: '', kind: 'module', source: 'preinstalled', available: true },
    { id: 'template-company', version: '0.1.0', name: '公司模板', description: '', kind: 'template', source: 'preinstalled', available: true },
  ];
  const templates = options.templates ?? [companyTemplate];
  const orgCharts = options.orgCharts ?? new Map<string, OrgChartData>();
  const applied = async () => ({ commandId: 'c', status: 'applied', result: {} });

  withWindow({
    rawdeskMail: {
      current: async () => ok({ instanceId: 'inst-1', company: options.created }),
      chooseWorkspace: async () => ok({ instanceId: 'inst-1', company: options.created }),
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
        if (req.method === 'occupancy.status') return ok({ role: req.target ?? roleAddr('raw'), commitSequence: 1, occupancyGeneration: 0, paused: false });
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
      query: async (req: { method: string }) => {
        if (req.method === 'organization.read') return ok({ worlds: [options.created] });
        if (req.method === 'plugins.list') return ok({ plugins: activePlugins, errors: [] });
        if (req.method === 'tools.list') {
          return ok({
            tools: ['templates.list', 'templates.createOrganization', 'templates.addNode', 'templates.addRole', 'templates.orgChart'].map((name) => ({
              name,
              pluginId: 'template-runner',
              pluginName: '模板运行器',
              description: '',
              inputSchema: {},
              mcpName: name.replace(/\./g, '_'),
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
          return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: 'templates.orgChart', output: orgCharts.get(orgId) } };
        }
        return { commandId: 'c', status: 'applied', result: {} };
      },
      folders: async () => [],
    },
    rawdeskHarness: {
      query: async (req: { method: string }) => {
        if (req.method === 'agents.bindings') return ok({ roles: [] });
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

it('filters org-level nodeKinds strictly by parents containing "org" and shows add-first-layer entry for empty orgs', () => {
  const w = makeWorld({
    orgs: [
      { id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
      { id: 'org-matrix', displayName: '矩阵组织', plugin: { id: 'template-matrix', version: '0.1.0' }, revision: 1, archived: false },
    ],
    templates: [companyTemplate, customThreeLayerTemplate],
  });

  const sb = sidebarView(w, 'org-ecom');
  const ov = orgView(w);

  const ecomSb = sb.orgs.find((o) => o.id === 'org-ecom')!;
  const matrixSb = sb.orgs.find((o) => o.id === 'org-matrix')!;
  expect(ecomSb.allowedNodeKinds.map((nk) => nk.kind)).toEqual(['business']);
  expect(ecomSb.allowedNodeKinds.map((nk) => nk.kind)).not.toContain('department');
  expect(matrixSb.allowedNodeKinds.map((nk) => nk.kind)).toEqual(['region', 'squad']);
  expect(matrixSb.allowedNodeKinds.map((nk) => nk.kind)).not.toContain('pod');

  // orgView 与 sidebarView 共享同一套过滤结论
  expect(ov.orgs.find((o) => o.id === 'org-ecom')!.allowedNodeKinds.map((nk) => nk.kind)).toEqual(['business']);
  expect(ov.orgs.find((o) => o.id === 'org-matrix')!.allowedNodeKinds.map((nk) => nk.kind)).toEqual(['region', 'squad']);

  // 空组织在侧栏组和组织卡都给出加第一层的入口
  const emptySidebarHtml = renderToStaticMarkup(<Sidebar shape={sb} current="chat" />);
  expect(emptySidebarHtml).toContain('data-empty-org-layers=""');
  expect(emptySidebarHtml).toContain('新建业务…');
  expect(emptySidebarHtml).not.toContain('新建部门…');

  const multiRootSidebarHtml = renderToStaticMarkup(<Sidebar shape={sidebarView(w, 'org-matrix')} current="chat" />);
  expect(multiRootSidebarHtml).toContain('data-empty-org-layers=""');
  expect(multiRootSidebarHtml).toContain('新建层…');

  const emptyOrgPageHtml = renderToStaticMarkup(<OrgPage sidebar={sb} org={{ groups: [], workers: 0 }} view={ov} />);
  expect(emptyOrgPageHtml).toContain('data-empty-org-card=""');
  expect(emptyOrgPageHtml).toContain('新建业务…');
});

it('filters child nodeKinds strictly by parents containing the layer kind and nests layers by parentId', () => {
  const bizScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'node-biz' };
  const w = makeWorld({
    orgs: [
      { id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
      { id: 'org-matrix', displayName: '矩阵组织', plugin: { id: 'template-matrix', version: '0.1.0' }, revision: 1, archived: false },
    ],
    objects: [
      { subject: { kind: 'node', id: 'node-biz' }, version: 1, archived: false, orgId: 'org-ecom', kind: 'business', carriesBudget: true, carriesCredentials: true, values: { displayName: '北美业务', executionScope: bizScope } },
      { subject: { kind: 'node', id: 'node-dept' }, version: 1, archived: false, orgId: 'org-ecom', parentId: 'node-biz', kind: 'department', carriesBudget: false, carriesCredentials: false, values: { displayName: '选品部', executionScope: bizScope } },
      { subject: { kind: 'role', id: 'r-leader' }, version: 1, archived: false, orgId: 'org-ecom', kind: 'leader', nodeId: 'node-biz', values: { displayName: 'Leader', executionScope: bizScope } },
      { subject: { kind: 'role', id: 'r-pm' }, version: 1, archived: false, orgId: 'org-ecom', kind: 'pm', nodeId: 'node-dept', values: { displayName: '投放主管', executionScope: bizScope } },
      { subject: { kind: 'node', id: 'm-region' }, version: 1, archived: false, orgId: 'org-matrix', kind: 'region', carriesBudget: true, carriesCredentials: true, values: { displayName: '华东区', executionScope: { scope: 'node', worldId: worldAddr.worldId, scopeId: 'm-region' } } },
      { subject: { kind: 'node', id: 'm-squad' }, version: 1, archived: false, orgId: 'org-matrix', parentId: 'm-region', kind: 'squad', carriesBudget: false, carriesCredentials: false, values: { displayName: '增长小队', executionScope: { scope: 'node', worldId: worldAddr.worldId, scopeId: 'm-region' } } },
      { subject: { kind: 'node', id: 'm-pod' }, version: 1, archived: false, orgId: 'org-matrix', parentId: 'm-squad', kind: 'pod', carriesBudget: false, carriesCredentials: false, values: { displayName: '实验单元', executionScope: { scope: 'node', worldId: worldAddr.worldId, scopeId: 'm-region' } } },
    ],
    extraRoles: [
      { id: 'r-leader', name: 'Leader' },
      { id: 'r-pm', name: '投放主管' },
    ],
    templates: [companyTemplate, customThreeLayerTemplate],
  });

  const sb = sidebarView(w, 'org-ecom');
  const ecom = sb.orgs.find((o) => o.id === 'org-ecom')!;
  expect(ecom.nodes.map((n) => [n.id, n.depth, n.allowedNodeKinds.map((nk) => nk.kind)])).toEqual([
    ['node-biz', 0, ['department']],
    ['node-dept', 1, []],
  ]);

  // 放在部门里的岗位即使 executionScope 指向业务节点，在侧栏也归属到所在部门（读取 role.nodeId）
  expect(ecom.nodes[0]!.roles.map((r) => r.id)).toEqual(['r-leader']);
  expect(ecom.nodes[1]!.roles.map((r) => r.id)).toEqual(['r-pm']);

  // 非公司模板的三层嵌套同样只按模板的 parents 过滤
  const matrix = sb.orgs.find((o) => o.id === 'org-matrix')!;
  expect(matrix.nodes.map((n) => [n.id, n.depth, n.allowedNodeKinds.map((nk) => nk.kind)])).toEqual([
    ['m-region', 0, ['squad']],
    ['m-squad', 1, ['pod']],
    ['m-pod', 2, []],
  ]);
});

it('filters roleKinds strictly by placedIn for orgs and layers', () => {
  const bizScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'node-biz' };
  const w = makeWorld({
    orgs: [
      { id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
      { id: 'org-flat', displayName: '平级协作', plugin: { id: 'test-flat-peer', version: '0.1.0' }, revision: 1, archived: false },
    ],
    objects: [
      { subject: { kind: 'node', id: 'node-biz' }, version: 1, archived: false, orgId: 'org-ecom', kind: 'business', carriesBudget: true, carriesCredentials: true, values: { displayName: '北美业务', executionScope: bizScope } },
      { subject: { kind: 'node', id: 'node-dept' }, version: 1, archived: false, orgId: 'org-ecom', parentId: 'node-biz', kind: 'department', carriesBudget: false, carriesCredentials: false, values: { displayName: '选品部', executionScope: bizScope } },
    ],
    templates: [companyTemplate, flatPeerTemplate],
  });

  const sb = sidebarView(w);
  const ecom = sb.orgs.find((o) => o.id === 'org-ecom')!;
  const flat = sb.orgs.find((o) => o.id === 'org-flat')!;

  // 公司模板：组织下不能直接放岗位；业务层只能放 leader；部门层只能放 pm 和 worker
  expect(ecom.allowedRoleKinds).toEqual([]);
  expect(ecom.nodes.find((n) => n.id === 'node-biz')!.allowedRoleKinds.map((r) => r.kind)).toEqual(['leader']);
  expect(ecom.nodes.find((n) => n.id === 'node-dept')!.allowedRoleKinds.map((r) => r.kind)).toEqual(['pm', 'worker']);

  // 平级模板：组织下可直接放 peer-a 和 peer-b
  expect(flat.allowedNodeKinds).toEqual([]);
  expect(flat.allowedRoleKinds.map((r) => r.kind)).toEqual(['peer-a', 'peer-b']);

  // 纯函数直接校验自定义模板
  expect(allowedNodeKindsFor(customThreeLayerTemplate, 'org').map((n) => n.kind)).toEqual(['region', 'squad']);
  expect(allowedRoleKindsFor(customThreeLayerTemplate, 'pod').map((r) => r.kind)).toEqual(['maker']);
  expect(allowedRoleKindsFor(customThreeLayerTemplate, 'org')).toEqual([]);
});

it('disables by-kind add when template is absent from templates.list OR marked templateInstalled:false in orgChart', () => {
  const bizScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'node-biz' };
  const orgs: Org[] = [
    { id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
  ];
  const objects: OrganizationObject[] = [
    { subject: { kind: 'node', id: 'node-biz' }, version: 1, archived: false, orgId: 'org-ecom', kind: 'business', carriesBudget: true, carriesCredentials: true, values: { displayName: '北美业务', executionScope: bizScope } },
  ];

  // 场景 A：templates.list 里已经拿不到该模板
  const wMissingFromList = makeWorld({ orgs, objects, templates: [] });
  const sbA = sidebarView(wMissingFromList, 'org-ecom');
  const ovA = orgView(wMissingFromList);
  expect(sbA.orgs[0]!.templateInstalled).toBe(false);
  expect(sbA.orgs[0]!.allowedNodeKinds).toEqual([]);
  expect(sbA.orgs[0]!.allowedRoleKinds).toEqual([]);
  expect(sbA.orgs[0]!.nodes[0]!.allowedNodeKinds).toEqual([]);
  expect(sbA.orgs[0]!.nodes[0]!.allowedRoleKinds).toEqual([]);
  expect(ovA.orgs[0]!.templateInstalled).toBe(false);
  expect(ovA.orgs[0]!.allowedNodeKinds).toEqual([]);

  // 场景 B：即使 templates.list 尚未刷新，templates.orgChart 返回 templateInstalled: false 也必须停用按种类加
  const uninstalledCharts = new Map<string, OrgChartData>([
    [
      'org-ecom',
      {
        templateInstalled: false,
        org: { id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, archived: false },
        templateId: 'template-company',
        hierarchyLinkKinds: [],
        trees: [],
        nodes: [],
        roles: [],
        otherLinks: [],
      },
    ],
  ]);
  const wChartSaysUninstalled = makeWorld({ orgs, objects, templates: [companyTemplate], orgCharts: uninstalledCharts });
  const sbB = sidebarView(wChartSaysUninstalled, 'org-ecom');
  const ovB = orgView(wChartSaysUninstalled);
  expect(sbB.orgs[0]!.templateInstalled).toBe(false);
  expect(sbB.orgs[0]!.allowedNodeKinds).toEqual([]);
  expect(sbB.orgs[0]!.nodes[0]!.allowedNodeKinds).toEqual([]);
  expect(sbB.orgs[0]!.nodes[0]!.allowedRoleKinds).toEqual([]);
  expect(ovB.orgs[0]!.templateInstalled).toBe(false);
});

it('sends exact templates.addNode / templates.addRole inputs without client-side link writes and refreshes sidebar & orgChart immediately', async () => {
  const created: CreatedOrganization = {
    world: worldAddr,
    version: 1,
    roles: [{ address: roleAddr('raw'), displayName: 'RAW' }],
    structure: {
      orgs: [
        { id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
        { id: 'org-flat', displayName: '平级协作', plugin: { id: 'test-flat-peer', version: '0.1.0' }, revision: 1, archived: false },
      ],
      objects: [
        { subject: { kind: 'world', id: worldAddr.worldId }, version: 1, archived: false, values: { displayName: '测试世界', executionScope: worldScope } },
        { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: worldScope } },
        { subject: { kind: 'org', id: 'org-ecom' }, version: 1, archived: false, values: { displayName: '跨境电商', relations: [] } },
        { subject: { kind: 'org', id: 'org-flat' }, version: 1, archived: false, values: { displayName: '平级协作', relations: [] } },
      ],
    },
  };
  const orgCharts = buildSampleOrgCharts(created, new Set(['template-company', 'test-flat-peer']));

  const { desk, orgCommands } = mountRealDesk({
    created,
    templates: [companyTemplate, flatPeerTemplate],
    orgCharts,
    onOrgCommand: (req) => {
      if (req.method !== 'tools.call') return undefined;
      const tool = req.params['name'];
      const input = (req.params['input'] ?? {}) as Record<string, string>;
      if (tool === 'templates.addNode' && input['kind'] === 'business') {
        const bizScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'node-biz-1' };
        created.structure!.objects.push({
          subject: { kind: 'node', id: 'node-biz-1' },
          version: 1,
          archived: false,
          orgId: 'org-ecom',
          kind: 'business',
          carriesBudget: true,
          carriesCredentials: true,
          values: { displayName: input['name']!, executionScope: bizScope },
        });
        orgCharts.set('org-ecom', buildSampleOrgCharts(created, new Set(['template-company'])).get('org-ecom')!);
        return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: tool, output: { orgId: 'org-ecom', nodeId: 'node-biz-1', kind: 'business', displayName: input['name'], revision: 2 } } };
      }
      if (tool === 'templates.addNode' && input['kind'] === 'department') {
        const bizScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'node-biz-1' };
        created.structure!.objects.push({
          subject: { kind: 'node', id: 'node-dept-1' },
          version: 1,
          archived: false,
          orgId: 'org-ecom',
          parentId: input['parentNodeId']!,
          kind: 'department',
          carriesBudget: false,
          carriesCredentials: false,
          values: { displayName: input['name']!, executionScope: bizScope },
        });
        orgCharts.set('org-ecom', buildSampleOrgCharts(created, new Set(['template-company'])).get('org-ecom')!);
        return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: tool, output: { orgId: 'org-ecom', nodeId: 'node-dept-1', kind: 'department', displayName: input['name'], parentNodeId: input['parentNodeId'], revision: 3 } } };
      }
      if (tool === 'templates.addRole' && input['kind'] === 'leader') {
        const bizScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'node-biz-1' };
        created.structure!.objects.push({
          subject: { kind: 'role', id: 'role-leader-1' },
          version: 1,
          archived: false,
          orgId: 'org-ecom',
          kind: 'leader',
          nodeId: input['nodeId']!,
          values: { displayName: input['name'] ?? 'Leader', executionScope: bizScope },
        });
        created.roles.push({ address: roleAddr('role-leader-1'), displayName: input['name'] ?? 'Leader' });
        orgCharts.set('org-ecom', buildSampleOrgCharts(created, new Set(['template-company'])).get('org-ecom')!);
        return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: tool, output: { orgId: 'org-ecom', roleId: 'role-leader-1', kind: 'leader', displayName: input['name'] ?? 'Leader', nodeId: input['nodeId'], terminal: false, revision: 4 } } };
      }
      if (tool === 'templates.addRole' && input['kind'] === 'pm') {
        const bizScope = { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: 'node-biz-1' };
        created.structure!.objects.push({
          subject: { kind: 'role', id: 'role-pm-1' },
          version: 1,
          archived: false,
          orgId: 'org-ecom',
          kind: 'pm',
          nodeId: input['nodeId']!,
          values: { displayName: input['name'] ?? 'PM', executionScope: bizScope },
        });
        created.roles.push({ address: roleAddr('role-pm-1'), displayName: input['name'] ?? 'PM' });
        const orgObj = created.structure!.objects.find((o) => o.subject.kind === 'org' && o.subject.id === 'org-ecom')!;
        orgObj.values.relations = [
          { relationId: 'rel-l-pm', orgId: 'org-ecom', kind: 'link', from: { kind: 'role', id: 'role-leader-1' }, to: { kind: 'role', id: 'role-pm-1' } },
        ];
        orgCharts.set('org-ecom', buildSampleOrgCharts(created, new Set(['template-company'])).get('org-ecom')!);
        return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: tool, output: { orgId: 'org-ecom', roleId: 'role-pm-1', kind: 'pm', displayName: input['name'] ?? 'PM', nodeId: input['nodeId'], terminal: false, revision: 5 } } };
      }
      if (tool === 'templates.addRole' && input['kind'] === 'peer-a') {
        return { commandId: 'c', status: 'applied', result: { pluginId: 'template-runner', name: tool, output: { orgId: 'org-flat', roleId: 'role-peer-1', kind: 'peer-a', displayName: 'Peer A', terminal: false, revision: 2 } } };
      }
      return undefined;
    },
  });
  await flush();

  orgCommands.length = 0;

  // 1. 组织下加业务：无 parentNodeId
  await desk.engine({ kind: 'org.addNode', orgId: 'org-ecom', nodeKind: 'business', name: '北美业务', kindLabel: '业务' });
  await flush();
  // 2. 业务下加部门：带 parentNodeId
  await desk.engine({ kind: 'org.addNode', orgId: 'org-ecom', nodeKind: 'department', name: '选品部', parentNodeId: 'node-biz-1', kindLabel: '部门' });
  await flush();
  // 3. 业务里加 Leader（不传 name，用模板默认名）
  await desk.engine({ kind: 'org.addTemplateRole', orgId: 'org-ecom', roleKind: 'leader', nodeId: 'node-biz-1', roleKindLabel: 'Leader' });
  await flush();
  // 4. 部门里加 PM（带自定义名）
  await desk.engine({ kind: 'org.addTemplateRole', orgId: 'org-ecom', roleKind: 'pm', nodeId: 'node-dept-1', name: '投放主管', roleKindLabel: 'PM' });
  await flush();
  // 5. 平级组织直接加岗位（无 nodeId、无 name）
  await desk.engine({ kind: 'org.addTemplateRole', orgId: 'org-flat', roleKind: 'peer-a', roleKindLabel: 'Peer A' });
  await flush();

  const addCalls = orgCommands
    .filter((c) => c.method === 'tools.call' && (c.params['name'] === 'templates.addNode' || c.params['name'] === 'templates.addRole'))
    .map((c) => ({ target: c.target, name: c.params['name'], input: c.params['input'] }));

  expect(addCalls).toEqual([
    { target: worldAddr, name: 'templates.addNode', input: { orgId: 'org-ecom', kind: 'business', name: '北美业务' } },
    { target: worldAddr, name: 'templates.addNode', input: { orgId: 'org-ecom', kind: 'department', name: '选品部', parentNodeId: 'node-biz-1' } },
    { target: worldAddr, name: 'templates.addRole', input: { orgId: 'org-ecom', kind: 'leader', nodeId: 'node-biz-1' } },
    { target: worldAddr, name: 'templates.addRole', input: { orgId: 'org-ecom', kind: 'pm', nodeId: 'node-dept-1', name: '投放主管' } },
    { target: worldAddr, name: 'templates.addRole', input: { orgId: 'org-flat', kind: 'peer-a' } },
  ]);

  // 确认桌面端没有自己发 organization.update 或 organization.reviseSettings 去手连上下级/帮手
  expect(orgCommands.filter((c) => c.method === 'organization.update' || c.method === 'organization.reviseSettings')).toEqual([]);

  // 加完后无需等 1.5s 轮询，侧栏与组织图马上反映新层、新岗位和上下级树
  const w = desk.worldFor('raw');
  const sb = sidebarView(w, 'org-ecom');
  const ecomSb = sb.orgs.find((o) => o.id === 'org-ecom')!;
  expect(ecomSb.nodes.map((n) => [n.name, n.depth, n.roles.map((r) => r.name)])).toEqual([
    ['北美业务', 0, ['Leader']],
    ['选品部', 1, ['投放主管']],
  ]);
  const ov = orgView(w);
  const ecomOv = ov.orgs.find((o) => o.id === 'org-ecom')!;
  expect(ecomOv.mode).toBe('tree');
  expect(ecomOv.trees[0]?.name).toBe('Leader');
  expect(ecomOv.trees[0]?.children[0]?.name).toBe('投放主管');
});

it('displays plugin rejection hint verbatim without rewriting or swallowing for addNode and addRole, and LiveDesk creates empty orgs', async () => {
  const created: CreatedOrganization = {
    world: worldAddr,
    version: 1,
    roles: [{ address: roleAddr('raw'), displayName: 'RAW' }],
    structure: {
      orgs: [{ id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false }],
      objects: [
        { subject: { kind: 'world', id: worldAddr.worldId }, version: 1, archived: false, values: { displayName: '测试世界', executionScope: worldScope } },
        { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: worldScope } },
        { subject: { kind: 'org', id: 'org-ecom' }, version: 1, archived: false, values: { displayName: '跨境电商', relations: [] } },
      ],
    },
  };

  const plainHint = '层种类「部门」不能直接挂在组织下，只能挂在以下层下面：business。';
  const taggedHint = '【待产品定】岗位种类「PM（pm）」不能放在「北美业务」（种类：business）里，允许放入：department。';
  const expectedTaggedShown = '岗位种类「PM（pm）」不能放在「北美业务」（种类：business）里，允许放入：department。';

  const { desk } = mountRealDesk({
    created,
    onOrgCommand: (req) => {
      if (req.method === 'tools.call' && req.params['name'] === 'templates.addNode') {
        return {
          commandId: 'c-reject-node',
          status: 'failed',
          error: { code: 'INVALID_ARGUMENT', location: 'params.input.parentNodeId', correlationId: 'params.input.parentNodeId', retry: 'correctInput' },
          hint: plainHint,
        };
      }
      if (req.method === 'tools.call' && req.params['name'] === 'templates.addRole') {
        return {
          commandId: 'c-reject-role',
          status: 'failed',
          error: { code: 'INVALID_ARGUMENT', location: 'params.input.nodeId', correlationId: 'params.input.nodeId', retry: 'correctInput' },
          hint: taggedHint,
        };
      }
      return undefined;
    },
  });
  await flush();

  // 1. 不带占位前缀的插件原因原样显示
  await desk.engine({ kind: 'org.addNode', orgId: 'org-ecom', nodeKind: 'department', name: '误放部门' });
  expect(desk.notice).toEqual({ tone: 'error', text: plainHint });
  expect(renderToStaticMarkup(<Toast tone={desk.notice!.tone} text={desk.notice!.text} />)).toContain(plainHint);

  // 2. 带【待产品定】前缀的 H04 插件原因完整保留具体内容，不退化成“输入内容无效”
  await desk.engine({ kind: 'org.addTemplateRole', orgId: 'org-ecom', roleKind: 'pm', nodeId: 'node-biz' });
  expect(desk.notice).toEqual({ tone: 'error', text: expectedTaggedShown });
  expect(desk.notice?.text).not.toContain('输入内容无效');

  // 3. 预览模拟引擎 LiveDesk 按模板新建组织也只建出空组织（不再沿用 D1 预填节点和岗位的旧逻辑）
  const live = new LiveDesk();
  const beforeOrgCount = live.world.organization.worlds[0]?.structure?.orgs?.length ?? 0;
  live.engine({ kind: 'org.create', templateId: 'template-company', name: '新建空公司' });
  const orgsAfter = live.world.organization.worlds[0]?.structure?.orgs ?? [];
  expect(orgsAfter.length).toBe(beforeOrgCount + 1);
  const newOrg = orgsAfter.at(-1)!;
  const liveSb = sidebarView(live.worldFor('ceo'), newOrg.id);
  const newGroup = liveSb.orgs.find((o) => o.id === newOrg.id)!;
  expect(newGroup.nodes).toEqual([]);
  expect(newGroup.roles).toEqual([]);
});
