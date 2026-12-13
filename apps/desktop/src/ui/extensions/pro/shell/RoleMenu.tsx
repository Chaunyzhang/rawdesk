import { useState, type MouseEvent } from 'react';
import { closeEffect, useActions, useWorkerClosePreview } from '../../../features/desk/index.js';
import { Ask } from '../ui/Ask.js';
import { TextInput, Select } from '../ui/controls.js';
import { anchorOf, Menu, type Anchor, type MenuEntry } from '../ui/Menu.js';
import { Field, useCheck } from '../ui/Field.js';

/** 菜单要知道的这个岗位的事 */
export interface RoleTarget {
  id: string;
  name: string;
  paused: boolean;
  /** 临时 Worker：能收回，不能派 Worker、不能归档 */
  worker?: boolean;
  /** 派临时 Worker 时默认参照的岗位 ID（RoleSettings.defaultHelperRoleId） */
  defaultHelperRoleId?: string | undefined;
}

/**
 * 一个岗位的菜单：岗位设置、暂停 / 恢复派活、重开会话、派临时 Worker、收回、归档（和 CSS 版同一组动作）。
 * 返回打开菜单的两种方式（按钮点击、右键）和要画出来的菜单与小弹窗。
 */
export function useRoleMenu(target: RoleTarget, templates: { id: string; name: string }[]) {
  const act = useActions();
  const [at, setAt] = useState<Anchor>();
  const [dialog, setDialog] = useState<'spawn' | 'archive' | 'close'>();
  const impact = useWorkerClosePreview(dialog === 'close' ? target.id : undefined);
  const entries: MenuEntry[] = [
    {
      label: '岗位设置…',
      onSelect: () => {
        act?.open(target.id);
        act?.roleSettings('basics');
      },
    },
    target.paused
      ? { label: '恢复', onSelect: () => act?.engine({ kind: 'role.resume', roleId: target.id }) }
      : { label: '暂停', onSelect: () => act?.engine({ kind: 'role.pause', roleId: target.id }) },
    { label: '重置会话', onSelect: () => act?.engine({ kind: 'role.reset', roleId: target.id }) },
    ...(target.worker
      ? ['gap' as const, { label: '收回 Worker…', danger: true, onSelect: () => setDialog('close') }]
      : [{ label: '派出临时 Worker…', onSelect: () => setDialog('spawn') }, 'gap' as const, { label: '归档岗位…', danger: true, onSelect: () => setDialog('archive') }]),
  ];
  const open = (e: MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    setAt(at ? undefined : anchorOf(e.currentTarget));
  };
  const context = (e: MouseEvent) => {
    e.preventDefault();
    setAt({ x: e.clientX, y: e.clientY });
  };
  const layer = (
    <>
      <Menu label={`${target.name}的菜单`} anchor={at} entries={entries} onClose={() => setAt(undefined)} />
      <SpawnAsk open={dialog === 'spawn'} target={target} templates={templates} onClose={() => setDialog(undefined)} />
      <Ask
        open={dialog === 'archive'}
        title={`归档 ${target.name}`}
        confirm="归档"
        danger
        onClose={() => setDialog(undefined)}
        onConfirm={() => {
          act?.engine({ kind: 'org.archive', subject: { kind: 'role', id: target.id } });
          setDialog(undefined);
        }}
      >
        <p>归档后不再接收任务，并从侧栏和架构中移除。</p>
      </Ask>
      {/* 收回 = 引擎的 occupancy.close：Worker 归档、会话结束；对话、做过的事、纠偏都留档（Atom-97），不是删除 */}
      <Ask
        open={dialog === 'close'}
        title={`收回 ${target.name}`}
        confirm="收回"
        danger
        onClose={() => setDialog(undefined)}
        onConfirm={() => {
          act?.engine({ kind: 'worker.close', roleId: target.id });
          setDialog(undefined);
        }}
      >
        <p role="status">{impact}</p>
        <p>{closeEffect}</p>
      </Ask>
    </>
  );
  return { open, context, active: !!at, layer };
}

/** 派一个临时 Worker：叫什么 + 照哪个岗位（默认取发起岗位的默认帮手；没设时不预选，由老板自己挑。每次打开从头填，缺项点了才标） */
function SpawnAsk({ open, target, templates, onClose }: { open: boolean; target: RoleTarget; templates: { id: string; name: string }[]; onClose: () => void }) {
  const act = useActions();
  const check = useCheck();
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('');
  const helper = target.defaultHelperRoleId && templates.some((t) => t.id === target.defaultHelperRoleId) ? target.defaultHelperRoleId : '';
  const pick = template || helper;
  const errors = { name: name.trim() ? undefined : '请输入名称', pick: pick ? undefined : templates.length ? '请选择参照岗位' : '暂无可参照的岗位' };
  const close = () => {
    setName('');
    setTemplate('');
    onClose();
  };
  return (
    <Ask
      open={open}
      title="派出临时 Worker"
      confirm="派出"
      onClose={close}
      onConfirm={() =>
        check.submit([errors.name, errors.pick], () => {
          act?.engine({ kind: 'worker.spawn', parentRoleId: target.id, displayName: name.trim(), baseRoleId: pick });
          close();
        })
      }
    >
      <Field label="名称" error={check.show(errors.name)}>
        <TextInput autoFocus value={name} invalid={!!check.show(errors.name)} placeholder="例如 资料检索" onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="参照岗位" error={check.show(errors.pick)}>
        <Select value={pick} onChange={(e) => setTemplate(e.target.value)}>
          {!pick && (
            <option value="" disabled>
              请选择
            </option>
          )}
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </Select>
      </Field>
    </Ask>
  );
}
