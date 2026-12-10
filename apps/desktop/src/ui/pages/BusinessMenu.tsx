import { Archive, Blocks, Ellipsis, Settings2, UserPlus } from 'lucide-react';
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
import { DEFAULT_NODE_KIND_LABEL, useActions, type TemplateInfo } from '../features/desk/index.js';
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
  /** 打开节点设置时对应的节点 ID（组织菜单指向主节点，节点菜单指向自身） */
  nodeId?: string;
  /** 节点类别名（由模板提供，拿不到时为“节点”） */
  kindLabel?: string;
  /** 新建岗位时默认所属组织 ID */
  orgId?: string;
}

/**
 * 组织或节点的菜单：节点设置…、新建岗位…、归档…。
 * 侧栏和组织图共用同一份；返回“⋯”按钮、右键处理函数、菜单开没开、要画的菜单和小弹窗。
 */
export function useBusinessMenu(target: MenuTarget, org: OrgPick) {
  const act = useActions();
  const [at, setAt] = useState<MenuAnchor>();
  const [dialog, setDialog] = useState<'role' | 'archive'>();
  const nodeLabel = target.kindLabel || DEFAULT_NODE_KIND_LABEL;
  const entries: MenuEntry[] = [
    ...(target.nodeId
      ? [{ label: `${nodeLabel}设置…`, icon: Settings2, onSelect: () => act?.business({ id: target.nodeId!, section: 'basics' }) }]
      : []),
    { label: '新建岗位…', icon: UserPlus, onSelect: () => setDialog('role') },
    'gap',
    {
      label: target.kind === 'org' ? '归档组织…' : `归档${nodeLabel}…`,
      icon: Archive,
      danger: true,
      onSelect: () => setDialog('archive'),
    },
  ];
  const open = (e: MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    setAt(at ? undefined : anchorOf(e.currentTarget));
  };
  const context = (e: MouseEvent) => {
    e.preventDefault();
    setAt({ x: e.clientX, y: e.clientY });
  };
  const button = <IconButton icon={Ellipsis} label={`${target.name}的菜单`} size="sm" variant="option" aria-haspopup="menu" aria-expanded={!!at} onClick={open} />;
  const defaultOrgId = target.orgId ?? (target.kind === 'org' ? target.id : '');
  const layer = (
    <>
      {at && <Menu label={`${target.name}的菜单`} anchor={at} entries={entries} onClose={() => setAt(undefined)} />}
      {dialog === 'role' && (
        <AddRoleDialog
          org={org}
          orgId={defaultOrgId}
          {...(target.nodeId ? { nodeId: target.nodeId } : {})}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog === 'archive' && (
        <Dialog
          title={`归档 ${target.name}`}
          confirm="归档"
          onClose={() => setDialog(undefined)}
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
  return { button, context, active: !!at, layer };
}

/**
 * 新岗位：所属组织、所属范围（可承载范围的节点）、上级、名称、职责。
 * 上级跟着“所属组织”换：该组织的岗位 + 世界直属岗位；从组织或侧栏当前组织打开时默认选中当前组织。
 */
export function AddRoleDialog({ org, orgId = '', nodeId = '', onClose }: { org: OrgPick; orgId?: string; nodeId?: string; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState('');
  const [duty, setDuty] = useState('');
  const [whereOrg, setWhereOrg] = useState(orgId);
  const pickDefaultNode = (oid: string) => {
    const group = org.orgs.find((o) => o.id === oid);
    if (!group) return '';
    if (group.kind === 'node') return group.id;
    const scopeNode = group.nodes.find((n) => n.carriesBudget || n.carriesCredentials);
    return scopeNode?.id ?? '';
  };
  const [whereNode, setWhereNode] = useState(() => nodeId || pickDefaultNode(orgId));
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
