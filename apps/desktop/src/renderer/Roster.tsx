import { useEffect, useRef, useState } from 'react';
import type {
  CommandError, CompanyAddress, CreatedOrganization, ExecutionScope, MessageAuthor, NamedConfiguration, OrganizationChanges,
  OrganizationObject, OrganizationRelation, OrganizationSubject, Receipt, RegisteredWorkspaceRoot, RoleSettings, RoleSummary,
  SkillRef, SnapshotPosition, WorkspaceRef, WorkspaceRoot, WorkspaceRoots,
} from '@rawdesk/contracts/base';
import type { DeskState, MailApi, Outcome } from '../preload/mail.js';
import { Chat } from './ChatBody.js';
import { errorMessage, receiptLabel, type Locale } from './errors.js';

const words = {
  zh: {
    instance: '实例', loading: '正在读取…', choose: '选择工作目录', workspace: '工作目录',
    noWorkspace: '先选一个业务工作目录，RawDesk 会在这里建公司。', pick: '从左边选一个岗位开始聊天。', roles: '岗位', retry: '重新读取',
    company: '公司', archived: '已撤岗', settings: '设定', close: '收起', noStructure: '后台没有返回组织版本，这里只能看岗位，不能改组织和设定。',
    singleRoot: '工作目录', office: '办公室', noOffice: '还没选办公室', chooseOffice: '选办公室文件夹', business: '业务',
    folder: '文件夹', repository: '仓库', preferred: '首选', prefer: '设为首选', addFolder: '加文件夹', addRepository: '加仓库',
    unregistered: '本机没有登记这个目录', noRoots: '这个业务还没有登记目录',
    displayName: '名称', responsibility: '职责', defaultRoot: '默认工作目录', scopeDefault: '按作用域默认', relations: '关系',
    relationKind: '关系类型', relationTo: '对象', relationResponsibility: '关系职责', remove: '删除', addRelation: '加关系', saveOrganization: '保存组织', archive: '撤岗',
    soul: '人设（SOUL.md）', prompt: '提示词', businessRules: '业务规则', configurations: '具名配置', selected: '选用',
    configName: '配置名', harness: 'Harness', model: '模型', reasoningEffort: '推理强度', roleDescription: '岗位说明',
    addConfiguration: '加配置', skills: 'Skill', addSkill: '加 Skill', saveSettings: '保存设定', saveBusinessRules: '保存业务规则',
    settingsState: (version: number) => `设定版本 ${version} · 已提交，生效待证`,
    noSettings: '还没有岗位设定',
    history: '历史版本', more: '更早的版本', restoreObject: '回退组织到此版', restoreSettings: '回退设定到此版',
    revision: (summary: Revision) => `版本 ${summary.version}${summary.restoredFrom ? `（由版本 ${summary.restoredFrom} 回退）` : ''}`
      + ` · ${summary.author.kind === 'owner' ? '老板' : summary.author.subjectId} 改了 ${summary.changedFields.join('、') || '—'} · 事项 ${summary.itemId}`,
    newRole: '新建岗位', roleId: '岗位编号', scope: '作用域', create: '新建',
    skillPackages: 'Skill 包', install: '安装 Skill（选包文件夹）', packageId: '包标识', version: '版本',
    updateSkill: '更新（选新版本文件夹）', shareSkill: '分享（选分享位置）', known: '已知版本', use: '用这个',
    commandId: '操作号',
    committed: (summary: Revision) => `${summary.subject.kind}/${summary.subject.id} 版本 ${summary.version}`
      + `${summary.restoredFrom ? `（版本 ${summary.restoredFrom} 的内容存为新版本）` : ''} · 改动 ${summary.changedFields.join('、') || '—'} · 事项 ${summary.itemId}`,
    settingsCommitted: (summary: Revision) => `${summary.subject.id} 设定版本 ${summary.version}${summary.restoredFrom ? `（回退自版本 ${summary.restoredFrom}）` : ''}`
      + ` · 已提交，生效待证 · 事项 ${summary.itemId}`,
    created: (member: { kind: string; id: string; version: number }) => `已建 ${member.kind}/${member.id} · 版本 ${member.version}`,
    installed: (skill: InstalledSkill) => `${skill.name} ${skill.packageId}@${skill.version} · 摘要 ${skill.digest.slice(0, 12)} · ${skill.installedPath}`,
    shared: (shared: SharedSkill, path: string) => `${shared.skill.packageId}@${shared.skill.version} 已分享到 ${path} · 摘要 ${shared.digest.slice(0, 12)}`,
  },
  en: {
    instance: 'Instance', loading: 'Loading…', choose: 'Choose workspace folder', workspace: 'Workspace',
    noWorkspace: 'Choose a business folder. RawDesk creates the company there.', pick: 'Pick a role on the left to chat.', roles: 'Roles', retry: 'Read again',
    company: 'Company', archived: 'Archived', settings: 'Settings', close: 'Close',
    noStructure: 'The service returned no organization versions. Roles are read-only here.',
    singleRoot: 'Workspace', office: 'Office', noOffice: 'No office folder yet', chooseOffice: 'Choose office folder', business: 'Business',
    folder: 'Folder', repository: 'Repository', preferred: 'preferred', prefer: 'Make preferred', addFolder: 'Add folder',
    addRepository: 'Add repository', unregistered: 'Not registered on this Mac', noRoots: 'This business has no folders yet',
    displayName: 'Name', responsibility: 'Responsibility', defaultRoot: 'Default folder', scopeDefault: 'Scope default',
    relations: 'Relations', relationKind: 'Relation', relationTo: 'To', relationResponsibility: 'Relation responsibility', remove: 'Remove', addRelation: 'Add relation',
    saveOrganization: 'Save organization', archive: 'Archive role',
    soul: 'Persona (SOUL.md)', prompt: 'Prompt', businessRules: 'Business rules', configurations: 'Named configurations',
    selected: 'Use', configName: 'Name', harness: 'Harness', model: 'Model', reasoningEffort: 'Reasoning effort',
    roleDescription: 'Role description', addConfiguration: 'Add configuration', skills: 'Skills', addSkill: 'Add Skill',
    saveSettings: 'Save settings', saveBusinessRules: 'Save business rules',
    settingsState: (version: number) => `Settings version ${version} · committed, not yet shown in effect`,
    noSettings: 'No role settings yet',
    history: 'History', more: 'Earlier versions', restoreObject: 'Restore organization', restoreSettings: 'Restore settings',
    revision: (summary: Revision) => `Version ${summary.version}${summary.restoredFrom ? ` (restored from ${summary.restoredFrom})` : ''}`
      + ` · ${summary.author.kind === 'owner' ? 'owner' : summary.author.subjectId} changed ${summary.changedFields.join(', ') || '—'} · item ${summary.itemId}`,
    newRole: 'New role', roleId: 'Role id', scope: 'Scope', create: 'Create',
    skillPackages: 'Skill packages', install: 'Install Skill (choose package folder)', packageId: 'Package', version: 'Version',
    updateSkill: 'Update (choose new version folder)', shareSkill: 'Share (choose destination)', known: 'Known versions', use: 'Use',
    commandId: 'Command',
    committed: (summary: Revision) => `${summary.subject.kind}/${summary.subject.id} version ${summary.version}`
      + `${summary.restoredFrom ? ` (version ${summary.restoredFrom} saved as new version)` : ''} · changed ${summary.changedFields.join(', ') || '—'} · item ${summary.itemId}`,
    settingsCommitted: (summary: Revision) => `${summary.subject.id} settings version ${summary.version}`
      + `${summary.restoredFrom ? ` (restored from ${summary.restoredFrom})` : ''} · committed, not yet shown in effect · item ${summary.itemId}`,
    created: (member: { kind: string; id: string; version: number }) => `Created ${member.kind}/${member.id} · version ${member.version}`,
    installed: (skill: InstalledSkill) => `${skill.name} ${skill.packageId}@${skill.version} · digest ${skill.digest.slice(0, 12)} · ${skill.installedPath}`,
    shared: (shared: SharedSkill, path: string) => `${shared.skill.packageId}@${shared.skill.version} shared to ${path} · digest ${shared.digest.slice(0, 12)}`,
  },
};

