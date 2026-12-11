import { Archive, Blocks, Ellipsis, Layers, Plus, Settings2, UserPlus } from 'lucide-react';
import { useEffect, useState, type MouseEvent } from 'react';
import {
  anchorOf,
  Button,
  Dialog,
  FormRow,
  Icon,
  IconButton,
  Input,
  ListRow,
  Menu,
  Select,
  Surface,
  Tag,
  Text,
  useSubmit,
  type MenuAnchor,
  type MenuEntry,
} from '../shared/ui/index.js';
import {
  DEFAULT_NODE_KIND_LABEL,
  nodeKindDisplayName,
  useActions,
  type TemplateInfo,
  type TemplateNodeKindInfo,
  type TemplateRoleKindInfo,
} from '../features/desk/index.js';
import styles from './BusinessMenu.module.css';

/** 选“放在哪、上级是谁”要的组织：世界级岗位 + 每个组织和它的节点、岗位（侧栏、组织图共用） */
export interface OrgPick {
  top: readonly { id: string; name: string }[];
  orgs: readonly {
    id: string;
    kind: 'org' | 'node';
    name?: string | undefined;
    nodes: readonly {
      id: string;
      name?: string | undefined;
      parentId?: string | undefined;
      kind?: string | undefined;
      kindLabel: string;
      carriesBudget: boolean;
      carriesCredentials: boolean;
    }[];
    roles: readonly { id: string; name: string }[];
    primaryNodeId?: string;
    canEditSupervisor?: boolean;
  }[];
}

export interface MenuTarget {
  id: string;
  kind: 'org' | 'node';
  name: string;
  /** 打开节点设置时对应的节点 ID（仅层本身或单层组织提供，与模板添加的 parentNodeId/nodeId 分开） */
  settingsNodeId?: string;
  /** 节点类别名（由模板提供，拿不到时为“节点”） */
  kindLabel?: string;
  /** 所属组织 ID */
  orgId?: string;
  /** 所属组织名（弹窗里展示归属） */
  orgName?: string;
  /** 所属组织的模板当前是否可用（false 时不显示按种类加，“新建岗位…”退回通用建岗） */
  templateInstalled: boolean;
  /** 模板允许挂在此处的层种类（组织下为 parents 含 'org'，某层下为 parents 含该层 kind） */
  allowedNodeKinds: readonly TemplateNodeKindInfo[];
  /** 模板允许放在此处的岗位种类（placedIn 含 'org' 或该层 kind） */
  allowedRoleKinds: readonly TemplateRoleKindInfo[];
}

type BusinessMenuDialog =
  | { kind: 'node'; kinds: readonly TemplateNodeKindInfo[]; initialKind?: string }
  | { kind: 'templateRole' }
  | { kind: 'genericRole' }
  | { kind: 'archive' };

/**
 * 组织或层的“＋”菜单与“⋯”菜单：
 *   - 模板可用时，只列模板允许挂/放在此处的「新建<层种类>…」与「新建岗位…」；
 *   - 模板已卸或无模板时，不显示按种类加，「新建岗位…」走引擎通用建岗并落在当前组织里。
 * 侧栏和组织图共用同一份；返回“＋”按钮、“⋯”按钮、右键处理函数、直接开弹窗方法及弹层。
 */
