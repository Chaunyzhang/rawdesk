import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Actions } from '../../src/ui/features/desk/actions.js';
import type { EngineOp } from '../../src/ui/features/desk/ops.js';
import type { SettingsView } from '../../src/ui/features/desk/view.js';
import type { TemplateInfo } from '../../src/ui/features/desk/fixtures.js';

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

const { AddRoleDialog, CreateOrgDialog } = await import('../../src/ui/pages/BusinessMenu.js');
const { SpawnDialog } = await import('../../src/ui/pages/RoleMenu.js');
const { Sidebar } = await import('../../src/ui/pages/Sidebar.js');
const { OrgPage } = await import('../../src/ui/pages/OrgPage.js');
const { SettingsDialog } = await import('../../src/ui/pages/SettingsDialog.js');
const { helperRoleCandidates, orgView, sidebarView } = await import('../../src/ui/features/desk/view.js');
const { position } = await import('../../src/ui/features/desk/fixtures.js');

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

it('CreateOrgDialog lists templates, calls refreshTemplates, selects one, fills name, and dispatches org.create', () => {
  const ops: EngineOp[] = [];
  let refreshed = 0;
  let closed = 0;
  hooks.actions = {
    engine: (op: EngineOp) => ops.push(op),
    refreshTemplates: () => {
      refreshed += 1;
    },
  } as unknown as Actions;

  const templates: TemplateInfo[] = [
    {
      id: 'template-company',
      version: '0.1.0',
      name: '公司模板',
      description: '公司结构模板',
      readme: '',
      defaultName: '公司',
      nodeKinds: [{ kind: 'business', displayName: '业务', carriesBudget: true, carriesCredentials: true, parents: ['org'] }],
      roleKinds: [{ kind: 'leader', displayName: 'Leader', responsibility: '负责推进', placedIn: ['business'], terminal: false }],
    },
    {
      id: 'template-lab',
      version: '0.2.0',
      name: '实验室模板',
      description: '科研项目模板',
      readme: '',
      defaultName: '实验室',
      nodeKinds: [],
      roleKinds: [{ kind: 'pi', displayName: '课题负责', responsibility: '主导方向', placedIn: ['org'], terminal: false }],
    },
  ];

  const ui = () => <CreateOrgDialog templates={templates} loaded onClose={() => { closed += 1; }} />;
  let tree = renderTree(ui());
  expect(refreshed).toBe(1);
  expect(textOf(tree)).toContain('公司模板');
  expect(textOf(tree)).toContain('实验室模板');

  // 选中第二个模板
  const labBtn = findAll(tree, (el) => el.type === 'button' && textOf(el).includes('实验室模板'))[0]!;
  labBtn.props.onClick?.();
  tree = renderTree(ui());

  // 填组织名称
  const nameInput = findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '组织名称')[0]!;
  nameInput.props.onChange?.({ target: { value: 'AI 实验室' } });
  tree = renderTree(ui());

  // 提交表单
  const form = findAll(tree, (el) => el.type === 'form')[0]!;
  form.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([{ kind: 'org.create', templateId: 'template-lab', name: 'AI 实验室' }]);
  expect(closed).toBe(1);
});

it('CreateOrgDialog explains empty template state and routes to Settings -> Templates', () => {
  const settingsCalls: (string | undefined)[] = [];
  let closed = 0;
  hooks.actions = {
    refreshTemplates: () => {},
    settings: (s?: string) => settingsCalls.push(s),
  } as unknown as Actions;

  const tree = renderTree(<CreateOrgDialog templates={[]} loaded onClose={() => { closed += 1; }} />);
  const txt = textOf(tree);
  expect(txt).toContain('暂无可用的组织模板');
  expect(txt).toContain('前往模板设置…');

  const gotoBtn = findAll(tree, (el) => el.type === 'button' && textOf(el) === '前往模板设置…')[0]!;
  gotoBtn.props.onClick?.();
  expect(closed).toBe(1);
  expect(settingsCalls).toEqual(['templates']);
});