// The parts of the organization group's results this form shows (RevisionSummary, InstalledSkillVersion, SharedSkill).
export type Revision = {
  subject: OrganizationSubject; version: number; previousVersion?: number; restoredFrom?: number;
  author: MessageAuthor; changedFields: string[]; itemId: string;
};
export type InstalledSkill = SkillRef & { digest: string; name: string; purpose: string; installedPath: string; roleIds: string[] };
export type SharedSkill = { skill: SkillRef; digest: string; destination: WorkspaceRef };

type Subject = { subject: OrganizationSubject };
type Company = { target: CompanyAddress };
// The commands this form sends. Versioned writes carry the object version read from organization.read.
export type OrganizationAction = Company & (
  | { method: 'organization.update'; params: Subject & ({ changes: OrganizationChanges } | { restoreVersion: number }); expectedVersion: number }
  | { method: 'organization.archive'; params: Subject; expectedVersion: number }
  | { method: 'organization.reviseSettings'; params: Subject & ({ settings: RoleSettings } | { restoreVersion: number }); expectedVersion: number }
  | { method: 'organization.create'; params: { kind: 'role'; id: string; displayName: string; executionScope: ExecutionScope }; expectedVersion: 0 }
  | { method: 'extensions.installSkill'; params: { source: WorkspaceRef } }
  | { method: 'extensions.updateSkill'; params: { packageId: string; source: WorkspaceRef } }
  | { method: 'extensions.shareSkill'; params: { skill: SkillRef; destination: WorkspaceRef } }
);
export type RevisionsQuery = Company & { method: 'revisions.list'; params: Subject & { cursor?: string } };

// Implemented by the preload over the channels 'organization:query', 'organization:command',
// 'organization:choose-folder' and 'organization:folders' (organizationChannels in main/shell.ts).
export interface OrganizationApi {
  query(request: RevisionsQuery): Promise<Outcome<{ revisions: Revision[]; position: SnapshotPosition }>>;
  // A failed command keeps its id and the engine's { error: CommandError }.
  command(request: OrganizationAction & { commandId: string }): Promise<Receipt<Record<string, unknown>>>;
  // The folder the owner actually picked, registered under the handshake device id; undefined when cancelled.
  chooseFolder(): Promise<Outcome<RegisteredWorkspaceRoot | undefined>>;
  folders(): Promise<RegisteredWorkspaceRoot[]>;
}

export interface RosterOrganization {
  api: OrganizationApi;
  // organization.read of this company. Objects and versions come from its structure.
  company: CreatedOrganization;
  // Read the organization again after a committed change.
  onChanged(): void;
}

const key = (subject: OrganizationSubject) => `${subject.kind}/${subject.id}`;
export const workspaceOf = (root: Pick<RegisteredWorkspaceRoot, 'ownerDeviceId' | 'rootId'>): WorkspaceRef =>
  ({ ownerDeviceId: root.ownerDeviceId, rootId: root.rootId, relativePath: '.' });
