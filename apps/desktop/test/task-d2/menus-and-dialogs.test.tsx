import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization, OrganizationObject, RoleAddress } from '@rawdesk/contracts/base';
import type { Org } from '@rawdesk/contracts/organization';
import type { Actions } from '../../src/ui/features/desk/actions.js';
import type { EngineOp } from '../../src/ui/features/desk/ops.js';
import type { TemplateInfo, World } from '../../src/ui/features/desk/fixtures.js';

const hooks = vi.hoisted(() => ({
  slots: new Map<string, unknown[]>(),
  current: [] as unknown[],
  index: 0,
  effects: [] as (() => void)[],
  actions: undefined as Actions | undefined,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const slot = <T,>(create: () => T): T => {
    const at = hooks.index++;
    if (!(at in hooks.current)) hooks.current[at] = create();
    return hooks.current[at] as T;
  };
  return {
    ...actual,
    useRef: (initial: unknown) => slot(() => ({ current: initial })),
    useState: (initial: unknown) => {
      const box = slot(() => ({ value: typeof initial === 'function' ? (initial as () => unknown)() : initial }));
      return [
        box.value,
        (next: unknown) => {
          box.value = typeof next === 'function' ? (next as (value: unknown) => unknown)(box.value) : next;
        },
      ];
    },
    useEffect: (run: () => void, deps?: unknown[]) => {
      const at = hooks.index++;
      const prev = hooks.current[at] as { deps?: unknown[] } | undefined;
      if (!prev || !deps || !prev.deps || deps.some((d, i) => d !== prev.deps![i])) {
        hooks.current[at] = { deps };
        hooks.effects.push(run);
      }
    },
    useLayoutEffect: (run: () => void, deps?: unknown[]) => {
      const at = hooks.index++;
      const prev = hooks.current[at] as { deps?: unknown[] } | undefined;
      if (!prev || !deps || !prev.deps || deps.some((d, i) => d !== prev.deps![i])) {
        hooks.current[at] = { deps };
        hooks.effects.push(run);
      }
    },
    useContext: () => hooks.actions,
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: ReactNode) => node,
  };
});

const { OrgPage } = await import('../../src/ui/pages/OrgPage.js');
const { Sidebar } = await import('../../src/ui/pages/Sidebar.js');
const { buildSampleOrgCharts, emptyManage, position } = await import('../../src/ui/features/desk/fixtures.js');
const { orgView, sidebarView } = await import('../../src/ui/features/desk/view.js');

const fakeElement = {
  getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 24, width: 100, height: 24 }),
  offsetWidth: 100,
  offsetHeight: 120,
  focus: () => {},
  querySelector: () => null,
  contains: () => false,
};

type Props = {
  children?: ReactNode;
  onClick?: (e?: unknown) => void;
  onChange?: (e: { target: { value: string } }) => void;
  onSubmit?: (e: { preventDefault: () => void }) => void;
  'aria-label'?: string;
  role?: string;
  type?: string;
  ref?: { current: unknown };
};