it('SettingsDialog Templates section confirms uninstall (keeping orgs), restores preinstalled, and installs from picked folder', async () => {
  const ops: EngineOp[] = [];
  hooks.actions = {
    engine: (op: EngineOp) => ops.push(op),
    pickPath: async () => '/Users/demo/custom-template',
    settings: () => {},
  } as unknown as Actions;

  const view: SettingsView = {
    folders: [],
    accounts: [],
    pluginsLoaded: true,
    pluginErrors: [],
    errors: {},
    templates: [
      { id: 'template-company', version: '0.1.0', name: '公司模板', description: '预装公司模板', kind: 'template', source: 'preinstalled', status: 'available' },
      { id: 'template-broken', version: '0.1.0', name: '坏模板', description: '缺依赖', kind: 'template', source: 'user', status: 'unavailable', reason: '缺少 template-runner@2' },
      { id: 'template-old', version: '0.1.0', name: '旧预装模板', description: '已卸', kind: 'template', source: 'preinstalled', status: 'uninstalled' },
    ],
  };

  const ui = () => <SettingsDialog section="templates" view={view} />;
  let tree = renderTree(ui());

  // 1. 点“卸载…”先弹确认框并说明组织保留，确认后发出 plugin.uninstall
  const uninstallBtn = findAll(tree, (el) => el.type === 'button' && textOf(el) === '卸载…')[0]!;
  uninstallBtn.props.onClick?.();
  tree = renderTree(ui());
  const dialogText = textOf(tree);
  expect(dialogText).toContain('卸载「公司模板」？');
  expect(dialogText).toContain('都会保留');
  const form = findAll(tree, (el) => el.type === 'form')[0]!;
  form.props.onSubmit?.({ preventDefault: () => {} });
  tree = renderTree(ui());

  // 2. 点“装回”发出 plugin.restore
  const restoreBtn = findAll(tree, (el) => el.type === 'button' && textOf(el) === '装回')[0]!;
  restoreBtn.props.onClick?.();

  // 3. 点“从文件夹安装…”调 pickPath 并发出 plugin.install
  const installBtn = findAll(tree, (el) => el.type === 'button' && textOf(el) === '从文件夹安装…')[0]!;
  installBtn.props.onClick?.();
  await Promise.resolve();
  await Promise.resolve();

  expect(ops).toEqual([
    { kind: 'plugin.uninstall', id: 'template-company' },
    { kind: 'plugin.restore', id: 'template-old' },
    { kind: 'plugin.install', path: '/Users/demo/custom-template' },
  ]);
});