const sameRef = (a: WorkspaceRef | undefined, b: WorkspaceRef | undefined) => !!a && !!b
  && a.ownerDeviceId === b.ownerDeviceId && a.rootId === b.rootId && a.relativePath === b.relativePath;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
// The same reference whatever order its fields were stored in.
export const refKey = (ref: WorkspaceRef) => JSON.stringify([ref.ownerDeviceId, ref.rootId, ref.relativePath]);

export const objectOf = (company: CreatedOrganization, subject: OrganizationSubject) =>
  company.structure?.objects.find(object => object.subject.kind === subject.kind && object.subject.id === subject.id);

// One node per business. Departments and groups inside a business share its businessId; the business itself
// is the node named by that id, else the one holding its roots, else the first.
export function businessesOf(company: CreatedOrganization): OrganizationObject[] {
  const nodes = (company.structure?.objects ?? [])
    .filter(object => object.subject.kind === 'node' && object.values.executionScope?.scope === 'business');
  const ids = [...new Set(nodes.map(node => node.values.executionScope!.businessId!))];
  return ids.map(businessId => {
    const inBusiness = nodes.filter(node => node.values.executionScope?.businessId === businessId);
    return inBusiness.find(node => node.subject.id === businessId) ?? inBusiness.find(node => node.values.roots) ?? inBusiness[0]!;
  });
}

export function scopeLabel(company: CreatedOrganization, object: OrganizationObject | undefined, locale: Locale): string | undefined {
  const scope = object?.values.executionScope;
  if (!scope) return undefined;
  if (scope.scope === 'company') return words[locale].company;
  const business = businessesOf(company).find(node => node.values.executionScope?.businessId === scope.businessId);
  return business?.values.displayName ?? scope.businessId;
}

// A business's folders and repositories. A company from before 006 has one business and records its only
// root as the company workspace.
export function rootsOf(company: CreatedOrganization, business: OrganizationObject): WorkspaceRoots | undefined {
  if (business.values.roots) return business.values.roots;
  if (businessesOf(company).length !== 1) return undefined;
  return { preferredRoot: company.workspace, roots: [{ kind: 'folder', workspace: company.workspace }] };
}

// The roots a role may start in: its business's roots, or the company office.
export function choicesFor(company: CreatedOrganization, role: OrganizationObject): WorkspaceRef[] {
  const scope = role.values.executionScope;
  if (scope?.scope === 'company') {
    const office = objectOf(company, { kind: 'company', id: company.company.companyId })?.values.office;
    return office ? [office] : [];
  }
  const business = businessesOf(company).find(node => node.values.executionScope?.businessId === scope?.businessId);
  return business ? (rootsOf(company, business)?.roots ?? []).map(root => root.workspace) : [];
}

const versioned = (company: CreatedOrganization, object: OrganizationObject) =>
  ({ target: company.company, expectedVersion: object.version });

export function updateAction(company: CreatedOrganization, object: OrganizationObject, changes: OrganizationChanges): OrganizationAction {
  return { method: 'organization.update', ...versioned(company, object), params: { subject: object.subject, changes } };
}

// A restore names the historical revision; the expected version is the object's current one.
export function restoreAction(
  company: CreatedOrganization, object: OrganizationObject, restoreVersion: number, what: 'object' | 'settings',
): OrganizationAction {
  const params = { subject: object.subject, restoreVersion };
  return what === 'object'
    ? { method: 'organization.update', ...versioned(company, object), params }
    : { method: 'organization.reviseSettings', ...versioned(company, object), params };
}

export function addRootAction(
  company: CreatedOrganization, business: OrganizationObject, kind: WorkspaceRoot['kind'], folder: RegisteredWorkspaceRoot,
): OrganizationAction | undefined {
  const workspace = workspaceOf(folder);
  const current = rootsOf(company, business);
  if (current?.roots.some(root => sameRef(root.workspace, workspace) && root.kind === kind)) return undefined;
  // A folder added again under the other kind replaces its entry.
  const [first, ...rest] = [...(current?.roots ?? []).filter(root => !sameRef(root.workspace, workspace)), { kind, workspace }];
  const roots: WorkspaceRoots = { preferredRoot: current?.preferredRoot ?? workspace, roots: [first!, ...rest] };
  return updateAction(company, business, { roots });
}

export function preferRootAction(company: CreatedOrganization, business: OrganizationObject, workspace: WorkspaceRef) {
  const current = rootsOf(company, business)!;
  return updateAction(company, business, { roots: { ...current, preferredRoot: workspace } });
}

export function officeAction(company: CreatedOrganization, folder: RegisteredWorkspaceRoot): OrganizationAction | undefined {
  const object = objectOf(company, { kind: 'company', id: company.company.companyId });
  return object && updateAction(company, object, { office: workspaceOf(folder) });
}

export type CommandStatus = { action: OrganizationAction; receipt: Receipt<Record<string, unknown>> };
export type Status = CommandStatus | { error: CommandError };

