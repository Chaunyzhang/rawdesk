import { Archive, Ellipsis, Settings2, UserPlus } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { anchorOf, Dialog, FormRow, IconButton, Input, Menu, Select, Text, useSubmit, type MenuAnchor, type MenuEntry } from '../shared/ui/index.js';
import { useActions } from '../features/desk/index.js';

/** 选“放在哪、上级是谁”要的组织：公司直属岗位 + 每个业务和它的岗位（侧栏、架构页的数据都是这个形状） */
export interface OrgPick {
  top: readonly { id: string; name: string }[];
  businesses: readonly { id: string; name?: string | undefined; roles: readonly { id: string; name: string }[] }[];
}

/**
 * 一个业务的菜单（Spec §3 侧栏 · 业务菜单）：业务设置…、新建岗位…、归档业务…。
 * 侧栏业务组头和架构页业务卡头共用同一份（对象出现在哪，菜单就跟到哪）；返回“⋯”按钮、右键处理函数、菜单开没开、要画的菜单和小弹窗。
 */
export function useBusinessMenu(target: { id: string; name: string }, org: OrgPick) {
  const act = useActions();
  const [at, setAt] = useState<MenuAnchor>();
  const [dialog, setDialog] = useState<'role' | 'archive'>();
  const entries: MenuEntry[] = [
    { label: '业务设置…', icon: Settings2, onSelect: () => act?.business({ id: target.id, section: 'basics' }) },
    { label: '新建岗位…', icon: UserPlus, onSelect: () => setDialog('role') },
    'gap',
    { label: '归档业务…', icon: Archive, danger: true, onSelect: () => setDialog('archive') },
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
  const layer = (
    <>
      {at && <Menu label={`${target.name}的菜单`} anchor={at} entries={entries} onClose={() => setAt(undefined)} />}
      {dialog === 'role' && <AddRoleDialog org={org} business={target.id} onClose={() => setDialog(undefined)} />}
      {dialog === 'archive' && (
        <Dialog
          title={`归档 ${target.name}`}
          confirm="归档"
          onClose={() => setDialog(undefined)}
          onConfirm={() => act?.engine({ kind: 'org.archive', subject: { kind: 'node', id: target.id } })}
        >
          <Text tone="secondary">归档后不在侧栏和架构中显示；其中的岗位需单独归档。</Text>
        </Dialog>
      )}
    </>
  );
  return { button, context, active: !!at, layer };
}

/**
 * 新岗位（Spec §3 架构 · 真数据）：所属业务、上级、名称、职责。
 * 上级跟着“所属业务”换：那个业务的岗位 + 公司直属岗位；从业务菜单打开时“所属业务”已选好这个业务。
 */
export function AddRoleDialog({ org, business = '', onClose }: { org: OrgPick; business?: string; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState('');
  const [duty, setDuty] = useState('');
  const [where, setWhere] = useState(business);
  const [boss, setBoss] = useState('');
  const bosses = [...(org.businesses.find((b) => b.id === where)?.roles ?? []), ...org.top];
  const errors = { name: name.trim() ? undefined : '请输入名称', duty: duty.trim() ? undefined : '请输入职责' };
  return (
    <Dialog
      title="新岗位"
      confirm="创建"
      onClose={onClose}
      onConfirm={() =>
        check.submit([errors.name, errors.duty], () =>
          act?.engine({ kind: 'org.addRole', ...(where ? { businessId: where } : {}), name: name.trim(), responsibility: duty.trim(), ...(boss ? { supervisorId: boss } : {}) }),
        )
      }
    >
      <FormRow label="所属业务">
        <Select
          label="所属业务"
          value={where}
          options={[{ value: '', label: '公司直属' }, ...org.businesses.map((b) => ({ value: b.id, label: b.name ?? '未命名业务' }))]}
          onChange={(next) => {
            setWhere(next);
            setBoss('');
          }}
        />
      </FormRow>
      <FormRow label="上级">
        <Select label="上级" value={boss} options={[{ value: '', label: '无' }, ...bosses.map((r) => ({ value: r.id, label: r.name }))]} onChange={setBoss} />
      </FormRow>
      <FormRow label="名称" error={check.show(errors.name)}>
        <Input label="名称" value={name} onChange={(e) => setName(e.target.value)} />
      </FormRow>
      <FormRow label="职责" error={check.show(errors.duty)}>
        <Input label="职责" value={duty} onChange={(e) => setDuty(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}

/** 新业务：名称（架构页页头、侧栏顶上的“＋”共用） */
export function AddBusinessDialog({ onClose }: { onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState('');
  const missing = name.trim() ? undefined : '请输入名称';
  return (
    <Dialog title="新业务" confirm="创建" onClose={onClose} onConfirm={() => check.submit([missing], () => act?.engine({ kind: 'org.addBusiness', name: name.trim() }))}>
      <FormRow label="名称" error={check.show(missing)}>
        <Input label="名称" value={name} placeholder="例如 网站" onChange={(e) => setName(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}
