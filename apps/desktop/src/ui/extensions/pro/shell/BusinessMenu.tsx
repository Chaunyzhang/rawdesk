import { useEffect, useState, type MouseEvent } from 'react';
import {
  DEFAULT_NODE_KIND_LABEL,
  nodeKindDisplayName,
  useActions,
  type TemplateInfo,
  type TemplateNodeKindInfo,
  type TemplateRoleKindInfo,
} from '../../../features/desk/index.js';
import { Ask } from '../ui/Ask.js';
import { Select, TextInput } from '../ui/controls.js';
import { anchorOf, Menu, type Anchor, type MenuEntry } from '../ui/Menu.js';
import { Field, useCheck } from '../ui/Field.js';

/** 选“放在哪、上级是谁”要的组织：世界直属岗位 + 每个组织和它的节点、岗位（侧栏、架构页的数据都是这个形状，和基础版同一份） */
export interface OrgPick {
  top: readonly { id: string; name: string }[];
  orgs: readonly {
    id: string;
    kind: 'org' | 'node';
    name?: string | undefined;
    nodes: readonly { id: string; name?: string | undefined; kindLabel: string; carriesBudget: boolean; carriesCredentials: boolean }[];
    roles: readonly { id: string; name: string }[];
    canEditSupervisor?: boolean;
  }[];
}

/** 菜单对着的组织或层（侧栏组织行、架构页组织框头） */
export interface MenuTarget {
  id: string;
  kind: 'org' | 'node';
  name: string;
  /** “设置…”打开哪个节点的设置：只有一个节点的组织、或层本身才有 */
  settingsNodeId?: string;
  /** 节点类别名（模板给的；拿不到时为“节点”） */
  kindLabel?: string;
  /** 所属组织 */
  orgId?: string;
  orgName?: string;
  /** 组织所用的模板还在、能用：能按模板种类加层、加岗位；不在时“新建岗位…”走通用建岗 */
  templateInstalled: boolean;
  allowedNodeKinds: readonly TemplateNodeKindInfo[];
  allowedRoleKinds: readonly TemplateRoleKindInfo[];
}

/** 一个组织（或没归组织的独立节点）对应的菜单对象（同基础版 pages/Sidebar 的 menuTargetOfOrg） */
export function menuTargetOf(group: {
  id: string;
  kind: 'org' | 'node';
  name: string | undefined;
  templateInstalled: boolean;
  allowedNodeKinds: readonly TemplateNodeKindInfo[];
  allowedRoleKinds: readonly TemplateRoleKindInfo[];
  nodes: readonly { id: string; kindLabel: string }[];
}): MenuTarget {
  const name = group.name ?? (group.kind === 'org' ? '未命名组织' : `未命名${DEFAULT_NODE_KIND_LABEL}`);
  const single = group.kind === 'node' ? group.nodes[0] : group.nodes.length === 1 ? group.nodes[0] : undefined;
  return {
    id: group.id,
    kind: group.kind,
    name,
    ...(single ? { settingsNodeId: single.id, kindLabel: single.kindLabel } : {}),
    ...(group.kind === 'org' ? { orgId: group.id, orgName: name } : {}),
    templateInstalled: group.templateInstalled,
    allowedNodeKinds: group.allowedNodeKinds,
    allowedRoleKinds: group.allowedRoleKinds,
  };
}

type MenuDialog = { kind: 'node'; nodeKind: TemplateNodeKindInfo } | { kind: 'templateRole' } | { kind: 'role' } | { kind: 'archive' };

/**
 * 一个组织或层的菜单（和基础版同一组动作）：
 *   - 只有一个节点时：<类别>设置…；
 *   - 模板能用时：按模板允许挂在这里的种类“新建<层种类>…”，和“新建岗位…”（按岗位种类）；模板卸了或没模板时，“新建岗位…”走通用建岗；
 *   - 归档组织… / 归档<类别>…。
 * 侧栏组织行和架构页组织框头共用同一份；返回打开菜单的两种方式（按钮点击、右键）和要画出来的菜单与小弹窗。
 */