// One command at a time. The same action keeps its command id until a committed receipt, so resending
// after a failure or an unknown outcome repeats the same command.
export function organizationRunner(api: OrganizationApi, report: {
  applied(): void; status(status: Status): void; busy(busy: boolean): void; folderAdded(): void;
}) {
  const ids = new Map<string, string>();
  let inFlight = false;
  // The open folder picker holds the lock too, so its command is never dropped behind another one.
  async function locked<T>(work: () => Promise<T>): Promise<T | undefined> {
    if (inFlight) return undefined;
    inFlight = true;
    report.busy(true);
    try {
      return await work();
    } finally {
      inFlight = false;
      report.busy(false);
    }
  }
  async function execute(action: OrganizationAction | undefined) {
    if (!action) return undefined;
    const actionKey = JSON.stringify(action);
    const commandId = ids.get(actionKey) ?? crypto.randomUUID();
    ids.set(actionKey, commandId);
    const receipt = await api.command({ ...action, commandId });
    if (!('error' in receipt)) ids.delete(actionKey);
    report.status({ action, receipt });
    if (!('error' in receipt)) report.applied();
    return receipt;
  }
  const run = (action: OrganizationAction | undefined) => action ? locked(() => execute(action)) : Promise.resolve(undefined);
  // Nothing is registered or sent when the owner cancels the picker.
  const withFolder = (build: (folder: RegisteredWorkspaceRoot) => OrganizationAction | undefined) => locked(async () => {
    const picked = await api.chooseFolder();
    if (!picked.ok) {
      report.status({ error: picked.error });
      return undefined;
    }
    if (!picked.value) return undefined;
    report.folderAdded();
    return execute(build(picked.value));
  });
  return { run, withFolder };
}

export function pathOf(folders: readonly RegisteredWorkspaceRoot[], ref: WorkspaceRef | undefined, locale: Locale): string {
  if (!ref) return '—';
  const root = folders.find(entry => entry.ownerDeviceId === ref.ownerDeviceId && entry.rootId === ref.rootId);
  if (!root) return `${words[locale].unregistered}（${ref.ownerDeviceId}/${ref.rootId}）`;
  return ref.relativePath === '.' ? root.localPath : `${root.localPath}/${ref.relativePath}`;
}

export function statusText(status: Status, folders: readonly RegisteredWorkspaceRoot[], locale: Locale): string {
  const text = words[locale];
  if ('error' in status) return errorMessage(status.error, locale);
  const { action, receipt } = status;
  if ('error' in receipt) {
    return `${receiptLabel(receipt.status, locale)}：${errorMessage(receipt.error, locale)} · ${text.commandId} ${receipt.commandId}`;
  }
  const result = receipt.result;
  const label = receiptLabel(receipt.status, locale);
  switch (action.method) {
    // Committed is not in effect: the settings text says so itself, without the receipt's applied label.
    case 'organization.reviseSettings':
      return text.settingsCommitted(result as Revision);
    case 'organization.create':
      return `${label} · ${text.created(result as { kind: string; id: string; version: number })}`;
    case 'extensions.installSkill':
    case 'extensions.updateSkill':
      return `${label} · ${text.installed(result as InstalledSkill)}`;
    case 'extensions.shareSkill': {
      const shared = result as SharedSkill;
      return `${label} · ${text.shared(shared, pathOf(folders, shared.destination, locale))}`;
    }
    default:
      return `${label} · ${text.committed(result as Revision)}`;
  }
}

type Run = ReturnType<typeof organizationRunner>;
interface FormProps {
  company: CreatedOrganization; api: OrganizationApi; runner: Run; busy: boolean;
  folders: readonly RegisteredWorkspaceRoot[]; skills: readonly SkillRef[]; locale: Locale;
}

// Revisions of one object, newest first as the engine lists them. Each row restores into a new version.
function History({ company, api, runner, busy, object, settings, locale }: Omit<FormProps, 'folders' | 'skills'> & {
  object: OrganizationObject; settings: boolean;
}) {
  const text = words[locale];
  const [list, setList] = useState<{ revisions: Revision[]; position?: SnapshotPosition }>();
  const [error, setError] = useState<CommandError>();
  async function read(cursor?: string) {
    const outcome = await api.query({
      method: 'revisions.list', target: company.company, params: { subject: object.subject, ...(cursor ? { cursor } : {}) },
    });
    if (!outcome.ok) return setError(outcome.error);
    setError(undefined);
    setList(previous => ({
      revisions: [...(cursor ? previous?.revisions ?? [] : []), ...outcome.value.revisions], position: outcome.value.position,
    }));
  }
  const next = list?.position && !list.position.complete ? list.position.nextCursor : undefined;
  return (
    <section>
      <button type="button" onClick={() => void read()}>{text.history}</button>
      {error && <p role="alert">{errorMessage(error, locale)}</p>}
      {list && (
        <ol>
          {list.revisions.map(summary => (
            <li key={summary.version}>
              {text.revision(summary)}{' '}
              <button type="button" disabled={busy || summary.version === object.version}
                onClick={() => void runner.run(restoreAction(company, object, summary.version, 'object'))}>{text.restoreObject}</button>
              {settings && (
                <button type="button" disabled={busy || summary.version === object.version}
                  onClick={() => void runner.run(restoreAction(company, object, summary.version, 'settings'))}>{text.restoreSettings}</button>
              )}
            </li>
          ))}
        </ol>
      )}
      {next && <button type="button" onClick={() => void read(next)}>{text.more}</button>}
    </section>
  );
}

// A cleared field is undefined until the settings are sent.
type DraftSettings = { [Field in keyof RoleSettings]?: RoleSettings[Field] | undefined };
type RoleDraft = {
  displayName: string; responsibility: string; defaultRoot: WorkspaceRef | undefined; relations: OrganizationRelation[];
  settings: DraftSettings;
  relation: { kind: string; to: string; responsibility: string };
  configuration: NamedConfiguration;
  skill: string;
};