function expand(node: ReactNode, path: string): ReactNode {
  if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}/${isValidElement(child) && child.key !== null ? child.key : i}`));
  if (!isValidElement<Props>(node)) return node;
  if (typeof node.type === 'function') {
    const id = `${path}<${node.type.name}:${node.key ?? ''}>`;
    if (!hooks.slots.has(id)) hooks.slots.set(id, []);
    const [saved, savedIndex] = [hooks.current, hooks.index];
    hooks.current = hooks.slots.get(id)!;
    hooks.index = 0;
    const out = (node.type as (p: unknown) => ReactNode)(node.props);
    [hooks.current, hooks.index] = [saved, savedIndex];
    return expand(out, id);
  }
  if (typeof node.type === 'string' && node.props.ref && typeof node.props.ref === 'object' && 'current' in node.props.ref && node.props.ref.current === null) {
    node.props.ref.current = fakeElement;
  }
  const children = expand(node.props.children, `${path}/${typeof node.type === 'string' ? node.type : 'f'}`);
  return { ...node, props: { ...node.props, children } } as ReactElement<Props>;
}

function renderTree(el: ReactElement): ReactNode {
  hooks.effects = [];
  const tree = expand(el, 'root');
  for (const run of hooks.effects.splice(0)) run();
  return tree;
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<Props>(node)) return textOf(node.props.children);
  return '';
}

function findAll(node: ReactNode, pred: (el: ReactElement<Props>) => boolean): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap((c) => findAll(c, pred));
  if (!isValidElement<Props>(node)) return [];
  return [...(pred(node) ? [node] : []), ...findAll(node.props.children, pred)];
}

const worldAddr = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'w-d2' };
const worldScope = { scope: 'world' as const, worldId: 'w-d2' };
const roleAddr = (roleId: string): RoleAddress => ({ ...worldAddr, roleId });

const companyTemplate: TemplateInfo = {
  id: 'template-company',
  version: '0.1.0',
  name: '公司模板',
  description: '按需加层加岗位',
  readme: '',
  defaultName: '公司',
  nodeKinds: [
    { kind: 'business', displayName: '业务', carriesBudget: true, carriesCredentials: true, parents: ['org'] },
    { kind: 'department', displayName: '部门', carriesBudget: false, carriesCredentials: false, parents: ['business'] },
  ],
  roleKinds: [
    { kind: 'leader', displayName: 'Leader', responsibility: '负责本业务结果', placedIn: ['business'], terminal: false },
    { kind: 'pm', displayName: 'PM', responsibility: '拆解并组织交付', placedIn: ['department'], terminal: false },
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

const flatPeerTemplate: TemplateInfo = {
  id: 'test-flat-peer',
  version: '0.1.0',
  name: '平级模板',
  description: '无层',
  readme: '',
  defaultName: '平级团队',
  nodeKinds: [],
  roleKinds: [
    { kind: 'peer-a', displayName: 'Peer A', responsibility: '同级甲', placedIn: ['org'], terminal: false },
    { kind: 'peer-b', displayName: 'Peer B', responsibility: '同级乙', placedIn: ['org'], terminal: false },
  ],
  hierarchy: [],
  hierarchyLinkKinds: [],
};

function makeScenarioWorld(opts: { empty?: boolean; uninstalled?: boolean; flat?: boolean } = {}): World {
  const orgs: Org[] = opts.flat
    ? [{ id: 'org-flat', displayName: '平级团队', plugin: { id: 'test-flat-peer', version: '0.1.0' }, revision: 1, archived: false }]
    : [{ id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false }];
  const bizScope = { scope: 'node' as const, worldId: 'w-d2', scopeId: 'node-biz' };
  const objects: OrganizationObject[] = [
    { subject: { kind: 'world', id: 'w-d2' }, version: 1, archived: false, values: { displayName: '我的世界', executionScope: worldScope } },
    { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: worldScope } },
    { subject: { kind: 'org', id: orgs[0]!.id }, version: 1, archived: false, values: { displayName: orgs[0]!.displayName, relations: [] } },
    ...(!opts.empty && !opts.flat
      ? [
          { subject: { kind: 'node' as const, id: 'node-biz' }, version: 1, archived: false, orgId: 'org-ecom', kind: 'business', carriesBudget: true, carriesCredentials: true, values: { displayName: '北美业务', executionScope: bizScope } },
          { subject: { kind: 'node' as const, id: 'node-dept' }, version: 1, archived: false, orgId: 'org-ecom', parentId: 'node-biz', kind: 'department', carriesBudget: false, carriesCredentials: false, values: { displayName: '选品部', executionScope: bizScope } },
        ]
      : []),
  ];
  const created: CreatedOrganization = {
    world: worldAddr,
    version: 1,
    roles: [{ address: roleAddr('raw'), displayName: 'RAW' }],
    structure: { orgs, objects },
  };
  const manage = emptyManage();
  manage.templates = opts.uninstalled ? [] : opts.flat ? [flatPeerTemplate] : [companyTemplate];
  manage.orgCharts = buildSampleOrgCharts(created, new Set(manage.templates.map((t) => t.id)));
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

beforeEach(() => {
  hooks.slots.clear();
  hooks.effects = [];
  (globalThis as { window?: unknown }).window = globalThis;
  (globalThis as { document?: unknown }).document = { body: {}, querySelector: () => null };
  (globalThis as { addEventListener?: unknown }).addEventListener = () => {};
  (globalThis as { removeEventListener?: unknown }).removeEventListener = () => {};
  (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 0;
  (globalThis as { innerWidth?: number }).innerWidth = 1280;
  (globalThis as { innerHeight?: number }).innerHeight = 800;
});

it('opens org "+" menu showing only parents:["org"] kinds, and submits org.addNode without parentNodeId', () => {
  const ops: EngineOp[] = [];
  hooks.actions = { engine: (op: EngineOp) => ops.push(op) } as unknown as Actions;

  const w = makeScenarioWorld();
  const sb = sidebarView(w, 'org-ecom');
  const ov = orgView(w);
  const ui = () => <OrgPage sidebar={sb} org={{ groups: [], workers: 0 }} view={ov} />;

  let tree = renderTree(ui());
  // 组织卡上的「＋」按钮（最后一个是架构页卡片里的，第一个是侧栏二级页顶栏里的）
  const orgAddBtns = findAll(tree, (el) => el.type === 'button' && el.props['aria-label'] === '在跨境电商中添加');
  expect(orgAddBtns.length).toBe(2);
  orgAddBtns[1]!.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
  tree = renderTree(ui());

  const menu = findAll(tree, (el) => el.props.role === 'menu' && el.props['aria-label'] === '在跨境电商中添加')[0]!;
  const items = findAll(menu, (el) => el.type === 'button' && el.props.role === 'menuitem').map((el) => textOf(el));
  expect(items).toEqual(['新建业务…']);

  // 点「新建业务…」，填名字提交
  findAll(menu, (el) => el.type === 'button' && el.props.role === 'menuitem')[0]!.props.onClick?.();
  tree = renderTree(ui());
  expect(textOf(tree)).toContain('新建业务');
  expect(textOf(tree)).toContain('所属组织：跨境电商');

  const input = findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '名称')[0]!;
  input.props.onChange?.({ target: { value: '欧洲业务' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([
    { kind: 'org.addNode', orgId: 'org-ecom', nodeKind: 'business', name: '欧洲业务', kindLabel: '业务' },
  ]);
});

it('opens layer "+" menu on business and department with exact allowed kinds, and submits addNode/addTemplateRole', () => {
  const ops: EngineOp[] = [];
  hooks.actions = { engine: (op: EngineOp) => ops.push(op) } as unknown as Actions;

  const w = makeScenarioWorld();
  const sb = sidebarView(w, 'org-ecom');
  const ui = () => <Sidebar shape={sb} current="chat" />;

  // 1. 业务层「＋」菜单：只列「新建部门…」「新建岗位…」，不含「新建业务…」
  let tree = renderTree(ui());
  const bizAddBtn = findAll(tree, (el) => el.type === 'button' && el.props['aria-label'] === '在北美业务中添加')[0]!;
  bizAddBtn.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
  tree = renderTree(ui());

  const bizMenu = findAll(tree, (el) => el.props.role === 'menu' && el.props['aria-label'] === '在北美业务中添加')[0]!;
  const bizMenuItems = findAll(bizMenu, (el) => el.type === 'button' && el.props.role === 'menuitem');
  expect(bizMenuItems.map((el) => textOf(el))).toEqual(['新建部门…', '新建岗位…']);

  // 点「新建部门…」，填名提交，携带 parentNodeId: 'node-biz'
  bizMenuItems[0]!.props.onClick?.();
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '名称')[0]!.props.onChange?.({ target: { value: '增长部' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([
    { kind: 'org.addNode', orgId: 'org-ecom', nodeKind: 'department', name: '增长部', parentNodeId: 'node-biz', kindLabel: '部门' },
  ]);

  // 2. 部门层「＋」菜单：只列「新建岗位…」，弹窗只列 PM / Worker（不含 Leader）
  hooks.slots.clear();
  ops.length = 0;
  tree = renderTree(ui());
  const deptAddBtn = findAll(tree, (el) => el.type === 'button' && el.props['aria-label'] === '在选品部中添加')[0]!;
  deptAddBtn.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
  tree = renderTree(ui());

  const deptMenu = findAll(tree, (el) => el.props.role === 'menu' && el.props['aria-label'] === '在选品部中添加')[0]!;
  const deptMenuItems = findAll(deptMenu, (el) => el.type === 'button' && el.props.role === 'menuitem');
  expect(deptMenuItems.map((el) => textOf(el))).toEqual(['新建岗位…']);

  deptMenuItems[0]!.props.onClick?.();
  tree = renderTree(ui());
  const dialog = findAll(tree, (el) => el.props.role === 'dialog' && el.props['aria-label'] === '新建岗位')[0]!;
  const dialogText = textOf(dialog);
  expect(dialogText).toContain('所在部门：选品部');
  expect(dialogText).toContain('PM');
  expect(dialogText).toContain('Worker');
  expect(dialogText).not.toContain('Leader');

  // 选 Worker 且留空名字：提交时不传 name（让引擎取模板默认名）
  const workerRow = findAll(dialog, (el) => el.type === 'button' && textOf(el) === 'Worker')[0]!;
  workerRow.props.onClick?.();
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([
    { kind: 'org.addTemplateRole', orgId: 'org-ecom', roleKind: 'worker', nodeId: 'node-dept', roleKindLabel: 'Worker' },
  ]);

  // 再开一次选 PM 并填自定义名字「投放主管」
  hooks.slots.clear();
  ops.length = 0;
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'button' && el.props['aria-label'] === '在选品部中添加')[0]!.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'button' && el.props.role === 'menuitem')[0]!.props.onClick?.();
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '岗位名称')[0]!.props.onChange?.({ target: { value: '投放主管' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([
    { kind: 'org.addTemplateRole', orgId: 'org-ecom', roleKind: 'pm', nodeId: 'node-dept', name: '投放主管', roleKindLabel: 'PM' },
  ]);
});

it('empty org sidebar group button opens AddNodeDialog to create the first layer', () => {
  const ops: EngineOp[] = [];
  hooks.actions = { engine: (op: EngineOp) => ops.push(op) } as unknown as Actions;

  const w = makeScenarioWorld({ empty: true });
  const sb = sidebarView(w, 'org-ecom');
  const ui = () => <Sidebar shape={sb} current="chat" />;

  let tree = renderTree(ui());
  const firstBtn = findAll(tree, (el) => el.type === 'button' && textOf(el) === '新建业务…')[0]!;
  firstBtn.props.onClick?.();
  tree = renderTree(ui());

  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '名称')[0]!.props.onChange?.({ target: { value: '第一业务' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([
    { kind: 'org.addNode', orgId: 'org-ecom', nodeKind: 'business', name: '第一业务', kindLabel: '业务' },
  ]);
});

it('falls back to generic AddRoleDialog (org.addRole in current org) when template is uninstalled', () => {
  const ops: EngineOp[] = [];
  hooks.actions = { engine: (op: EngineOp) => ops.push(op) } as unknown as Actions;

  const w = makeScenarioWorld({ uninstalled: true });
  const sb = sidebarView(w, 'org-ecom');
  const ui = () => <Sidebar shape={sb} current="chat" />;

  // 1. 组织上的「＋」菜单：不显示按种类加（无「新建业务…」），只有「新建岗位…」
  let tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'button' && el.props['aria-label'] === '在跨境电商中添加')[0]!.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
  tree = renderTree(ui());
  const orgMenu = findAll(tree, (el) => el.props.role === 'menu' && el.props['aria-label'] === '在跨境电商中添加')[0]!;
  expect(findAll(orgMenu, (el) => el.type === 'button' && el.props.role === 'menuitem').map((el) => textOf(el))).toEqual(['新建岗位…']);

  // 2. 层上的「＋」菜单（即使在非承载范围的部门层上）：不显示按种类加，点「新建岗位…」开通用建岗弹窗并默认落在当前组织与承载范围祖先节点
  hooks.slots.clear();
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'button' && el.props['aria-label'] === '在选品部中添加')[0]!.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
  tree = renderTree(ui());
  const deptMenu = findAll(tree, (el) => el.props.role === 'menu' && el.props['aria-label'] === '在选品部中添加')[0]!;
  const deptItems = findAll(deptMenu, (el) => el.type === 'button' && el.props.role === 'menuitem');
  expect(deptItems.map((el) => textOf(el))).toEqual(['新建岗位…']);

  deptItems[0]!.props.onClick?.();
  tree = renderTree(ui());
  const dialog = findAll(tree, (el) => el.props.role === 'dialog' && el.props['aria-label'] === '新建岗位')[0]!;
  expect(textOf(dialog)).not.toContain('岗位种类');
  expect(textOf(dialog)).toContain('职责');

  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '名称')[0]!.props.onChange?.({ target: { value: '自定义顾问' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '职责')[0]!.props.onChange?.({ target: { value: '专项支持' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([
    { kind: 'org.addRole', orgId: 'org-ecom', nodeId: 'node-biz', name: '自定义顾问', responsibility: '专项支持' },
  ]);
});

it('supports flat-peer template with placedIn:["org"] roles directly under org without nodeId', () => {
  const ops: EngineOp[] = [];
  hooks.actions = { engine: (op: EngineOp) => ops.push(op) } as unknown as Actions;

  const w = makeScenarioWorld({ flat: true });
  const sb = sidebarView(w, 'org-flat');
  const ui = () => <Sidebar shape={sb} current="chat" />;

  let tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'button' && el.props['aria-label'] === '在平级团队中添加')[0]!.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
  tree = renderTree(ui());

  const menu = findAll(tree, (el) => el.props.role === 'menu' && el.props['aria-label'] === '在平级团队中添加')[0]!;
  const items = findAll(menu, (el) => el.type === 'button' && el.props.role === 'menuitem');
  expect(items.map((el) => textOf(el))).toEqual(['新建岗位…']);

  items[0]!.props.onClick?.();
  tree = renderTree(ui());
  const dialog = findAll(tree, (el) => el.props.role === 'dialog' && el.props['aria-label'] === '新建岗位')[0]!;
  expect(textOf(dialog)).toContain('所属组织：平级团队');
  expect(textOf(dialog)).toContain('Peer A');
  expect(textOf(dialog)).toContain('Peer B');

  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });
  expect(ops).toEqual([
    { kind: 'org.addTemplateRole', orgId: 'org-flat', roleKind: 'peer-a', roleKindLabel: 'Peer A' },
  ]);
});

it('generic AddRoleDialog defaults to world scope (empty nodeId) when a layer has no scope-carrying ancestor, rather than borrowing another branch', () => {
  const ops: EngineOp[] = [];
  hooks.actions = { engine: (op: EngineOp) => ops.push(op) } as unknown as Actions;

  const orgs: Org[] = [
    { id: 'org-multi', displayName: '多分支组织', plugin: { id: 'template-removed', version: '0.1.0' }, revision: 1, archived: false },
  ];
  const branchAScope = { scope: 'node' as const, worldId: 'w-d2', scopeId: 'node-biz-a' };
  const objects: OrganizationObject[] = [
    { subject: { kind: 'world', id: 'w-d2' }, version: 1, archived: false, values: { displayName: '我的世界', executionScope: worldScope } },
    { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: worldScope } },
    { subject: { kind: 'org', id: 'org-multi' }, version: 1, archived: false, values: { displayName: '多分支组织', relations: [] } },
    // 分支 A 承载预算和凭据
    { subject: { kind: 'node', id: 'node-biz-a' }, version: 1, archived: false, orgId: 'org-multi', kind: 'branch', carriesBudget: true, carriesCredentials: true, values: { displayName: 'A分支业务', executionScope: branchAScope } },
    // 分支 B 顶层与子层都不承载预算和凭据
    { subject: { kind: 'node', id: 'node-root-b' }, version: 1, archived: false, orgId: 'org-multi', kind: 'group', carriesBudget: false, carriesCredentials: false, values: { displayName: '无预算顶层', executionScope: worldScope } },
    { subject: { kind: 'node', id: 'node-leaf-b' }, version: 1, archived: false, orgId: 'org-multi', parentId: 'node-root-b', kind: 'unit', carriesBudget: false, carriesCredentials: false, values: { displayName: '无预算子层', executionScope: worldScope } },
  ];
  const created: CreatedOrganization = {
    world: worldAddr,
    version: 1,
    roles: [{ address: roleAddr('raw'), displayName: 'RAW' }],
    structure: { orgs, objects },
  };
  const manage = emptyManage();
  manage.templates = [];
  manage.orgCharts = buildSampleOrgCharts(created, new Set());
  const w: World = {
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

  const sb = sidebarView(w, 'org-multi');
  const ui = () => <Sidebar shape={sb} current="chat" />;

  let tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'button' && el.props['aria-label'] === '在无预算子层中添加')[0]!.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
  tree = renderTree(ui());
  const leafMenu = findAll(tree, (el) => el.props.role === 'menu' && el.props['aria-label'] === '在无预算子层中添加')[0]!;
  findAll(leafMenu, (el) => el.type === 'button' && el.props.role === 'menuitem')[0]!.props.onClick?.();
  tree = renderTree(ui());

  const scopeSelect = findAll(tree, (el) => el.type === 'button' && (el.props['aria-label'] ?? '').startsWith('所属范围：'))[0]!;
  expect(scopeSelect.props['aria-label']).toBe('所属范围：世界范围');

  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '名称')[0]!.props.onChange?.({ target: { value: '跨支顾问' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '职责')[0]!.props.onChange?.({ target: { value: '通用支持' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  // 必须省略 nodeId（落世界范围），绝不借用另一分支的 node-biz-a
  expect(ops).toEqual([
    { kind: 'org.addRole', orgId: 'org-multi', name: '跨支顾问', responsibility: '通用支持' },
  ]);
});
