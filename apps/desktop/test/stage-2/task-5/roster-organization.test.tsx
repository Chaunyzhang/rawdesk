import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import type {
  CreatedOrganization, OrganizationObject, Receipt, RegisteredWorkspaceRoot, RoleSummary, WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { InstalledSkillVersion, RevisionSummary, SharedSkill as WireSharedSkill } from '@rawdesk/contracts/organization';
import type { InstalledSkill, OrganizationAction, OrganizationApi, Revision, SharedSkill } from '../../../src/renderer/Roster.js';

// The desktop tests run without a DOM. Each component instance keeps its hooks by its place in the tree,
// and an effect runs after the render whenever its dependencies change, as React does after a commit.
const hooks = vi.hoisted(() => ({
  slots: new Map<string, unknown[]>(), current: [] as unknown[], index: 0, effects: [] as (() => void)[],
}));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  const slot = <T,>(create: () => T): [T, number] => {
    const at = hooks.index++;
    if (!(at in hooks.current)) hooks.current[at] = create();
    return [hooks.current[at] as T, at];
  };
  return {
    ...actual,
    useRef: (initial: unknown) => slot(() => ({ current: initial }))[0],
    useState: (initial: unknown) => {
      const [state] = slot(() => ({ value: typeof initial === 'function' ? (initial as () => unknown)() : initial }));
      const box = state as { value: unknown };
      return [box.value, (next: unknown) => {
        box.value = typeof next === 'function' ? (next as (value: unknown) => unknown)(box.value) : next;
      }];
    },
    useEffect: (run: () => void, deps: unknown[]) => {
      const at = hooks.index++;
      const previous = hooks.current[at] as { deps: unknown[] } | undefined;
      if (!previous || deps.some((dep, index) => dep !== previous.deps[index])) {
        hooks.current[at] = { deps };
        hooks.effects.push(run);
      }
    },
  };
});

const { Roster } = await import('../../../src/renderer/Roster.js');

type Props = { children?: ReactNode; onClick?: () => void; onChange?: (event: { target: { value: string } }) => void;
  disabled?: boolean; value?: string; 'aria-label'?: string };