export function useBusinessMenu(target: MenuTarget, org: OrgPick) {
  const act = useActions();
  const [menuState, setMenuState] = useState<{ kind: 'add' | 'more'; anchor: MenuAnchor }>();
  const [dialog, setDialog] = useState<BusinessMenuDialog>();
  const nodeLabel = target.kindLabel || DEFAULT_NODE_KIND_LABEL;
  const targetOrgId = target.orgId ?? (target.kind === 'org' ? target.id : '');
  const targetOrgName = target.orgName ?? (target.kind === 'org' ? target.name : '');

  const openAddNode = (initialKind?: string) => {
    if (!target.templateInstalled || target.allowedNodeKinds.length === 0) return;
    const picked = initialKind ? target.allowedNodeKinds.find((nk) => nk.kind === initialKind) : undefined;
    setDialog({
      kind: 'node',
      kinds: picked ? [picked] : target.allowedNodeKinds,
      ...(picked ? { initialKind: picked.kind } : {}),
    });
  };

  const openAddRole = () => {
    if (target.templateInstalled) {
      if (target.allowedRoleKinds.length === 0) return;
      setDialog({ kind: 'templateRole' });
      return;
    }
    setDialog({ kind: 'genericRole' });
  };

  const addEntries: MenuEntry[] = target.templateInstalled
    ? [
        ...target.allowedNodeKinds.map((nk) => ({
          label: `新建${nodeKindDisplayName(nk)}…`,
          icon: Layers,
          onSelect: () => openAddNode(nk.kind),
        })),
        ...(target.allowedRoleKinds.length > 0
          ? [{ label: '新建岗位…', icon: UserPlus, onSelect: openAddRole }]
          : []),
      ]
    : [{ label: '新建岗位…', icon: UserPlus, onSelect: openAddRole }];

  const moreEntries: MenuEntry[] = [
    ...(target.settingsNodeId
      ? [{ label: `${nodeLabel}设置…`, icon: Settings2, onSelect: () => act?.business({ id: target.settingsNodeId!, section: 'basics' }) }]
      : []),
    ...addEntries,
    'gap',
    {
      label: target.kind === 'org' ? '归档组织…' : `归档${nodeLabel}…`,
      icon: Archive,
      danger: true,
      onSelect: () => setDialog({ kind: 'archive' }),
    },
  ];

  const toggleMenu = (kind: 'add' | 'more') => (e: MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    setMenuState((prev) => (prev?.kind === kind ? undefined : { kind, anchor: anchorOf(e.currentTarget) }));
  };
  const context = (e: MouseEvent) => {
    e.preventDefault();
    setMenuState({ kind: 'more', anchor: { x: e.clientX, y: e.clientY } });
  };

  const addButton = addEntries.length > 0 ? (
    <IconButton
      icon={Plus}
      label={`在${target.name}中添加`}
      size="sm"
      variant="option"
      aria-haspopup="menu"
      aria-expanded={menuState?.kind === 'add'}
      onClick={toggleMenu('add')}
    />
  ) : null;

  const button = (
    <IconButton
      icon={Ellipsis}
      label={`${target.name}的菜单`}
      size="sm"
      variant="option"
      aria-haspopup="menu"
      aria-expanded={menuState?.kind === 'more'}
      onClick={toggleMenu('more')}
    />
  );

  const closeDialog = () => setDialog(undefined);
  const layer = (
    <>
      {menuState && (
        <Menu
          label={menuState.kind === 'add' ? `在${target.name}中添加` : `${target.name}的菜单`}
          anchor={menuState.anchor}
          entries={menuState.kind === 'add' ? addEntries : moreEntries}
          onClose={() => setMenuState(undefined)}
        />
      )}
      {dialog?.kind === 'node' && (
        <AddNodeDialog
          orgId={targetOrgId}
          orgName={targetOrgName}
          {...(target.kind === 'node' ? { parentNodeId: target.id, parentNodeName: target.name, parentKindLabel: nodeLabel } : {})}
          nodeKinds={dialog.kinds}
          {...(dialog.initialKind ? { initialKind: dialog.initialKind } : {})}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'templateRole' && (
        <AddTemplateRoleDialog
          orgId={targetOrgId}
          orgName={targetOrgName}
          {...(target.kind === 'node' ? { nodeId: target.id, nodeName: target.name, nodeKindLabel: nodeLabel } : {})}
          roleKinds={target.allowedRoleKinds}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'genericRole' && (
        <AddRoleDialog
          org={org}
          orgId={targetOrgId}
          {...(target.kind === 'node' ? { nodeId: target.id } : {})}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'archive' && (
        <Dialog
          title={`归档 ${target.name}`}
          confirm="归档"
          onClose={closeDialog}
          onConfirm={() => act?.engine({ kind: 'org.archive', subject: { kind: target.kind, id: target.id } })}
        >
          <Text tone="secondary">
            {target.kind === 'org'
              ? '归档后不在侧栏和架构中显示；其中的节点、岗位和历史记录都会保留。'
              : '归档后不在侧栏和架构中显示；其中的岗位需单独归档。'}
          </Text>
        </Dialog>
      )}
    </>
  );
  return { addButton, button, context, active: !!menuState, openAddNode, openAddRole, layer };
}

/**
 * 按模板种类往组织或某一层下加层：只列允许挂在这里的层种类（parents 过滤后），填名字，调 templates.addNode。
 */
export function AddNodeDialog({
  orgId,
  orgName,
  parentNodeId,
  parentNodeName,
  parentKindLabel,
  nodeKinds,
  initialKind,
  onClose,
}: {
  orgId: string;
  orgName: string;
  parentNodeId?: string;
  parentNodeName?: string;
  parentKindLabel?: string;
  nodeKinds: readonly TemplateNodeKindInfo[];
  initialKind?: string;
  onClose: () => void;
}) {
  const act = useActions();
  const check = useSubmit();
  const [selectedKind, setSelectedKind] = useState(() => initialKind ?? nodeKinds[0]?.kind ?? '');
  const [name, setName] = useState('');

  const activeKind = nodeKinds.some((nk) => nk.kind === selectedKind) ? selectedKind : (nodeKinds[0]?.kind ?? '');
  const selected = nodeKinds.find((nk) => nk.kind === activeKind);
  const kindLabel = selected ? nodeKindDisplayName(selected) : DEFAULT_NODE_KIND_LABEL;
  const title = nodeKinds.length === 1 ? `新建${kindLabel}` : '新建层';
  const whereText = parentNodeId
    ? `所属${parentKindLabel || DEFAULT_NODE_KIND_LABEL}：${parentNodeName ?? parentNodeId}`
    : `所属组织：${orgName || '未命名组织'}`;

  const errors = {
    kind: activeKind ? undefined : '请选择层种类',
    name: name.trim() ? undefined : `请输入${kindLabel}名称`,
  };

  return (
    <Dialog
      title={title}
      confirm="创建"
      onClose={onClose}
      onConfirm={() =>
        check.submit([errors.kind, errors.name], () =>
          act?.engine({
            kind: 'org.addNode',
            orgId,
            nodeKind: activeKind,
            name: name.trim(),
            ...(parentNodeId ? { parentNodeId } : {}),
            kindLabel,
          }),
        )
      }
    >
      <Text role="caption" tone="secondary">{whereText}</Text>
      {nodeKinds.length > 1 && (
        <FormRow stacked label="层种类" error={check.show(errors.kind)}>
          <Surface variant="rows" className={styles['templateList']}>
            {nodeKinds.map((nk) => (
              <ListRow
                key={nk.kind}
                selected={nk.kind === activeKind}
                leading={<Icon icon={Layers} />}
                onClick={() => setSelectedKind(nk.kind)}
              >
                <Text tone="primary" truncate>{nodeKindDisplayName(nk)}</Text>
              </ListRow>
            ))}
          </Surface>
        </FormRow>
      )}
      <FormRow stacked label="名称" error={check.show(errors.name)}>
        <Input
          label="名称"
          value={name}
          placeholder={`请输入${kindLabel}名称`}
          onChange={(e) => setName(e.target.value)}
        />
      </FormRow>
    </Dialog>
  );
}

/**
 * 按模板种类往组织或某一层里加岗位：只列允许放在这里的岗位种类（placedIn 过滤后），可选填名字，调 templates.addRole。
 * 上下级和默认帮手由模板运行器在引擎里自动连接，弹窗不再让老板手选上级或职责。
 */
export function AddTemplateRoleDialog({
  orgId,
  orgName,
  nodeId,
  nodeName,
  nodeKindLabel,
  roleKinds,
  initialKind,
  onClose,
}: {
  orgId: string;
  orgName: string;
  nodeId?: string;
  nodeName?: string;
  nodeKindLabel?: string;
  roleKinds: readonly TemplateRoleKindInfo[];
  initialKind?: string;
  onClose: () => void;
}) {
  const act = useActions();
  const check = useSubmit();
  const [selectedKind, setSelectedKind] = useState(() => initialKind ?? roleKinds[0]?.kind ?? '');
  const [name, setName] = useState('');

  const activeKind = roleKinds.some((rk) => rk.kind === selectedKind) ? selectedKind : (roleKinds[0]?.kind ?? '');
  const selected = roleKinds.find((rk) => rk.kind === activeKind);
  const whereText = nodeId
    ? `所在${nodeKindLabel || DEFAULT_NODE_KIND_LABEL}：${nodeName ?? nodeId}`
    : `所属组织：${orgName || '未命名组织'}`;
  const errors = { kind: activeKind ? undefined : '请选择岗位种类' };

  return (
    <Dialog
      title="新建岗位"
      confirm="创建"
      onClose={onClose}
      onConfirm={() =>
        check.submit([errors.kind], () => {
          const trimmed = name.trim();
          act?.engine({
            kind: 'org.addTemplateRole',
            orgId,
            roleKind: activeKind,
            ...(nodeId ? { nodeId } : {}),
            ...(trimmed ? { name: trimmed } : {}),
            ...(selected?.displayName ? { roleKindLabel: selected.displayName } : {}),
          });
        })
      }
    >
      <Text role="caption" tone="secondary">{whereText}</Text>
      <FormRow stacked label="岗位种类" error={check.show(errors.kind)}>
        <Surface variant="rows" className={styles['templateList']}>
          {roleKinds.map((rk) => (
            <ListRow
              key={rk.kind}
              selected={rk.kind === activeKind}
              leading={<Icon icon={UserPlus} />}
              onClick={() => setSelectedKind(rk.kind)}
            >
              <Text tone="primary" truncate>{rk.displayName}</Text>
            </ListRow>
          ))}
        </Surface>
        {selected?.responsibility && (
          <div className={styles['tplDetail']}>
            <Text role="caption" tone="secondary">{selected.responsibility}</Text>
          </div>
        )}
      </FormRow>
      <FormRow stacked label="岗位名称">
        <Input
          label="岗位名称"
          value={name}
          placeholder={selected ? `留空默认「${selected.displayName}」` : '请输入岗位名称'}
          onChange={(e) => setName(e.target.value)}
        />
      </FormRow>
    </Dialog>
  );
}

/**
 * 通用新建岗位（用于世界直属岗位，或模板已卸载后的组织）：所属组织、所属范围（可承载范围的节点）、上级、名称、职责。
 * 上级跟着“所属组织”换：该组织的岗位 + 世界直属岗位；从组织或侧栏当前组织打开时默认选中当前组织。
 */
export function AddRoleDialog({ org, orgId = '', nodeId = '', onClose }: { org: OrgPick; orgId?: string; nodeId?: string; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState('');
  const [duty, setDuty] = useState('');
  const [whereOrg, setWhereOrg] = useState(orgId);
  const pickDefaultNode = (oid: string, hintNodeId?: string) => {
    const group = org.orgs.find((o) => o.id === oid);
    if (!group) return '';
    if (group.kind === 'node') return group.id;
    if (hintNodeId) {
      const byId = new Map(group.nodes.map((n) => [n.id, n]));
      let cur = byId.get(hintNodeId);
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (cur.carriesBudget || cur.carriesCredentials) return cur.id;
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      return '';
    }
    const scopeNode = group.nodes.find((n) => n.carriesBudget || n.carriesCredentials);
    return scopeNode?.id ?? '';
  };
  const [whereNode, setWhereNode] = useState(() => pickDefaultNode(orgId, nodeId));
  const [boss, setBoss] = useState('');

  const selectedOrg = org.orgs.find((o) => o.id === whereOrg);
  const scopeNodes = selectedOrg?.kind === 'org' ? selectedOrg.nodes.filter((n) => n.carriesBudget || n.carriesCredentials) : [];
  const canEditSupervisor = selectedOrg?.canEditSupervisor === true;
  const bosses = [...(selectedOrg?.roles ?? []), ...org.top];
  const errors = { name: name.trim() ? undefined : '请输入名称', duty: duty.trim() ? undefined : '请输入职责' };

  return (
    <Dialog
      title="新建岗位"
      confirm="创建"
      onClose={onClose}
      onConfirm={() =>
        check.submit([errors.name, errors.duty], () =>
          act?.engine({
            kind: 'org.addRole',
            ...(selectedOrg?.kind === 'org' ? { orgId: selectedOrg.id } : {}),
            ...(whereNode ? { nodeId: whereNode } : {}),
            name: name.trim(),
            responsibility: duty.trim(),
            ...(canEditSupervisor && boss ? { supervisorId: boss } : {}),
          }),
        )
      }
    >
      <FormRow label="所属组织">
        <Select
          label="所属组织"
          value={whereOrg}
          options={[{ value: '', label: '世界直属' }, ...org.orgs.map((o) => ({ value: o.id, label: o.name ?? '未命名组织' }))]}
          onChange={(next) => {
            setWhereOrg(next);
            setWhereNode(pickDefaultNode(next));
            setBoss('');
          }}
        />
      </FormRow>
      {selectedOrg?.kind === 'org' && scopeNodes.length > 0 && (
        <FormRow label="所属范围">
          <Select
            label="所属范围"
            value={whereNode}
            options={[
              { value: '', label: '世界范围' },
              ...scopeNodes.map((n) => ({
                value: n.id,
                label: n.name ? `${n.name}（${n.kindLabel}）` : n.kindLabel,
              })),
            ]}
            onChange={setWhereNode}
          />
        </FormRow>
      )}
      {canEditSupervisor && (
        <FormRow label="上级">
          <Select label="上级" value={boss} options={[{ value: '', label: '无' }, ...bosses.map((r) => ({ value: r.id, label: r.name }))]} onChange={setBoss} />
        </FormRow>
      )}
      <FormRow label="名称" error={check.show(errors.name)}>
        <Input label="名称" value={name} onChange={(e) => setName(e.target.value)} />
      </FormRow>
      <FormRow label="职责" error={check.show(errors.duty)}>
        <Input label="职责" value={duty} onChange={(e) => setDuty(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}

/**
 * 新建组织：先列出已安装且可用的组织模板（templates.list），选一个、填名字，调 templates.createOrganization。
 * 没有可用模板时说明并提供前往设置装模板的入口。
 */
export function CreateOrgDialog({
  templates,
  loaded = true,
  error,
  onClose,
}: {
  templates: readonly TemplateInfo[];
  loaded?: boolean | undefined;
  error?: string | undefined;
  onClose: () => void;
}) {
  const act = useActions();
  const check = useSubmit();
  const [selectedId, setSelectedId] = useState(() => templates[0]?.id ?? '');
  const [name, setName] = useState('');

  useEffect(() => {
    act?.refreshTemplates();
  }, [act]);

  const activeId = templates.some((t) => t.id === selectedId) ? selectedId : (templates[0]?.id ?? '');
  const selected = templates.find((t) => t.id === activeId);

  if (templates.length === 0) {
    return (
      <Dialog title="新建组织" confirm={null} cancel="关闭" onClose={onClose}>
        {error ? (
          <Text tone="secondary">{`无法读取模板列表：${error}`}</Text>
        ) : !loaded ? (
          <Text tone="secondary">正在读取可用模板…</Text>
        ) : (
          <>
            <Text tone="secondary">当前暂无可用的组织模板。请先在设置中安装模板或装回已卸载的预装模板，再新建组织。</Text>
            <div className={styles['emptyActions']}>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  onClose();
                  act?.settings('templates');
                }}
              >
                前往模板设置…
              </Button>
            </div>
          </>
        )}
      </Dialog>
    );
  }

  const errors = {
    template: activeId ? undefined : '请选择模板',
    name: name.trim() ? undefined : '请输入组织名称',
  };

  return (
    <Dialog
      title="新建组织"
      confirm="创建"
      onClose={onClose}
      onConfirm={() =>
        check.submit([errors.template, errors.name], () =>
          act?.engine({ kind: 'org.create', templateId: activeId, name: name.trim() }),
        )
      }
    >
      <FormRow stacked label="选择模板" error={check.show(errors.template)}>
        <Surface variant="rows" className={styles['templateList']}>
          {templates.map((t) => (
            <ListRow
              key={t.id}
              selected={t.id === activeId}
              leading={<Icon icon={Blocks} />}
              trailing={t.version ? <Tag>{`v${t.version}`}</Tag> : undefined}
              onClick={() => setSelectedId(t.id)}
            >
              <Text tone="primary" truncate>{t.name}</Text>
            </ListRow>
          ))}
        </Surface>
        {selected?.description && (
          <div className={styles['tplDetail']}>
            <Text role="caption" tone="secondary">{selected.description}</Text>
          </div>
        )}
      </FormRow>
      <FormRow stacked label="组织名称" error={check.show(errors.name)}>
        <Input
          label="组织名称"
          value={name}
          placeholder={selected?.defaultName ? `例如 ${selected.defaultName}` : '请输入组织名称'}
          onChange={(e) => setName(e.target.value)}
        />
      </FormRow>
    </Dialog>
  );
}