const emptyConfiguration: NamedConfiguration = { name: '', harness: '', model: '' };

export const roleDraft = (object: OrganizationObject): RoleDraft => ({
  displayName: object.values.displayName ?? '', responsibility: object.values.responsibility ?? '',
  defaultRoot: object.values.defaultRoot,
  relations: object.values.relations ?? [], settings: object.settings ?? {},
  relation: { kind: '', to: '', responsibility: '' }, configuration: emptyConfiguration, skill: '',
});

// Only the fields the owner changed. A supplied relations collection replaces the role's collection.
export function valueChanges(object: OrganizationObject, draft: RoleDraft): OrganizationChanges | undefined {
  const values = object.values;
  const changes: OrganizationChanges = {
    ...(draft.displayName && draft.displayName !== values.displayName ? { displayName: draft.displayName } : {}),
    ...(draft.responsibility !== (values.responsibility ?? '') ? { responsibility: draft.responsibility } : {}),
    ...(draft.defaultRoot && !sameRef(draft.defaultRoot, values.defaultRoot) ? { defaultRoot: draft.defaultRoot } : {}),
    ...(!same(draft.relations, values.relations ?? []) ? { relations: draft.relations } : {}),
  };
  return Object.keys(changes).length > 0 ? changes : undefined;
}

// The whole settings object is sent. Fields left empty that were never set are left out.
export function settingsChanges(object: OrganizationObject, draft: RoleDraft): RoleSettings | undefined {
  const before = object.settings ?? {};
  const settings = Object.fromEntries(Object.entries(draft.settings).filter(([field, value]) => value !== undefined
    && (field in before || (Array.isArray(value) ? value.length > 0 : value !== '')))) as RoleSettings;
  return Object.keys(settings).length > 0 && !same(settings, before) ? settings : undefined;
}

const skillKey = (skill: SkillRef) => `${skill.packageId}@${skill.version}`;