// Calls each function component with its own hook slots and returns the tree of host elements.
function expand(node: ReactNode, path: string): ReactNode {
  if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}/${isValidElement(child) && child.key !== null ? child.key : index}`));
  if (!isValidElement<Props>(node)) return node;
  if (typeof node.type === 'function') {
    const id = `${path}<${node.type.name}:${node.key ?? ''}>`;
    if (!hooks.slots.has(id)) hooks.slots.set(id, []);
    const [saved, savedIndex] = [hooks.current, hooks.index];
    hooks.current = hooks.slots.get(id)!;
    hooks.index = 0;
    const output = (node.type as (props: unknown) => ReactNode)(node.props);
    [hooks.current, hooks.index] = [saved, savedIndex];
    return expand(output, id);
  }
  const children = expand(node.props.children, `${path}/${typeof node.type === 'string' ? node.type : 'f'}`);
  return { ...node, props: { ...node.props, children } } as ReactElement;
}

function render(props: Parameters<typeof Roster>[0]): ReactNode {
  hooks.effects = [];
  const tree = expand(<Roster {...props} />, 'root');
  for (const effect of hooks.effects) effect();
  return tree;
}

const textOf = (node: ReactNode): string => Array.isArray(node) ? node.map(textOf).join('')
  : isValidElement<Props>(node) ? textOf(node.props.children) : node === null || node === undefined || typeof node === 'boolean' ? '' : String(node);

function elements(node: ReactNode, type: string): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(child => elements(child, type));
  if (!isValidElement<Props>(node)) return [];
  const inner = elements(node.props.children, type);
  return node.type === type ? [node, ...inner] : inner;
}

const buttons = (tree: ReactNode, label: string) => elements(tree, 'button').filter(button => textOf(button.props.children) === label);
const field = (tree: ReactNode, label: string) => [...elements(tree, 'input'), ...elements(tree, 'textarea'), ...elements(tree, 'select')]
  .filter(element => element.props['aria-label'] === label);
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const company = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const ref = (rootId: string): WorkspaceRef => ({ ownerDeviceId: 'mac-1', rootId, relativePath: '.' });
const folder = (rootId: string): RegisteredWorkspaceRoot => ({ ownerDeviceId: 'mac-1', rootId, localPath: `/Users/owner/${rootId}` });
const business = (businessId: string) => ({ scope: 'node' as const, worldId: 'company-1', scopeId: businessId });
const object = (kind: 'world' | 'node' | 'role', id: string, version: number, values: OrganizationObject['values'],
  settings?: Pick<OrganizationObject, 'settings' | 'settingsVersion'>): OrganizationObject =>
  ({ subject: { kind, id }, version, archived: false, values, ...settings });

const objects = [
  object('world', 'company-1', 3, { displayName: '公司', office: ref('office') }),
  object('node', 'biz-a', 4, {
    displayName: '业务A', executionScope: business('a'),
    roots: { preferredRoot: ref('a1'), roots: [{ kind: 'folder', workspace: ref('a1') }] },
  }),
  object('node', 'biz-b', 2, {
    displayName: '业务B', executionScope: business('b'),
    roots: { preferredRoot: ref('b1'), roots: [{ kind: 'folder', workspace: ref('b1') }] },
  }),
  object('role', 'ceo', 5, { displayName: 'CEO', executionScope: { scope: 'world', worldId: 'company-1' } }),
  object('role', 'pm-a', 7, {
    displayName: 'PM', executionScope: business('a'),
    relations: [{ relationId: 'r1', kind: 'reportsTo', from: { kind: 'role', id: 'pm-a' }, to: { kind: 'role', id: 'ceo' } }],
  }, { settingsVersion: 6, settings: { soul: '旧人设', skills: [{ packageId: 'review', version: '1.0.0' }] } }),
  object('role', 'pm-b', 2, { displayName: 'PM', executionScope: business('b') }),
];
const role = (roleId: string, displayName: string): RoleSummary => ({ address: { ...company, roleId }, displayName });
const roles = [role('ceo', 'CEO'), role('pm-a', 'PM'), role('pm-b', 'PM')];
const organization: CreatedOrganization = { world: company, roles, workspace: ref('a1'), version: 9, structure: { objects } };

type Sent = OrganizationAction & { commandId: string };
function fakeApi(answers: { receipts?: Receipt<Record<string, unknown>>[]; folders?: (RegisteredWorkspaceRoot | undefined)[] } = {}) {
  const sent: Sent[] = [];
  const queries: unknown[] = [];
  const revision = (request: Sent): Revision => ({
    subject: 'subject' in request.params ? request.params.subject : { kind: 'role', id: 'new' }, version: 99, changedFields: ['x'],
    itemId: 'item-1', author: { ...company, kind: 'owner', subjectId: 'owner' },
  });
  const api: OrganizationApi = {
    async command(request) {
      sent.push(request);
      const answer = answers.receipts?.shift();
      return answer ? { ...answer, commandId: request.commandId }
        : { commandId: request.commandId, status: 'applied', commitSequence: 1, result: revision(request) };
    },
    async query(request) {
      queries.push(request);
      const cursor = request.params.cursor;
      return {
        ok: true,
        value: {
          revisions: (cursor ? [5] : [7, 6]).map(version => ({
            subject: request.params.subject, version, changedFields: ['settings'], itemId: `item-${version}`,
            author: { ...company, kind: 'owner' as const, subjectId: 'owner' },
          })),
          position: { snapshotId: 's', target: company, filter: {}, watermark: 1, connectionGeneration: 1, complete: !!cursor, ...(cursor ? {} : { nextCursor: 'c2' }) },
        },
      };
    },
    chooseFolder: async () => ({ ok: true, value: answers.folders?.shift() }),
    folders: async () => ['office', 'a1', 'b1'].map(folder),
  };
  return { api, sent, queries };
}

const withObject = (org: CreatedOrganization, replaced: OrganizationObject): CreatedOrganization => ({
  ...org, version: org.version + 1, structure: { objects: org.structure!.objects.map(entry =>
    entry.subject.kind === replaced.subject.kind && entry.subject.id === replaced.subject.id ? replaced : entry) },
});

let changed = 0;
const props = (api: OrganizationApi, org: CreatedOrganization = organization, onSelect: (roleId: string) => void = () => {}) =>
  ({ roles: org.roles, locale: 'zh' as const, onSelect, organization: { api, company: org, onChanged: () => { changed += 1; } } });

beforeEach(() => {
  hooks.slots = new Map();
  changed = 0;
});

it('keeps the form results in step with the organization contract', () => {
  expectTypeOf<RevisionSummary>().toExtend<Revision>();
  expectTypeOf<InstalledSkillVersion>().toExtend<InstalledSkill>();
  expectTypeOf<WireSharedSkill>().toExtend<SharedSkill>();
});

it('tells same-name roles apart by scope and changes the one chosen at its own version', async () => {
  const { api, sent } = fakeApi();
  const selected: string[] = [];
  let tree = render(props(api, organization, roleId => selected.push(roleId)));
  expect(textOf(tree)).toContain('PM · 业务A');
  expect(textOf(tree)).toContain('PM · 业务B');
  buttons(tree, 'PM · 业务B')[0]!.props.onClick!();
  expect(selected).toEqual(['pm-b']);

  // The settings buttons follow the roster: CEO, PM of A, PM of B.
  buttons(tree, '设定')[2]!.props.onClick!();
  tree = render(props(api));
  // Only business B's folders are offered as pm-b's default root.
  const defaultRoot = field(tree, '默认工作目录')[0]!;
  expect(elements(defaultRoot, 'option').map(option => option.props.value)).toEqual(['', JSON.stringify(['mac-1', 'b1', '.'])]);
  field(tree, '职责')[0]!.props.onChange!({ target: { value: '盯 B 的交付' } });
  tree = render(props(api));
  field(tree, '默认工作目录')[0]!.props.onChange!({ target: { value: JSON.stringify(['mac-1', 'b1', '.']) } });
  tree = render(props(api));
  buttons(tree, '保存组织')[0]!.props.onClick!();
  await flush();
  expect(sent).toEqual([{
    method: 'organization.update', target: company, expectedVersion: 2, commandId: expect.any(String),
    params: { subject: { kind: 'role', id: 'pm-b' }, changes: { responsibility: '盯 B 的交付', defaultRoot: ref('b1') } },
  }]);
  expect(changed).toBe(1);
});

it('registers two folders and a repository on one business, and the office on the company', async () => {
  const { api, sent } = fakeApi({ folders: [folder('a2'), folder('repo'), folder('office-2')] });
  let tree = render(props(api));
  const [addA] = buttons(tree, '加文件夹');
  addA!.props.onClick!();
  await flush();
  // The engine committed version 5 of business A with both folders; the desk reads it again.
  const first = sent[0]!.params as { changes: OrganizationObject['values'] };
  const next = withObject(organization, { ...objects[1]!, version: 5, values: { ...objects[1]!.values, ...first.changes } });
  tree = render(props(api, next));
  buttons(tree, '加仓库')[0]!.props.onClick!();
  await flush();
  tree = render(props(api, next));
  buttons(tree, '选办公室文件夹')[0]!.props.onClick!();
  await flush();
  expect(sent.map(({ commandId: _, ...action }) => action)).toEqual([
    {
      method: 'organization.update', target: company, expectedVersion: 4, params: {
        subject: { kind: 'node', id: 'biz-a' },
        changes: { roots: { preferredRoot: ref('a1'), roots: [{ kind: 'folder', workspace: ref('a1') }, { kind: 'folder', workspace: ref('a2') }] } },
      },
    },
    {
      method: 'organization.update', target: company, expectedVersion: 5, params: {
        subject: { kind: 'node', id: 'biz-a' },
        changes: { roots: { preferredRoot: ref('a1'), roots: [
          { kind: 'folder', workspace: ref('a1') }, { kind: 'folder', workspace: ref('a2') }, { kind: 'repository', workspace: ref('repo') },
        ] } },
      },
    },
    {
      method: 'organization.update', target: company, expectedVersion: 3,
      params: { subject: { kind: 'world', id: 'company-1' }, changes: { office: ref('office-2') } },
    },
  ]);
  // Business B keeps its own folder, shown by its local path.
  expect(textOf(render(props(api, next)))).toContain('文件夹 /Users/owner/b1 · 首选');
});

it('sends nothing when the owner cancels the folder picker, and shows a picker failure', async () => {
  const { api, sent } = fakeApi({ folders: [undefined, undefined] });
  let tree = render(props(api));
  buttons(tree, '加文件夹')[0]!.props.onClick!();
  await flush();
  tree = render(props(api));
  buttons(tree, '安装 Skill（选包文件夹）')[0]!.props.onClick!();
  await flush();
  expect(sent).toEqual([]);

  const failing: OrganizationApi = {
    ...api, chooseFolder: async () => ({ ok: false, error: { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'desktop.shell', correlationId: 'c' } }),
  };
  hooks.slots = new Map();
  tree = render(props(failing));
  buttons(tree, '加文件夹')[0]!.props.onClick!();
  await flush();
  expect(sent).toEqual([]);
  expect(textOf(render(props(failing)))).toContain('连不上后台，这次操作没有执行');
});

it('reads an older single-root company as it is', async () => {
  const { api, sent } = fakeApi({ folders: [folder('a2')] });
  // An older service returns no structure: the roster stays, with the one workspace and no change forms.
  const old: CreatedOrganization = { world: company, roles: [role('ceo', 'CEO')], workspace: ref('a1'), version: 1 };
  render(props(api, old));
  await flush();
  let tree = render(props(api, old));
  expect(buttons(tree, '设定')).toEqual([]);
  expect(buttons(tree, '加文件夹')).toEqual([]);
  expect(textOf(tree)).toContain('工作目录 /Users/owner/a1');
  expect(textOf(tree)).toContain('后台没有返回组织版本');

  // Its one business has no roots yet: the registered workspace stays first and preferred.
  hooks.slots = new Map();
  const single: CreatedOrganization = {
    ...old, structure: { objects: [object('node', 'business', 1, { displayName: '业务', executionScope: business('business') })] },
  };
  render(props(api, single));
  await flush();
  tree = render(props(api, single));
  expect(textOf(tree)).toContain('文件夹 /Users/owner/a1 · 首选');
  buttons(tree, '加文件夹')[0]!.props.onClick!();
  await flush();
  expect(sent[0]!.params).toEqual({
    subject: { kind: 'node', id: 'business' },
    changes: { roots: { preferredRoot: ref('a1'), roots: [{ kind: 'folder', workspace: ref('a1') }, { kind: 'folder', workspace: ref('a2') }] } },
  });
});

it('restores a chosen revision as a new version of the current object', async () => {
  const { api, sent, queries } = fakeApi();
  let tree = render(props(api));
  buttons(tree, '设定')[1]!.props.onClick!();
  tree = render(props(api));
  expect(textOf(tree)).toContain('设定版本 6 · 已提交，生效待证');
  buttons(tree, '历史版本')[0]!.props.onClick!();
  await flush();
  tree = render(props(api));
  buttons(tree, '更早的版本')[0]!.props.onClick!();
  await flush();
  tree = render(props(api));
  expect(queries).toEqual([
    { method: 'revisions.list', target: company, params: { subject: { kind: 'role', id: 'pm-a' } } },
    { method: 'revisions.list', target: company, params: { subject: { kind: 'role', id: 'pm-a' }, cursor: 'c2' } },
  ]);
  // Rows for versions 7 (current), 6 and 5. The current version cannot be restored onto itself.
  const objectRestores = buttons(tree, '回退组织到此版');
  const settingsRestores = buttons(tree, '回退设定到此版');
  expect(objectRestores.map(button => !!button.props.disabled)).toEqual([true, false, false]);
  objectRestores[2]!.props.onClick!();
  await flush();
  settingsRestores[1]!.props.onClick!();
  await flush();
  expect(sent.map(({ commandId: _, ...action }) => action)).toEqual([
    { method: 'organization.update', target: company, expectedVersion: 7, params: { subject: { kind: 'role', id: 'pm-a' }, restoreVersion: 5 } },
    { method: 'organization.reviseSettings', target: company, expectedVersion: 7, params: { subject: { kind: 'role', id: 'pm-a' }, restoreVersion: 6 } },
  ]);
});

it('installs, selects and shares an exact Skill version, and shows persona settings as committed but not yet in effect', async () => {
  const installed: InstalledSkillVersion = {
    packageId: 'review', version: '2.0.0', digest: 'ab'.repeat(32), name: '代码审查', purpose: '审 PR',
    installedPath: '/inst/skills/review/2.0.0', source: ref('pkg'), roleIds: [],
  };
  const shared: WireSharedSkill = { skill: { packageId: 'review', version: '2.0.0' }, digest: 'ab'.repeat(32), destination: ref('office') };
  const settings: RevisionSummary = {
    subject: { kind: 'role', id: 'pm-a' }, version: 8, previousVersion: 7, changedFields: ['settings.soul', 'settings.skills'],
    itemId: 'item-8', author: { ...company, kind: 'owner', subjectId: 'owner' },
  };
  const { api, sent } = fakeApi({
    folders: [folder('pkg'), folder('office')],
    receipts: [
      { commandId: '', status: 'applied', commitSequence: 2, result: installed },
      { commandId: '', status: 'applied', commitSequence: 3, result: settings },
      { commandId: '', status: 'applied', commitSequence: 4, result: shared },
    ],
  });
  let tree = render(props(api));
  buttons(tree, '安装 Skill（选包文件夹）')[0]!.props.onClick!();
  await flush();
  tree = render(props(api));
  expect(textOf(tree)).toContain(`已生效 · 代码审查 review@2.0.0 · 摘要 ${'ab'.repeat(6)} · /inst/skills/review/2.0.0`);

  buttons(tree, '设定')[1]!.props.onClick!();
  tree = render(props(api));
  const offered = elements(field(tree, '加 Skill')[0]!, 'option').map(option => option.props.value);
  expect(offered).toEqual(['', 'review@2.0.0', 'review@1.0.0']);
  field(tree, '加 Skill')[0]!.props.onChange!({ target: { value: 'review@2.0.0' } });
  tree = render(props(api));
  buttons(tree, '加 Skill')[0]!.props.onClick!();
  tree = render(props(api));
  field(tree, '人设（SOUL.md）')[0]!.props.onChange!({ target: { value: '新人设' } });
  tree = render(props(api));
  buttons(tree, '保存设定')[0]!.props.onClick!();
  await flush();
  tree = render(props(api));
  expect(textOf(tree)).toContain('pm-a 设定版本 8 · 已提交，生效待证 · 事项 item-8');
  expect(textOf(tree)).not.toContain('已生效 · pm-a');

  buttons(tree, '用这个')[0]!.props.onClick!();
  tree = render(props(api));
  buttons(tree, '分享（选分享位置）')[0]!.props.onClick!();
  await flush();
  tree = render(props(api));
  expect(textOf(tree)).toContain('review@2.0.0 已分享到 /Users/owner/office');
  expect(sent.map(({ commandId: _, ...action }) => action)).toEqual([
    { method: 'extensions.installSkill', target: company, params: { source: ref('pkg') } },
    {
      method: 'organization.reviseSettings', target: company, expectedVersion: 7, params: {
        subject: { kind: 'role', id: 'pm-a' },
        settings: { soul: '新人设', skills: [{ packageId: 'review', version: '1.0.0' }, { packageId: 'review', version: '2.0.0' }] },
      },
    },
    { method: 'extensions.shareSkill', target: company, params: { skill: { packageId: 'review', version: '2.0.0' }, destination: ref('office') } },
  ]);
});

it('keeps the engine error and the original command id until the same change commits', async () => {
  const conflict = { code: 'WRITE_CONFLICT' as const, retry: 'reconcileFirst' as const, location: 'organization', correlationId: 'c-1' };
  const { api, sent } = fakeApi({
    receipts: [
      { commandId: '', status: 'failed', error: conflict },
      { commandId: '', status: 'needsReconciliation', error: { ...conflict, code: 'EFFECT_UNKNOWN', retry: 'sameCommand' } },
    ],
  });
  let tree = render(props(api));
  buttons(tree, '设定')[0]!.props.onClick!();
  tree = render(props(api));
  field(tree, '职责')[0]!.props.onChange!({ target: { value: '管全局' } });
  tree = render(props(api));
  buttons(tree, '保存组织')[0]!.props.onClick!();
  await flush();
  tree = render(props(api));
  const first = sent[0]!.commandId;
  expect(textOf(tree)).toContain(`未提交：提交冲突：内容已被改过，请看最新状态后再发。先核对结果 · 操作号 ${sent[0]!.commandId}`);
  buttons(tree, '保存组织')[0]!.props.onClick!();
  await flush();
  tree = render(props(api));
  expect(textOf(tree)).toContain('待核对');
  buttons(tree, '保存组织')[0]!.props.onClick!();
  await flush();
  // The same change resent twice under its first id; it committed on the third send.
  expect(sent.map(request => request.commandId)).toEqual([first, first, first]);
  expect(changed).toBe(1);
  tree = render(props(api));
  buttons(tree, '撤岗')[0]!.props.onClick!();
  await flush();
  expect(sent[3]).toMatchObject({ method: 'organization.archive', expectedVersion: 5, params: { subject: { kind: 'role', id: 'ceo' } } });
  expect(sent[3]!.commandId).not.toBe(first);
});

// Second round (Neon review 1, 3, 4, 5, 2, 7).

it('edits and restores business rules on the business itself', async () => {
  const { api, sent } = fakeApi();
  const rules = withObject(organization, { ...objects[1]!, settingsVersion: 4, settings: { businessRules: '先写测试' } });
  let tree = render(props(api, rules));
  expect(textOf(tree)).toContain('设定版本 4 · 已提交，生效待证');
  expect(buttons(tree, '保存业务规则')[0]!.props.disabled).toBe(true);
  field(tree, '业务规则 biz-a')[0]!.props.onChange!({ target: { value: '先写测试，再合并' } });
  tree = render(props(api, rules));
  buttons(tree, '保存业务规则')[0]!.props.onClick!();
  await flush();
  // The business's history offers its settings revisions as well.
  tree = render(props(api, rules));
  const histories = buttons(tree, '历史版本');
  histories[1]!.props.onClick!();
  await flush();
  tree = render(props(api, rules));
  buttons(tree, '回退设定到此版')[1]!.props.onClick!();
  await flush();
  expect(sent.map(({ commandId: _, ...action }) => action)).toEqual([
    {
      method: 'organization.reviseSettings', target: company, expectedVersion: 4,
      params: { subject: { kind: 'node', id: 'biz-a' }, settings: { businessRules: '先写测试，再合并' } },
    },
    { method: 'organization.reviseSettings', target: company, expectedVersion: 4, params: { subject: { kind: 'node', id: 'biz-a' }, restoreVersion: 6 } },
  ]);
  expect(textOf(render(props(api, rules)))).toContain('设定版本 99 · 已提交，生效待证');
});

it('holds one lock from opening the folder picker until its command answers', async () => {
  const { api, sent } = fakeApi();
  let answer: (folder: RegisteredWorkspaceRoot | undefined) => void = () => {};
  let pickers = 0;
  const slow: OrganizationApi = {
    ...api,
    chooseFolder: () => {
      pickers += 1;
      return new Promise(resolve => { answer = folder => resolve({ ok: true, value: folder }); });
    },
  };
  let tree = render(props(slow));
  buttons(tree, '加文件夹')[0]!.props.onClick!();
  await flush();
  tree = render(props(slow));
  // While the picker is open every command and picker button is disabled, and a click that slips through does nothing.
  expect(buttons(tree, '加文件夹').every(button => button.props.disabled)).toBe(true);
  expect(buttons(tree, '安装 Skill（选包文件夹）')[0]!.props.disabled).toBe(true);
  buttons(tree, '加文件夹')[1]!.props.onClick!();
  buttons(tree, '设定')[0]!.props.onClick!();
  tree = render(props(slow));
  field(tree, '职责')[0]!.props.onChange!({ target: { value: '管全局' } });
  tree = render(props(slow));
  buttons(tree, '保存组织')[0]!.props.onClick!();
  await flush();
  expect(pickers).toBe(1);
  expect(sent).toEqual([]);
  answer(folder('a2'));
  await flush();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ method: 'organization.update', expectedVersion: 4, params: { subject: { kind: 'node', id: 'biz-a' } } });
  tree = render(props(slow));
  expect(buttons(tree, '加文件夹').some(button => button.props.disabled)).toBe(false);
});

it('matches a saved default root whatever its field order, and can go back to the scope default before saving', async () => {
  const { api, sent } = fakeApi();
  // Stored with the fields in alphabetical order, as canonical JSON and the database give them back.
  const stored = { ownerDeviceId: 'mac-1', relativePath: '.', rootId: 'a1' } as WorkspaceRef;
  const saved = withObject(organization, { ...objects[4]!, values: { ...objects[4]!.values, defaultRoot: stored } });
  let tree = render(props(api, saved));
  buttons(tree, '设定')[1]!.props.onClick!();
  tree = render(props(api, saved));
  let select = field(tree, '默认工作目录')[0]!;
  // No scope default is offered once a default is saved: the contract cannot clear it.
  expect(elements(select, 'option').map(option => option.props.value)).toEqual([JSON.stringify(['mac-1', 'a1', '.'])]);
  expect(select.props.value).toBe(JSON.stringify(['mac-1', 'a1', '.']));
  expect(buttons(tree, '保存组织')[0]!.props.disabled).toBe(true);

  hooks.slots = new Map();
  tree = render(props(api));
  buttons(tree, '设定')[2]!.props.onClick!();
  tree = render(props(api));
  field(tree, '默认工作目录')[0]!.props.onChange!({ target: { value: JSON.stringify(['mac-1', 'b1', '.']) } });
  tree = render(props(api));
  expect(field(tree, '默认工作目录')[0]!.props.value).toBe(JSON.stringify(['mac-1', 'b1', '.']));
  expect(buttons(tree, '保存组织')[0]!.props.disabled).toBe(false);
  field(tree, '默认工作目录')[0]!.props.onChange!({ target: { value: '' } });
  tree = render(props(api));
  select = field(tree, '默认工作目录')[0]!;
  expect(select.props.value).toBe('');
  expect(buttons(tree, '保存组织')[0]!.props.disabled).toBe(true);
  expect(sent).toEqual([]);
});

it('treats departments inside a business as part of it, not as another business', async () => {
  const { api, sent } = fakeApi({ folders: [folder('a2')] });
  // A department of business A, listed before the business and without roots of its own.
  const department = object('node', 'dept-a1', 1, { displayName: '研发部', executionScope: business('a') });
  const archived = { ...object('node', 'c', 1, { displayName: '业务C', executionScope: business('c') }), archived: true };
  const org: CreatedOrganization = { ...organization, structure: { objects: [department, ...objects, archived] } };
  let tree = render(props(api, org));
  expect(textOf(tree)).toContain('PM · 业务A');
  expect(textOf(tree)).not.toContain('研发部');
  // Business A, B and the archived C: one roots editor each, none for the department.
  expect(buttons(tree, '加文件夹')).toHaveLength(3);
  expect(elements(field(tree, '作用域')[0]!, 'option').map(option => option.props.value)).toEqual(['', 'a', 'b']);
  buttons(tree, '设定')[1]!.props.onClick!();
  tree = render(props(api, org));
  expect(elements(field(tree, '默认工作目录')[0]!, 'option').map(option => option.props.value))
    .toEqual(['', JSON.stringify(['mac-1', 'a1', '.'])]);
  buttons(tree, '加文件夹')[0]!.props.onClick!();
  await flush();
  expect(sent[0]!.params).toMatchObject({ subject: { kind: 'node', id: 'biz-a' } });

  // A single-root company with one business and a department still falls back to the company workspace.
  hooks.slots = new Map();
  const single: CreatedOrganization = {
    world: company, roles: [], workspace: ref('a1'), version: 1, structure: { objects: [
      object('node', 'business', 1, { displayName: '业务', executionScope: business('business') }),
      object('node', 'dept', 1, { displayName: '部门', executionScope: business('business') }),
    ] },
  };
  render(props(api, single));
  await flush();
  tree = render(props(api, single));
  expect(textOf(tree)).toContain('文件夹 /Users/owner/a1 · 首选');
  expect(buttons(tree, '加文件夹')).toHaveLength(1);
});

it('adds, selects and removes named configurations, edits relations, prefers a root, creates a role and updates a Skill', async () => {
  const { api, sent } = fakeApi({ folders: [folder('pkg-2')] });
  const twoRoots = withObject(organization, { ...objects[1]!, values: { ...objects[1]!.values, roots: {
    preferredRoot: ref('a1'), roots: [{ kind: 'folder', workspace: ref('a1') }, { kind: 'repository', workspace: ref('repo') }],
  } } });
  let tree = render(props(api, twoRoots));
  buttons(tree, '设定')[1]!.props.onClick!();
  tree = render(props(api, twoRoots));
  const type = (label: string, value: string) => {
    field(tree, label)[0]!.props.onChange!({ target: { value } });
    tree = render(props(api, twoRoots));
  };
  // A configuration holds a name and a role description; the Agent and model are chosen with occupancy.selectAgent.
  for (const [name, description] of [['日常', '日常跟进'], ['难题', '只接难题']] as const) {
    type('配置名', name);
    type('岗位说明', description);
    buttons(tree, '加配置')[0]!.props.onClick!();
    tree = render(props(api, twoRoots));
  }
  // Select the second configuration, then remove the first.
  elements(tree, 'input').filter(input => (input.props as { type?: string }).type === 'radio')[1]!.props.onChange!({ target: { value: '' } });
  tree = render(props(api, twoRoots));
  buttons(tree, '删除')[1]!.props.onClick!();
  tree = render(props(api, twoRoots));
  // Remove the relation to the CEO and add one to PM of B with its own responsibility field.
  buttons(tree, '删除')[0]!.props.onClick!();
  tree = render(props(api, twoRoots));
  type('关系类型', 'worksWith');
  type('对象', 'role/pm-b');
  type('关系职责', '对齐两边的交付');
  buttons(tree, '加关系')[0]!.props.onClick!();
  tree = render(props(api, twoRoots));
  expect(textOf(tree)).toContain('worksWith → PM · 对齐两边的交付');
  buttons(tree, '保存设定')[0]!.props.onClick!();
  await flush();
  tree = render(props(api, twoRoots));
  buttons(tree, '保存组织')[0]!.props.onClick!();
  await flush();
  tree = render(props(api, twoRoots));
  buttons(tree, '设为首选')[0]!.props.onClick!();
  await flush();
  tree = render(props(api, twoRoots));
  const roleIds = field(tree, '岗位编号');
  roleIds[0]!.props.onChange!({ target: { value: 'qa-b' } });
  tree = render(props(api, twoRoots));
  field(tree, '名称').at(-1)!.props.onChange!({ target: { value: '测试' } });
  tree = render(props(api, twoRoots));
  field(tree, '作用域')[0]!.props.onChange!({ target: { value: 'b' } });
  tree = render(props(api, twoRoots));
  buttons(tree, '新建')[0]!.props.onClick!();
  await flush();
  tree = render(props(api, twoRoots));
  field(tree, '包标识')[0]!.props.onChange!({ target: { value: 'review' } });
  tree = render(props(api, twoRoots));
  buttons(tree, '更新（选新版本文件夹）')[0]!.props.onClick!();
  await flush();

  const relation = (sent[1]!.params as { changes: { relations: { relationId: string }[] } }).changes.relations[0]!;
  expect(sent.map(({ commandId: _, ...action }) => action)).toEqual([
    {
      method: 'organization.reviseSettings', target: company, expectedVersion: 7, params: {
        subject: { kind: 'role', id: 'pm-a' }, settings: {
          soul: '旧人设', skills: [{ packageId: 'review', version: '1.0.0' }],
          configurations: [{ name: '难题', roleDescription: '只接难题' }], selectedConfiguration: '难题',
        },
      },
    },
    {
      method: 'organization.update', target: company, expectedVersion: 7, params: {
        subject: { kind: 'role', id: 'pm-a' }, changes: { relations: [{
          relationId: relation.relationId, kind: 'worksWith', from: { kind: 'role', id: 'pm-a' }, to: { kind: 'role', id: 'pm-b' },
          responsibility: '对齐两边的交付',
        }] },
      },
    },
    {
      method: 'organization.update', target: company, expectedVersion: 4, params: {
        subject: { kind: 'node', id: 'biz-a' }, changes: { roots: {
          preferredRoot: ref('repo'), roots: [{ kind: 'folder', workspace: ref('a1') }, { kind: 'repository', workspace: ref('repo') }],
        } },
      },
    },
    {
      method: 'organization.create', target: company, expectedVersion: 0,
      params: { kind: 'role', id: 'qa-b', displayName: '测试', executionScope: business('b') },
    },
    { method: 'extensions.updateSkill', target: company, params: { packageId: 'review', source: ref('pkg-2') } },
  ]);
});

it('names two same-name roles of one scope by id, and reads registered roots again after a newer organization read', async () => {
  const { api } = fakeApi();
  let reads = 0;
  const counting: OrganizationApi = { ...api, folders: async () => { reads += 1; return api.folders(); } };
  const twin = { ...organization, roles: [...roles, role('pm-a2', 'PM')], structure: { objects: [
    ...objects, object('role', 'pm-a2', 1, { displayName: 'PM', executionScope: business('a') }),
    // A node that shares a role's id keeps its own name.
    object('node', 'ceo', 1, { displayName: '总办', executionScope: { scope: 'world', worldId: 'company-1' } }),
  ] } };
  let tree = render(props(counting, twin));
  expect(buttons(tree, 'PM · 业务A · pm-a')).toHaveLength(1);
  expect(buttons(tree, 'PM · 业务A · pm-a2')).toHaveLength(1);
  expect(buttons(tree, 'PM · 业务B')).toHaveLength(1);
  buttons(tree, '设定')[1]!.props.onClick!();
  tree = render(props(counting, twin));
  expect(elements(field(tree, '对象')[0]!, 'option').map(textOf)).toContain('总办 · node/ceo');
  expect(reads).toBe(1);
  render(props(counting, { ...twin, version: twin.version + 1 }));
  expect(reads).toBe(2);
});
