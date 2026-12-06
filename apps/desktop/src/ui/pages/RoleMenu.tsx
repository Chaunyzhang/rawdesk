import { Archive, Ellipsis, Pause, Play, RotateCcw, Settings2, UserPlus, UserX } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { anchorOf, Dialog, FormRow, IconButton, Input, Menu, Select, Text, useSubmit, type MenuAnchor, type MenuEntry } from '../shared/ui/index.js';
import { useActions } from '../features/desk/index.js';

/** 菜单要知道的这个岗位的事 */
export interface RoleMenuTarget {
  id: string;
  name: string;
  paused: boolean;
  /** 临时 Worker：能收回，不能派 Worker、不能归档 */
  worker?: boolean;
}

/**
 * 一个岗位的菜单（Spec §3 侧栏 · 岗位菜单）：岗位设置、暂停 / 恢复派活、重开会话、派临时 Worker、收回、归档。
 * 侧栏和架构页共用：返回行尾的“⋯”按钮、右键用的处理函数、菜单开没开，以及要画出来的菜单和小弹窗。
 * 参考 ChatGPT 侧栏对话行悬停出“⋯”、Slack 侧栏右键频道。
 */
export function useRoleMenu(target: RoleMenuTarget, templates: { id: string; name: string }[]) {
  const act = useActions();
  const [at, setAt] = useState<MenuAnchor>();
  const [dialog, setDialog] = useState<'spawn' | 'archive'>();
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
      ? ['gap' as const, { label: '收回这个 Worker', icon: UserX, danger: true, onSelect: () => act?.engine({ kind: 'worker.close', roleId: target.id }) }]
      : [
          { label: '派一个临时 Worker…', icon: UserPlus, onSelect: () => setDialog('spawn') },
          'gap' as const,
          { label: '归档这个岗位…', icon: Archive, danger: true, onSelect: () => setDialog('archive') },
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
      {dialog === 'archive' && (
        <Dialog
          title={`归档 ${target.name}`}
          confirm="归档"
          onClose={() => setDialog(undefined)}
          onConfirm={() => act?.engine({ kind: 'org.archive', subject: { kind: 'role', id: target.id } })}
        >
          <Text tone="secondary">归档后它不再接活，也不在侧栏和架构里出现；改动历史还留着。</Text>
        </Dialog>
      )}
    </>
  );
  return { button, context, active: !!at, layer };
}

/** 派一个临时 Worker：叫什么 + 照哪个岗位（每次打开从头填，缺项点了才标） */
function SpawnDialog({ target, templates, onClose }: { target: RoleMenuTarget; templates: { id: string; name: string }[]; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('');
  const pick = template || templates.find((t) => t.id === 'worker')?.id || templates.at(-1)?.id || '';
  const errors = { name: name.trim() ? undefined : '要给它起个名字', pick: pick ? undefined : '还没有可以照的岗位' };
  return (
    <Dialog
      title={`${target.name}派一个临时 Worker`}
      confirm="派出去"
      onClose={onClose}
      onConfirm={() => check.submit([errors.name, errors.pick], () => act?.engine({ kind: 'worker.spawn', parentRoleId: target.id, displayName: name.trim(), presetRoleKey: pick }))}
    >
      <FormRow label="叫什么" error={check.show(errors.name)}>
        <Input label="叫什么" value={name} placeholder="比如 查资料的" onChange={(e) => setName(e.target.value)} />
      </FormRow>
      <FormRow label="照哪个岗位" hint="Worker 照这个岗位的提示词和配置干活" error={check.show(errors.pick)}>
        <Select label="照哪个岗位" value={pick} options={templates.map((t) => ({ value: t.id, label: t.name }))} onChange={setTemplate} />
      </FormRow>
    </Dialog>
  );
}