it('AddRoleDialog defaults to the current organization and its scope-carrying node', () => {
  const ops: EngineOp[] = [];
  hooks.actions = { engine: (op: EngineOp) => ops.push(op) } as unknown as Actions;

  const org = {
    top: [{ id: 'raw', name: 'RAW' }],
    orgs: [
      {
        id: 'org-1',
        kind: 'org' as const,
        name: '跨境电商',
        nodes: [{ id: 'node-1', name: '默认业务', kindLabel: '业务', carriesBudget: true, carriesCredentials: true }],
        roles: [{ id: 'r1', name: 'Leader' }],
      },
    ],
  };

  const ui = () => <AddRoleDialog org={org} orgId="org-1" onClose={() => {}} />;
  let tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '名称')[0]!.props.onChange?.({ target: { value: '运营' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '职责')[0]!.props.onChange?.({ target: { value: '负责投放复盘' } });
  tree = renderTree(ui());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([
    { kind: 'org.addRole', orgId: 'org-1', nodeId: 'node-1', name: '运营', responsibility: '负责投放复盘' },
  ]);
});

it('SpawnDialog defaults to initiator settings.defaultHelperRoleId within own org, scopes candidates to own org + top, and requires explicit pick when unset', () => {
  const ops: EngineOp[] = [];
  hooks.actions = { engine: (op: EngineOp) => ops.push(op) } as unknown as Actions;

  const worldAddr = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'w-1' };
  const roleAddr = (roleId: string) => ({ ...worldAddr, roleId });
  const wScope = { scope: 'world' as const, worldId: 'w-1' };
  const ecomScope = { scope: 'node' as const, worldId: 'w-1', scopeId: 'node-ecom' };
  const mediaScope = { scope: 'node' as const, worldId: 'w-1', scopeId: 'node-media' };

  const world = {
    now: 0,
    organization: {
      worlds: [
        {
          world: worldAddr,
          version: 1,
          roles: [
            { address: roleAddr('raw'), displayName: 'RAW' },
            { address: roleAddr('ecom-leader'), displayName: '跨境 Leader' },
            { address: roleAddr('ecom-pm'), displayName: '跨境 PM' },
            { address: roleAddr('ecom-worker'), displayName: '跨境 Worker' },
            { address: roleAddr('media-leader'), displayName: '内容 Leader' },
            { address: roleAddr('media-worker'), displayName: '内容 Worker' },
          ],
          structure: {
            orgs: [
              { id: 'org-ecom', displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
              { id: 'org-media', displayName: '内容', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false },
            ],
            objects: [
              { subject: { kind: 'world' as const, id: 'w-1' }, version: 1, archived: false, values: { displayName: '我的世界', executionScope: wScope } },
              { subject: { kind: 'node' as const, id: 'node-ecom' }, version: 1, archived: false, orgId: 'org-ecom', kind: 'business', carriesBudget: true, carriesCredentials: true, values: { displayName: '跨境电商', executionScope: ecomScope } },
              { subject: { kind: 'node' as const, id: 'node-media' }, version: 1, archived: false, orgId: 'org-media', kind: 'business', carriesBudget: true, carriesCredentials: true, values: { displayName: '内容', executionScope: mediaScope } },
              { subject: { kind: 'role' as const, id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: wScope } },
              { subject: { kind: 'role' as const, id: 'ecom-leader' }, version: 1, archived: false, orgId: 'org-ecom', values: { displayName: '跨境 Leader', executionScope: ecomScope } },
              {
                subject: { kind: 'role' as const, id: 'ecom-pm' },
                version: 1,
                archived: false,
                orgId: 'org-ecom',
                settings: { defaultHelperRoleId: 'ecom-worker' },
                values: { displayName: '跨境 PM', executionScope: ecomScope },
              },
              { subject: { kind: 'role' as const, id: 'ecom-worker' }, version: 1, archived: false, orgId: 'org-ecom', values: { displayName: '跨境 Worker', executionScope: ecomScope } },
              { subject: { kind: 'role' as const, id: 'media-leader' }, version: 1, archived: false, orgId: 'org-media', values: { displayName: '内容 Leader', executionScope: mediaScope } },
              { subject: { kind: 'role' as const, id: 'media-worker' }, version: 1, archived: false, orgId: 'org-media', values: { displayName: '内容 Worker', executionScope: mediaScope } },
            ],
          },
        },
      ],
    },
    occupancy: new Map(),
    workers: {
      position: position('w'),
      workers: [
        {
          displayName: '临时帮手',
          conversationId: 'owner/tmp-1',
          occupancy: { role: roleAddr('tmp-1'), commitSequence: 1, occupancyGeneration: 0, paused: false },
          worker: { role: roleAddr('tmp-1'), initiatorRole: roleAddr('ecom-pm'), commandId: 's1', baseRoleId: 'ecom-worker', archived: false, version: 1, worldId: 'w-1', scope: 'node' as const, scopeId: 'node-ecom' },
        },
      ],
    },
    inbox: { items: [], position: position('in') },
    approvals: new Map(),
    chat: {
      roleId: 'ecom-pm',
      conversation: { messages: [], deliveries: [], position: position('c') },
      deliveries: { messages: [], corrections: [], processed: [], position: position('d') },
      rounds: { rounds: [], position: position('r') },
    },
    rules: { version: 1, rules: [] },
    grants: { grants: [], position: position('g') },
    org: { groups: [], workers: 0 },
  };

  // 1. sidebarView / orgView 读到 PM 的 defaultHelperRoleId，且临时 Worker 顺着正式岗位也继承该值
  const sb = sidebarView(world, 'org-ecom');
  const ov = orgView(world);
  const ecomOrg = sb.orgs.find((o) => o.id === 'org-ecom')!;
  const pmRow = ecomOrg.roles.find((r) => r.id === 'ecom-pm')!;
  expect(pmRow.defaultHelperRoleId).toBe('ecom-worker');
  expect(ecomOrg.workers[0]?.defaultHelperRoleId).toBe('ecom-worker');

  // 2. 共用候选函数 helperRoleCandidates 在侧栏、架构页视图下都只含本组织岗位 + 世界直属，世界直属只含世界直属
  const candidates = helperRoleCandidates(sb, 'org-ecom');
  expect(candidates.map((c) => c.id)).toEqual(['ecom-leader', 'ecom-pm', 'ecom-worker', 'raw']);
  expect(helperRoleCandidates(ov, 'org-ecom').map((c) => c.id)).toEqual(['ecom-leader', 'ecom-pm', 'ecom-worker', 'raw']);
  expect(helperRoleCandidates(sb).map((c) => c.id)).toEqual(['raw']);
  expect(candidates.some((c) => c.id.startsWith('media-'))).toBe(false);

  // 3. 真实渲染侧栏与架构页，从 PM 菜单打开「派出临时 Worker…」，断言参照岗位下拉选项与默认底板
  const openSpawnAndReadOptions = (renderPage: () => ReactElement, roleIndex = 0) => {
    hooks.slots.clear();
    let page = renderTree(renderPage());
    const menuBtns = findAll(page, (el) => el.type === 'button' && el.props['aria-label'] === '跨境 PM的菜单');
    menuBtns[roleIndex]!.props.onClick?.({ stopPropagation: () => {}, currentTarget: fakeElement });
    page = renderTree(renderPage());
    const spawnItem = findAll(page, (el) => el.type === 'button' && el.props.role === 'menuitem' && textOf(el).includes('派出临时 Worker'))[0]!;
    spawnItem.props.onClick?.();
    page = renderTree(renderPage());
    const selectBtn = findAll(page, (el) => el.type === 'button' && (el.props['aria-label'] ?? '').startsWith('参照岗位：'))[0]!;
    const defaultLabel = selectBtn.props['aria-label'];
    selectBtn.props.onClick?.();
    page = renderTree(renderPage());
    const selectMenu = findAll(page, (el) => el.props.role === 'menu' && el.props['aria-label'] === '参照岗位')[0]!;
    const optionLabels = findAll(selectMenu, (el) => el.type === 'button' && (el.props.role === 'menuitemradio' || el.props.role === 'menuitem')).map((el) => textOf(el));
    return { defaultLabel, optionLabels };
  };

  const sidebarSpawn = openSpawnAndReadOptions(() => <Sidebar shape={sb} current="chat" />);
  expect(sidebarSpawn.defaultLabel).toBe('参照岗位：跨境 Worker');
  expect(sidebarSpawn.optionLabels).toEqual(['跨境 Leader', '跨境 PM', '跨境 Worker', 'RAW']);

  // 架构页同时渲染侧栏和组织图，取最后一个（组织图内卡片上的 PM 菜单）
  const orgPageSpawn = openSpawnAndReadOptions(() => <OrgPage sidebar={sb} org={{ groups: [], workers: 0 }} view={ov} />, 1);
  expect(orgPageSpawn.defaultLabel).toBe('参照岗位：跨境 Worker');
  expect(orgPageSpawn.optionLabels).toEqual(['跨境 Leader', '跨境 PM', '跨境 Worker', 'RAW']);

  // 4. 提交 SpawnDialog：默认选中本组织的 ecom-worker（不是 candidates.at(-1) 的 raw，也不是另一组织的 media-worker）
  hooks.slots.clear();
  const pmUi = () => (
    <SpawnDialog
      target={{ id: pmRow.id, name: pmRow.name, paused: false, ...(pmRow.defaultHelperRoleId ? { defaultHelperRoleId: pmRow.defaultHelperRoleId } : {}) }}
      templates={candidates}
      onClose={() => {}}
    />
  );
  let tree = renderTree(pmUi());
  findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '名称')[0]!.props.onChange?.({ target: { value: '调研帮手' } });
  tree = renderTree(pmUi());
  findAll(tree, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });

  expect(ops).toEqual([
    { kind: 'worker.spawn', parentRoleId: 'ecom-pm', displayName: '调研帮手', baseRoleId: 'ecom-worker' },
  ]);

  // 5. 没有 defaultHelperRoleId 时不预选，直接提交应被 errors.pick 拦住
  hooks.slots.clear();
  ops.length = 0;
  const leaderUi = () => (
    <SpawnDialog
      target={{ id: 'ecom-leader', name: '跨境 Leader', paused: false }}
      templates={candidates}
      onClose={() => {}}
    />
  );
  let tree2 = renderTree(leaderUi());
  findAll(tree2, (el) => el.type === 'input' && el.props['aria-label'] === '名称')[0]!.props.onChange?.({ target: { value: '未选底板' } });
  tree2 = renderTree(leaderUi());
  findAll(tree2, (el) => el.type === 'form')[0]!.props.onSubmit?.({ preventDefault: () => {} });
  tree2 = renderTree(leaderUi());
  expect(ops).toEqual([]);
  expect(textOf(tree2)).toContain('请选择参照岗位');
});
