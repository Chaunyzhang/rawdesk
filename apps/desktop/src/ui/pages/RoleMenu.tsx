import { Archive, Ellipsis, Pause, Play, RotateCcw, Settings2, UserPlus, UserX } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { anchorOf, Dialog, FormRow, IconButton, Input, Menu, Select, Text, useSubmit, type MenuAnchor, type MenuEntry } from '../shared/ui/index.js';
import { closeEffect, useActions, useWorkerClosePreview } from '../features/desk/index.js';

/** 菜单要知道的这个岗位的事 */
export interface RoleMenuTarget {
  id: string;
  name: string;
  paused: boolean;
  /** 临时 Worker：能收回，不能派 Worker、不能归档 */
  worker?: boolean;
  /** 派临时 Worker 时默认参照的岗位 ID（RoleSettings.defaultHelperRoleId） */
  defaultHelperRoleId?: string;
}

/**
 * 一个岗位的菜单（Spec §3 侧栏 · 岗位菜单）：岗位设置、暂停 / 恢复派活、重开会话、派临时 Worker、收回、归档。
 * 侧栏和架构页共用：返回行尾的“⋯”按钮、右键用的处理函数、菜单开没开，以及要画出来的菜单和小弹窗。
 * 参考 ChatGPT 侧栏对话行悬停出“⋯”、Slack 侧栏右键频道。
 */
export function useRoleMenu(target: RoleMenuTarget, templates: { id: string; name: string }[]) {
  const act = useActions();
  const [at, setAt] = useState<MenuAnchor>();
  const [dialog, setDialog] = useState<'spawn' | 'archive' | 'close'>();
  const impact = useWorkerClosePreview(dialog === 'close' ? target.id : undefined);
  const entries: MenuEntry[] = [
    {
      label: '岗位设置…',
      icon: Settings2,
      onSelect: () => {
        act?.open(target.id);
        act?.roleSettings('basics');
      },
    },
    target.paused
      ? { label: '恢复派活', icon: Play, onSelect: () => act?.engine({ kind: 'role.resume', roleId: target.id }) }
      : { label: '暂停派活', icon: Pause, onSelect: () => act?.engine({ kind: 'role.pause', roleId: target.id }) },
    { label: '重开会话', icon: RotateCcw, onSelect: () => act?.engine({ kind: 'role.reset', roleId: target.id }) },
    ...(target.worker
      ? ['gap' as const, { label: '收回 Worker…', icon: UserX, danger: true, onSelect: () => setDialog('close') }]
      : [
          { label: '派出临时 Worker…', icon: UserPlus, onSelect: () => setDialog('spawn') },
          'gap' as const,
          { label: '归档岗位…', icon: Archive, danger: true, onSelect: () => setDialog('archive') },
        ]),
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
      {dialog === 'spawn' && <SpawnDialog target={target} templates={templates} onClose={() => setDialog(undefined)} />}
      {dialog === 'close' && (
        <Dialog
          title={`收回 ${target.name}`}
          confirm="收回"
          onClose={() => setDialog(undefined)}
          onConfirm={() => act?.engine({ kind: 'worker.close', roleId: target.id })}
        >
          <div role="status">{impact}</div>
          <Text tone="secondary">{closeEffect}</Text>
        </Dialog>
      )}
      {dialog === 'archive' && (
        <Dialog
          title={`归档 ${target.name}`}
          confirm="归档"
          onClose={() => setDialog(undefined)}
          onConfirm={() => act?.engine({ kind: 'org.archive', subject: { kind: 'role', id: target.id } })}
        >
          <Text tone="secondary">归档后不再接活，不在侧栏和架构中显示；历史版本保留。</Text>
        </Dialog>
      )}
    </>
  );
  return { button, context, active: !!at, layer };
}

/** 派出临时 Worker：名称 + 参照岗位（默认取发起岗位的 defaultHelperRoleId；没设时不预选，由老板自己挑） */
export function SpawnDialog({ target, templates, onClose }: { target: RoleMenuTarget; templates: { id: string; name: string }[]; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState('');
  const initial = target.defaultHelperRoleId && templates.some((t) => t.id === target.defaultHelperRoleId) ? target.defaultHelperRoleId : '';
  const [template, setTemplate] = useState(initial);
  const pick = template;
  const errors = {
    name: name.trim() ? undefined : '请输入名称',
    pick: pick ? undefined : (templates.length ? '请选择参照岗位' : '暂无可参照的岗位'),
  };
  return (
    <Dialog
      title={`${target.name}派一个临时 Worker`}
      confirm="派出"
      onClose={onClose}
      onConfirm={() => check.submit([errors.name, errors.pick], () => act?.engine({ kind: 'worker.spawn', parentRoleId: target.id, displayName: name.trim(), baseRoleId: pick }))}
    >
      <FormRow label="名称" error={check.show(errors.name)}>
        <Input label="名称" value={name} placeholder="例如 资料检索" onChange={(e) => setName(e.target.value)} />
      </FormRow>
      <FormRow label="参照岗位" error={check.show(errors.pick)}>
        <Select
          label="参照岗位"
          value={pick}
          placeholder="选择参照岗位"
          options={templates.map((t) => ({ value: t.id, label: t.name }))}
          onChange={setTemplate}
        />
      </FormRow>
    </Dialog>
  );
}