function RoleForm({ company, api, runner, busy, folders, skills, locale, object }: FormProps & { object: OrganizationObject }) {
  const text = words[locale];
  const [draft, setDraft] = useState(() => roleDraft(object));
  const edit = (patch: Partial<RoleDraft>) => setDraft(previous => ({ ...previous, ...patch }));
  const editSettings = (patch: DraftSettings) => setDraft(previous => ({ ...previous, settings: { ...previous.settings, ...patch } }));
  const targets = (company.structure?.objects ?? []).filter(other => key(other.subject) !== key(object.subject));
  const nameOf = (subject: OrganizationSubject) =>
    objectOf(company, subject)?.values.displayName
      ?? (subject.kind === 'role' ? company.roles.find(role => role.address.roleId === subject.id)?.displayName : undefined) ?? subject.id;
  // A saved default root stays listed even when its business no longer has it. The contract has no way to
  // clear a saved default, so the scope default is offered only while none is saved.
  const saved = object.values.defaultRoot;
  const choices = [...(saved && !choicesFor(company, object).some(choice => sameRef(choice, saved)) ? [saved] : []),
    ...choicesFor(company, object)];
  const changes = valueChanges(object, draft);
  const settings = settingsChanges(object, draft);
  const configurations = draft.settings.configurations ?? [];
  const chosenSkills = draft.settings.skills ?? [];

  function addRelation() {
    const to = targets.find(other => key(other.subject) === draft.relation.to)?.subject;
    if (!to || !draft.relation.kind) return;
    const relation: OrganizationRelation = {
      relationId: crypto.randomUUID(), kind: draft.relation.kind, from: object.subject, to,
      ...(draft.relation.responsibility ? { responsibility: draft.relation.responsibility } : {}),
    };
    edit({ relations: [...draft.relations, relation], relation: { kind: '', to: '', responsibility: '' } });
  }

  function addConfiguration() {
    const { name, harness, model, reasoningEffort, roleDescription } = draft.configuration;
    if (!name || !harness || !model) return;
    const configuration: NamedConfiguration = {
      name, harness, model, ...(reasoningEffort ? { reasoningEffort } : {}), ...(roleDescription ? { roleDescription } : {}),
    };
    setDraft(previous => ({
      ...previous, configuration: emptyConfiguration,
      settings: { ...previous.settings, configurations: [...configurations.filter(entry => entry.name !== name), configuration] },
    }));
  }

  function addSkill() {
    const skill = skills.find(entry => skillKey(entry) === draft.skill);
    if (!skill || chosenSkills.some(entry => skillKey(entry) === draft.skill)) return;
    setDraft(previous => ({ ...previous, skill: '', settings: { ...previous.settings, skills: [...chosenSkills, skill] } }));
  }

  const field = (label: string, value: string, onChange: (value: string) => void, area = false) => (
    <label>
      {label}
      {area
        ? <textarea aria-label={label} value={value} onChange={event => onChange(event.target.value)} />
        : <input aria-label={label} value={value} onChange={event => onChange(event.target.value)} />}
    </label>
  );

  return (
    <fieldset aria-label={`${text.settings} ${object.subject.id}`}>
      {field(text.displayName, draft.displayName, displayName => edit({ displayName }))}
      {field(text.responsibility, draft.responsibility, responsibility => edit({ responsibility }))}
      <label>
        {text.defaultRoot}
        <select aria-label={text.defaultRoot} value={draft.defaultRoot ? refKey(draft.defaultRoot) : ''}
          onChange={event => edit({ defaultRoot: choices.find(choice => refKey(choice) === event.target.value) })}>
          {!saved && <option value="">{text.scopeDefault}</option>}
          {choices.map(choice => (
            <option key={refKey(choice)} value={refKey(choice)}>{pathOf(folders, choice, locale)}</option>
          ))}
        </select>
      </label>
      <p>{text.relations}</p>
      <ul>
        {draft.relations.map(relation => (
          <li key={relation.relationId}>
            {relation.kind} → {nameOf(relation.to)}{relation.responsibility ? ` · ${relation.responsibility}` : ''}{' '}
            <button type="button" onClick={() => edit({ relations: draft.relations.filter(entry => entry.relationId !== relation.relationId) })}>
              {text.remove}
            </button>
          </li>
        ))}
      </ul>
      {field(text.relationKind, draft.relation.kind, kind => edit({ relation: { ...draft.relation, kind } }))}
      <select aria-label={text.relationTo} value={draft.relation.to} onChange={event => edit({ relation: { ...draft.relation, to: event.target.value } })}>
        <option value="">{text.relationTo}</option>
        {targets.map(other => <option key={key(other.subject)} value={key(other.subject)}>{nameOf(other.subject)} · {key(other.subject)}</option>)}
      </select>
      {field(text.relationResponsibility, draft.relation.responsibility, responsibility => edit({ relation: { ...draft.relation, responsibility } }))}
      <button type="button" onClick={addRelation}>{text.addRelation}</button>
      <button type="button" disabled={busy || !changes} onClick={() => void runner.run(changes && updateAction(company, object, changes))}>
        {text.saveOrganization}
      </button>
      <button type="button" disabled={busy || object.archived}
        onClick={() => void runner.run({ method: 'organization.archive', ...versioned(company, object), params: { subject: object.subject } })}>
        {text.archive}
      </button>

      <p>{object.settingsVersion ? text.settingsState(object.settingsVersion) : text.noSettings}</p>
      {field(text.soul, draft.settings.soul ?? '', soul => editSettings({ soul }), true)}
      {field(text.prompt, draft.settings.prompt ?? '', prompt => editSettings({ prompt }), true)}
      {field(text.businessRules, draft.settings.businessRules ?? '', businessRules => editSettings({ businessRules }), true)}
      <p>{text.configurations}</p>
      <ul>
        {configurations.map(configuration => (
          <li key={configuration.name}>
            <label>
              <input type="radio" name={`configuration-${object.subject.id}`} checked={draft.settings.selectedConfiguration === configuration.name}
                onChange={() => editSettings({ selectedConfiguration: configuration.name })} />
              {text.selected} {configuration.name} · {configuration.harness} · {configuration.model}
              {configuration.reasoningEffort ? ` · ${configuration.reasoningEffort}` : ''}
            </label>{' '}
            <button type="button" onClick={() => editSettings({
              configurations: configurations.filter(entry => entry.name !== configuration.name),
              ...(draft.settings.selectedConfiguration === configuration.name ? { selectedConfiguration: undefined } : {}),
            })}>{text.remove}</button>
          </li>
        ))}
      </ul>
      {field(text.configName, draft.configuration.name, name => edit({ configuration: { ...draft.configuration, name } }))}
      {field(text.harness, draft.configuration.harness, harness => edit({ configuration: { ...draft.configuration, harness } }))}
      {field(text.model, draft.configuration.model, model => edit({ configuration: { ...draft.configuration, model } }))}
      {field(text.reasoningEffort, draft.configuration.reasoningEffort ?? '', reasoningEffort => edit({ configuration: { ...draft.configuration, reasoningEffort } }))}
      {field(text.roleDescription, draft.configuration.roleDescription ?? '', roleDescription => edit({ configuration: { ...draft.configuration, roleDescription } }))}
      <button type="button" onClick={addConfiguration}>{text.addConfiguration}</button>
      <p>{text.skills}</p>
      <ul>
        {chosenSkills.map(skill => (
          <li key={skillKey(skill)}>
            {skillKey(skill)}{' '}
            <button type="button" onClick={() => editSettings({ skills: chosenSkills.filter(entry => skillKey(entry) !== skillKey(skill)) })}>
              {text.remove}
            </button>
          </li>
        ))}
      </ul>
      <select aria-label={text.addSkill} value={draft.skill} onChange={event => edit({ skill: event.target.value })}>
        <option value="">{text.addSkill}</option>
        {skills.map(skill => <option key={skillKey(skill)} value={skillKey(skill)}>{skillKey(skill)}</option>)}
      </select>
      <button type="button" onClick={addSkill}>{text.addSkill}</button>
      <button type="button" disabled={busy || !settings}
        onClick={() => void runner.run(settings && {
          method: 'organization.reviseSettings', ...versioned(company, object), params: { subject: object.subject, settings },
        })}>
        {text.saveSettings}
      </button>
      <History company={company} api={api} runner={runner} busy={busy} object={object} settings locale={locale} />
    </fieldset>
  );
}

// Business rules belong to the business; its roles read them for the rounds of this business.
function BusinessRules({ company, runner, busy, business, locale }: Pick<FormProps, 'company' | 'runner' | 'busy' | 'locale'> & {
  business: OrganizationObject;
}) {
  const text = words[locale];
  const [rules, setRules] = useState(business.settings?.businessRules ?? '');
  const changed = rules !== (business.settings?.businessRules ?? '');
  const label = `${text.businessRules} ${business.subject.id}`;
  return (
    <>
      <p>{business.settingsVersion ? text.settingsState(business.settingsVersion) : text.noSettings}</p>
      <label>
        {text.businessRules}
        <textarea aria-label={label} value={rules} onChange={event => setRules(event.target.value)} />
      </label>
      <button type="button" disabled={busy || !changed} onClick={() => void runner.run({
        method: 'organization.reviseSettings', ...versioned(company, business),
        params: { subject: business.subject, settings: { ...business.settings, businessRules: rules } },
      })}>{text.saveBusinessRules}</button>
    </>
  );
}