export function useBusinessMenu(target: MenuTarget, org: OrgPick) {
  const act = useActions();
  const [at, setAt] = useState<Anchor>();
  const [dialog, setDialog] = useState<MenuDialog>();
  const nodeLabel = target.kindLabel || DEFAULT_NODE_KIND_LABEL;
  const orgId = target.orgId ?? (target.kind === 'org' ? target.id : '');
  const orgName = target.orgName ?? target.name;
  const add: MenuEntry[] = target.templateInstalled
    ? [
        ...target.allowedNodeKinds.map((nk) => ({ label: `新建${nodeKindDisplayName(nk)}…`, onSelect: () => setDialog({ kind: 'node', nodeKind: nk }) })),
        ...(target.allowedRoleKinds.length > 0 ? [{ label: '新建岗位…', onSelect: () => setDialog({ kind: 'templateRole' }) }] : []),
      ]
    : [{ label: '新建岗位…', onSelect: () => setDialog({ kind: 'role' }) }];
  const settingsNodeId = target.settingsNodeId;
  const entries: MenuEntry[] = [
    ...(settingsNodeId ? [{ label: `${nodeLabel}设置…`, onSelect: () => act?.business({ id: settingsNodeId, section: 'basics' }) }] : []),
    ...add,
    'gap',
    { label: target.kind === 'org' ? '归档组织…' : `归档${nodeLabel}…`, danger: true, onSelect: () => setDialog({ kind: 'archive' }) },
  ];
  const open = (e: MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    setAt(at ? undefined : anchorOf(e.currentTarget));
  };
  const context = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setAt({ x: e.clientX, y: e.clientY });
  };
  const close = () => setDialog(undefined);
  const layer = (
    <>
      <Menu label={`${target.name}的菜单`} anchor={at} entries={entries} onClose={() => setAt(undefined)} />
      <AddNodeAsk
        open={dialog?.kind === 'node'}
        orgId={orgId}
        {...(target.kind === 'node' ? { parentNodeId: target.id } : {})}
        nodeKind={dialog?.kind === 'node' ? dialog.nodeKind : undefined}
        where={target.kind === 'node' ? `所属${nodeLabel}：${target.name}` : `所属组织：${orgName}`}
        onClose={close}
      />
      <AddTemplateRoleAsk
        open={dialog?.kind === 'templateRole'}
        orgId={orgId}
        {...(target.kind === 'node' ? { nodeId: target.id } : {})}
        roleKinds={target.allowedRoleKinds}
        where={target.kind === 'node' ? `所在${nodeLabel}：${target.name}` : `所属组织：${orgName}`}
        onClose={close}
      />
      <AddRoleAsk open={dialog?.kind === 'role'} org={org} orgId={orgId || target.id} onClose={close} />
      <Ask
        open={dialog?.kind === 'archive'}
        title={`归档 ${target.name}`}
        confirm="归档"
        danger
        onClose={close}
        onConfirm={() => {
          act?.engine({ kind: 'org.archive', subject: { kind: target.kind, id: target.id } });
          close();
        }}
      >
        <p>{target.kind === 'org' ? '归档后不在侧栏和架构中显示；其中的节点、岗位和历史记录都会保留。' : '归档后不在侧栏和架构中显示；其中的岗位需单独归档。'}</p>
      </Ask>
    </>
  );
  return { open, context, active: !!at, layer };
}

/** 按模板种类在组织或某一层下加一层：填名字（种类在菜单里已选好） */
function AddNodeAsk({
  open,
  orgId,
  parentNodeId,
  nodeKind,
  where,
  onClose,
}: {
  open: boolean;
  orgId: string;
  parentNodeId?: string;
  nodeKind: TemplateNodeKindInfo | undefined;
  where: string;
  onClose: () => void;
}) {
  const act = useActions();
  const check = useCheck();
  const [name, setName] = useState('');
  const label = nodeKind ? nodeKindDisplayName(nodeKind) : DEFAULT_NODE_KIND_LABEL;
  const missing = name.trim() ? undefined : `请输入${label}名称`;
  const close = () => {
    setName('');
    onClose();
  };
  return (
    <Ask
      open={open}
      title={`新建${label}`}
      confirm="创建"
      onClose={close}
      onConfirm={() =>
        check.submit([missing], () => {
          if (nodeKind) act?.engine({ kind: 'org.addNode', orgId, nodeKind: nodeKind.kind, name: name.trim(), ...(parentNodeId ? { parentNodeId } : {}), kindLabel: label });
          close();
        })
      }
    >
      <p>{where}</p>
      <Field label="名称" error={check.show(missing)}>
        <TextInput autoFocus value={name} invalid={!!check.show(missing)} onChange={(e) => setName(e.target.value)} />
      </Field>
    </Ask>
  );
}