function CompanyForm({ company, api, runner, busy, folders, skills, locale }: FormProps) {
  const text = words[locale];
  const companyObject = objectOf(company, { kind: 'company', id: company.company.companyId });
  const businesses = businessesOf(company);
  const [role, setRole] = useState({ id: '', displayName: '', scope: '' });
  const [skill, setSkill] = useState({ packageId: '', version: '' });
  const executionScope = (scope: string): ExecutionScope => scope
    ? { scope: 'business', companyId: company.company.companyId, businessId: scope }
    : { scope: 'company', companyId: company.company.companyId };

  return (
    <section aria-label={text.company}>
      <p>{text.office} {companyObject?.values.office ? pathOf(folders, companyObject.values.office, locale) : text.noOffice}</p>
      <button type="button" disabled={busy || !companyObject} onClick={() => void runner.withFolder(folder => officeAction(company, folder))}>
        {text.chooseOffice}
      </button>
      {companyObject && <History company={company} api={api} runner={runner} busy={busy} object={companyObject} settings={false} locale={locale} />}

      {businesses.map(business => {
        const roots = rootsOf(company, business);
        return (
          <section key={key(business.subject)} aria-label={`${text.business} ${business.subject.id}`}>
            <p>{text.business} {business.values.displayName ?? business.subject.id} · {business.values.executionScope?.businessId}</p>
            {roots ? (
              <ul>
                {roots.roots.map(root => (
                  <li key={JSON.stringify(root.workspace)}>
                    {root.kind === 'repository' ? text.repository : text.folder} {pathOf(folders, root.workspace, locale)}
                    {sameRef(root.workspace, roots.preferredRoot) ? ` · ${text.preferred}` : (
                      <> <button type="button" disabled={busy}
                        onClick={() => void runner.run(preferRootAction(company, business, root.workspace))}>{text.prefer}</button></>
                    )}
                  </li>
                ))}
              </ul>
            ) : <p>{text.noRoots}</p>}
            <button type="button" disabled={busy} onClick={() => void runner.withFolder(folder => addRootAction(company, business, 'folder', folder))}>
              {text.addFolder}
            </button>
            <button type="button" disabled={busy} onClick={() => void runner.withFolder(folder => addRootAction(company, business, 'repository', folder))}>
              {text.addRepository}
            </button>
            <BusinessRules key={`${key(business.subject)}:${business.version}`} company={company} runner={runner} busy={busy} business={business} locale={locale} />
            <History company={company} api={api} runner={runner} busy={busy} object={business} settings locale={locale} />
          </section>
        );
      })}

      <p>{text.newRole}</p>
      <input aria-label={text.roleId} value={role.id} onChange={event => setRole({ ...role, id: event.target.value })} />
      <input aria-label={text.displayName} value={role.displayName} onChange={event => setRole({ ...role, displayName: event.target.value })} />
      <select aria-label={text.scope} value={role.scope} onChange={event => setRole({ ...role, scope: event.target.value })}>
        <option value="">{text.company}</option>
        {businesses.filter(business => !business.archived).map(business => {
          const businessId = business.values.executionScope?.businessId ?? '';
          return <option key={businessId} value={businessId}>{business.values.displayName ?? businessId}</option>;
        })}
      </select>
      <button type="button" disabled={busy || !role.id || !role.displayName} onClick={() => void runner.run({
        method: 'organization.create', target: company.company, expectedVersion: 0,
        params: { kind: 'role', id: role.id, displayName: role.displayName, executionScope: executionScope(role.scope) },
      })}>{text.create}</button>

      <p>{text.skillPackages}</p>
      <button type="button" disabled={busy} onClick={() => void runner.withFolder(folder => ({
        method: 'extensions.installSkill', target: company.company, params: { source: workspaceOf(folder) },
      }))}>{text.install}</button>
      <input aria-label={text.packageId} value={skill.packageId} onChange={event => setSkill({ ...skill, packageId: event.target.value })} />
      <input aria-label={text.version} value={skill.version} onChange={event => setSkill({ ...skill, version: event.target.value })} />
      <button type="button" disabled={busy || !skill.packageId} onClick={() => void runner.withFolder(folder => ({
        method: 'extensions.updateSkill', target: company.company, params: { packageId: skill.packageId, source: workspaceOf(folder) },
      }))}>{text.updateSkill}</button>
      <button type="button" disabled={busy || !skill.packageId || !skill.version} onClick={() => void runner.withFolder(folder => ({
        method: 'extensions.shareSkill', target: company.company, params: { skill, destination: workspaceOf(folder) },
      }))}>{text.shareSkill}</button>
      {skills.length > 0 && (
        <ul aria-label={text.known}>
          {skills.map(known => (
            <li key={skillKey(known)}>
              {skillKey(known)} <button type="button" onClick={() => setSkill({ ...known })}>{text.use}</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Skill versions the form can offer: those installed from here and those roles already reference.
export function knownSkills(company: CreatedOrganization, installed: readonly SkillRef[]): SkillRef[] {
  const all = [...installed, ...(company.structure?.objects ?? []).flatMap(object => object.settings?.skills ?? [])];
  return all.filter((skill, index) => all.findIndex(other => skillKey(other) === skillKey(skill)) === index)
    .map(({ packageId, version }) => ({ packageId, version }));
}

export function Roster({ roles, selectedRoleId, locale, onSelect, organization }: {
  roles: readonly RoleSummary[]; selectedRoleId?: string | undefined; locale: Locale; onSelect(roleId: string): void;
  organization?: RosterOrganization | undefined;
}) {
  const text = words[locale];
  const [editing, setEditing] = useState<string>();
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [folders, setFolders] = useState<RegisteredWorkspaceRoot[]>([]);
  const [foldersRead, setFoldersRead] = useState(0);
  const [installed, setInstalled] = useState<SkillRef[]>([]);
  const latest = useRef(organization);
  latest.current = organization;
  const runners = useRef(new WeakMap<OrganizationApi, Run>());
  const api = organization?.api;
  let runner: Run | undefined;
  if (api) {
    runner = runners.current.get(api);
    if (!runner) {
      runner = organizationRunner(api, {
        applied: () => latest.current?.onChanged(),
        status: next => {
          setStatus(next);
          if ('receipt' in next && !('error' in next.receipt) && 'installedPath' in next.receipt.result) {
            const { packageId, version } = next.receipt.result as InstalledSkill;
            setInstalled(previous => [...previous, { packageId, version }]);
          }
        },
        busy: setBusy,
        folderAdded: () => setFoldersRead(count => count + 1),
      });
      runners.current.set(api, runner);
    }
  }
  // Read the registered roots again after a picked folder, and after a newer organization read, which may
  // name roots registered from another end.
  useEffect(() => {
    if (!api) return;
    let current = true;
    void api.folders().then(list => { if (current) setFolders(list); }, () => {});
    return () => { current = false; };
  }, [api, foldersRead, organization?.company.version]);

  const company = organization?.company;
  const structured = company?.structure !== undefined;
  const skills = company ? knownSkills(company, installed) : [];
  const form = company && api && runner ? { company, api, runner, busy, folders, skills, locale } : undefined;

  return (
    <nav aria-label={text.roles}>
      <ul>
        {roles.map(role => {
          const roleId = role.address.roleId;
          const object = company && objectOf(company, { kind: 'role', id: roleId });
          const scope = company && scopeLabel(company, object, locale);
          const label = `${role.displayName}${scope ? ` · ${scope}` : ''}`;
          // Two roles with the same name in the same scope are told apart by their ids.
          const twin = roles.some(other => other.address.roleId !== roleId && other.displayName === role.displayName
            && (company && scopeLabel(company, objectOf(company, { kind: 'role', id: other.address.roleId }), locale)) === scope);
          return (
            <li key={roleId}>
              <button
                type="button"
                aria-current={roleId === selectedRoleId ? 'page' : undefined}
                onClick={() => onSelect(roleId)}
              >
                {label}{twin ? ` · ${roleId}` : ''}{object?.archived ? ` · ${text.archived}` : ''}
              </button>
              {form && object && (
                <button type="button" aria-expanded={editing === roleId} onClick={() => setEditing(editing === roleId ? undefined : roleId)}>
                  {editing === roleId ? text.close : text.settings}
                </button>
              )}
              {form && object && editing === roleId && <RoleForm key={`${roleId}:${object.version}`} {...form} object={object} />}
            </li>
          );
        })}
      </ul>
      {company && !structured && (
        <>
          <p>{text.singleRoot} {pathOf(folders, company.workspace, locale)}</p>
          <p>{text.noStructure}</p>
        </>
      )}
      {status && <p role={'error' in status || 'error' in status.receipt ? 'alert' : 'status'}>{statusText(status, folders, locale)}</p>}
      {form && structured && <CompanyForm {...form} />}
    </nav>
  );
}

export function Desk({ api, locale = 'zh' }: { api: MailApi; locale?: Locale }) {
  const [desk, setDesk] = useState<DeskState>();
  const [error, setError] = useState<CommandError>();
  const [choosing, setChoosing] = useState(false);
  const [selectedRoleId, setSelectedRoleId] = useState<string>();
  const text = words[locale];

  const take = (outcome: Outcome<DeskState>) => {
    if (outcome.ok) setDesk(outcome.value);
    setError(outcome.ok ? undefined : outcome.error);
  };

  const load = () => void api.current().then(take);

  useEffect(load, [api]);

  async function choose() {
    setChoosing(true);
    try {
      take(await api.chooseWorkspace());
    } finally {
      setChoosing(false);
    }
  }

  const roles = desk?.company?.roles ?? [];
  const selected = roles.find(role => role.address.roleId === selectedRoleId);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 16, padding: 16 }}>
      <aside>
        <p>{text.instance} {desk?.instanceId ?? '…'}</p>
        {desk?.workspacePath && <p>{text.workspace} {desk.workspacePath}</p>}
        <Roster roles={roles} selectedRoleId={selectedRoleId} locale={locale} onSelect={setSelectedRoleId} />
      </aside>
      <main>
        {error && <p role="alert">{errorMessage(error, locale)}</p>}
        {!desk ? (error ? <button type="button" onClick={load}>{text.retry}</button> : <p>{text.loading}</p>)
          : !desk.company ? (
            <p>
              {text.noWorkspace} <button type="button" disabled={choosing} onClick={() => void choose()}>{text.choose}</button>
            </p>
          )
          : selected ? <Chat key={selected.address.roleId} api={api} role={selected} roles={roles} locale={locale} />
          : <p>{text.pick}</p>}
      </main>
    </div>
  );
}