/** 按模板种类在组织或某一层里加岗位：选种类，名字可不填（不填用种类名）；上下级和默认帮手由模板在引擎里连好 */
function AddTemplateRoleAsk({
  open,
  orgId,
  nodeId,
  roleKinds,
  where,
  onClose,
}: {
  open: boolean;
  orgId: string;
  nodeId?: string;
  roleKinds: readonly TemplateRoleKindInfo[];
  where: string;
  onClose: () => void;
}) {
  const act = useActions();
  const check = useCheck();
  const [picked, setPicked] = useState('');
  const [name, setName] = useState('');
  const kind = roleKinds.find((rk) => rk.kind === picked) ?? roleKinds[0];
  const missing = kind ? undefined : '请选择岗位种类';
  const close = () => {
    setPicked('');
    setName('');
    onClose();
  };
  return (
    <Ask
      open={open}
      title="新建岗位"
      confirm="创建"
      onClose={close}
      onConfirm={() =>
        check.submit([missing], () => {
          const trimmed = name.trim();
          if (kind) act?.engine({ kind: 'org.addTemplateRole', orgId, roleKind: kind.kind, ...(nodeId ? { nodeId } : {}), ...(trimmed ? { name: trimmed } : {}), roleKindLabel: kind.displayName });
          close();
        })
      }
    >
      <p>{where}</p>
      <Field label="岗位种类" hint={kind?.responsibility || undefined} error={check.show(missing)}>
        <Select value={kind?.kind ?? ''} onChange={(e) => setPicked(e.target.value)}>
          {roleKinds.map((rk) => (
            <option key={rk.kind} value={rk.kind}>
              {rk.displayName}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="岗位名称">
        <TextInput autoFocus value={name} placeholder={kind ? `留空默认「${kind.displayName}」` : undefined} onChange={(e) => setName(e.target.value)} />
      </Field>
    </Ask>
  );
}

/**
 * 通用新建岗位（世界直属，或模板卸了的组织）：所属组织、所属范围（承载预算或凭据的节点）、上级、名称、职责。
 * 上级跟着“所属组织”换：那个组织的岗位 + 世界直属岗位（组织的模板允许改上下级时才有这一项）；从组织菜单打开时已选好这个组织。
 * 每次打开从头填，缺项点了才标。
 */
export function AddRoleAsk({ open, org, orgId = '', onClose }: { open: boolean; org: OrgPick; orgId?: string; onClose: () => void }) {
  const act = useActions();
  const check = useCheck();
  const [name, setName] = useState('');
  const [duty, setDuty] = useState('');
  const [where, setWhere] = useState<string>();
  const [scope, setScope] = useState<string>();
  const [boss, setBoss] = useState('');
  const place = org.orgs.find((o) => o.id === (where ?? orgId));
  const scopes = place?.kind === 'org' ? place.nodes.filter((n) => n.carriesBudget || n.carriesCredentials) : [];
  const node = place?.kind === 'node' ? place.id : (scope ?? scopes[0]?.id ?? '');
  const canBoss = place?.canEditSupervisor === true;
  const bosses = [...(place?.roles ?? []), ...org.top];
  const errors = { name: name.trim() ? undefined : '请输入名称', duty: duty.trim() ? undefined : '请输入职责' };
  const close = () => {
    setName('');
    setDuty('');
    setWhere(undefined);
    setScope(undefined);
    setBoss('');
    onClose();
  };
  return (
    <Ask
      open={open}
      title="新建岗位"
      confirm="创建"
      onClose={close}
      onConfirm={() =>
        check.submit([errors.name, errors.duty], () => {
          act?.engine({
            kind: 'org.addRole',
            ...(place?.kind === 'org' ? { orgId: place.id } : {}),
            ...(node ? { nodeId: node } : {}),
            name: name.trim(),
            responsibility: duty.trim(),
            ...(canBoss && boss ? { supervisorId: boss } : {}),
          });
          close();
        })
      }
    >
      <Field label="所属组织">
        <Select
          value={place?.id ?? ''}
          onChange={(e) => {
            setWhere(e.target.value);
            setScope(undefined);
            setBoss('');
          }}
        >
          <option value="">世界直属</option>
          {org.orgs.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name ?? '未命名组织'}
            </option>
          ))}
        </Select>
      </Field>
      {scopes.length > 0 && (
        <Field label="所属范围">
          <Select value={node} onChange={(e) => setScope(e.target.value)}>
            <option value="">世界范围</option>
            {scopes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name ? `${n.name}（${n.kindLabel}）` : n.kindLabel}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {canBoss && (
        <Field label="上级">
          <Select value={boss} onChange={(e) => setBoss(e.target.value)}>
            <option value="">无</option>
            {bosses.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <Field label="名称" error={check.show(errors.name)}>
        <TextInput autoFocus value={name} invalid={!!check.show(errors.name)} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="职责" error={check.show(errors.duty)}>
        <TextInput value={duty} invalid={!!check.show(errors.duty)} onChange={(e) => setDuty(e.target.value)} />
      </Field>
    </Ask>
  );
}

/**
 * 新建组织（侧栏顶上的“＋”和架构页的“新建组织”共用）：选一个已安装、能用的组织模板，填组织名。
 * 没有能用的模板时说明，确认钮换成“前往模板设置”。
 */
export function AddOrgAsk({
  open,
  templates,
  loaded = true,
  error,
  onClose,
}: {
  open: boolean;
  templates: readonly TemplateInfo[];
  loaded?: boolean | undefined;
  error?: string | undefined;
  onClose: () => void;
}) {
  const act = useActions();
  const check = useCheck();
  const [picked, setPicked] = useState('');
  const [name, setName] = useState('');
  useEffect(() => {
    if (open) act?.refreshTemplates();
  }, [act, open]);
  const template = templates.find((t) => t.id === picked) ?? templates[0];
  const missing = name.trim() ? undefined : '请输入组织名称';
  const close = () => {
    setPicked('');
    setName('');
    onClose();
  };
  if (!template) {
    return (
      <Ask
        open={open}
        title="新建组织"
        confirm="前往模板设置"
        onClose={close}
        onConfirm={() => {
          close();
          act?.settings('templates');
        }}
      >
        <p>{error ? `无法读取模板列表：${error}` : !loaded ? '正在读取可用模板…' : '当前暂无可用的组织模板。请先在设置中安装模板或装回已卸载的预装模板，再新建组织。'}</p>
      </Ask>
    );
  }
  return (
    <Ask
      open={open}
      title="新建组织"
      confirm="创建"
      onClose={close}
      onConfirm={() =>
        check.submit([missing], () => {
          act?.engine({ kind: 'org.create', templateId: template.id, name: name.trim() });
          close();
        })
      }
    >
      <Field label="模板" hint={template.description || undefined}>
        <Select value={template.id} onChange={(e) => setPicked(e.target.value)}>
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.version ? `${t.name}（v${t.version}）` : t.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="组织名称" error={check.show(missing)}>
        <TextInput
          autoFocus
          value={name}
          invalid={!!check.show(missing)}
          placeholder={template.defaultName ? `例如 ${template.defaultName}` : undefined}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
    </Ask>
  );
}
