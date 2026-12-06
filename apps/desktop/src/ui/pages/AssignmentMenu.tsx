import { CornerUpLeft, Ellipsis, Forward, Undo2 } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { anchorOf, Dialog, FormRow, IconButton, Input, Menu, Select, Text, TextArea, useSubmit, type MenuAnchor, type MenuEntry } from '../shared/ui/index.js';
import { useActions, type AssignmentDetailView } from '../features/desk/index.js';

/**
 * 派单与交货的“⋯”（Spec §3 停靠栏 · 派单与交货 · 动作）：转派给别的岗位…、打回返工…（交过货才有）、撤回这张单…。
 * 老板以派单那个岗位的名义做；单撤回了就不出这个菜单。返回按钮和要画的菜单、小弹窗。
 */
export function useAssignmentMenu(detail: AssignmentDetailView) {
  const act = useActions();
  const [at, setAt] = useState<MenuAnchor>();
  const [dialog, setDialog] = useState<'transfer' | 'rework' | 'withdraw'>();
  const id = detail.assignmentId;
  if (!act || !id || detail.none || detail.status === 'withdrawn') return { button: undefined, layer: undefined };
  const entries: MenuEntry[] = [
    { label: '转派给别的岗位…', icon: Forward, onSelect: () => setDialog('transfer') },
    ...(detail.deliveries.length ? [{ label: '打回返工…', icon: CornerUpLeft, onSelect: () => setDialog('rework') }] : []),
    'gap',
    { label: '撤回这张单…', icon: Undo2, danger: true, onSelect: () => setDialog('withdraw') },
  ];
  const close = () => setDialog(undefined);
  const button = (
    <IconButton
      icon={Ellipsis}
      label="这张单的操作"
      size="sm"
      aria-haspopup="menu"
      aria-expanded={!!at}
      onClick={(e: MouseEvent<HTMLElement>) => setAt(at ? undefined : anchorOf(e.currentTarget))}
    />
  );
  const layer = (
    <>
      {at && <Menu label="这张单的操作" anchor={at} entries={entries} onClose={() => setAt(undefined)} />}
      {dialog === 'transfer' && <Transfer id={id} targets={detail.targets} onClose={close} />}
      {dialog === 'rework' && <Rework id={id} who={detail.claimant} onClose={close} />}
      {dialog === 'withdraw' && <Withdraw id={id} onClose={close} />}
    </>
  );
  return { button, layer };
}

/** 转派：转给谁（除了现在接单的以外的岗位）+ 理由 */
function Transfer({ id, targets, onClose }: { id: string; targets: AssignmentDetailView['targets']; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [to, setTo] = useState(targets[0]?.id ?? '');
  const [reason, setReason] = useState('');
  const errors = { to: to ? undefined : '没有别的岗位可转', reason: reason.trim() ? undefined : '要写为什么转' };
  return (
    <Dialog title="转派这张单" confirm="转派" onClose={onClose} onConfirm={() => check.submit([errors.to, errors.reason], () => act?.engine({ kind: 'assignment.transfer', assignmentId: id, toRoleId: to, reason: reason.trim() }))}>
      <FormRow label="转给" error={check.show(errors.to)}>
        <Select label="转给" value={to} options={targets.length ? targets.map((t) => ({ value: t.id, label: t.name })) : [{ value: '', label: '没有别的岗位' }]} onChange={setTo} />
      </FormRow>
      <FormRow label="理由" error={check.show(errors.reason)}>
        <Input label="理由" value={reason} placeholder="比如 它更熟这块代码" onChange={(e) => setReason(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}

/** 打回返工：返工要求，以派单那个岗位的名义发给接单的 */
function Rework({ id, who, onClose }: { id: string; who: string; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [body, setBody] = useState('');
  const missing = body.trim() ? undefined : '要写哪里要返工';
  return (
    <Dialog title="打回返工" confirm="打回去" onClose={onClose} onConfirm={() => check.submit([missing], () => act?.engine({ kind: 'assignment.rework', assignmentId: id, body: body.trim() }))}>
      <FormRow label="返工要求" error={check.show(missing)} hint={who ? `发给 ${who}` : undefined}>
        <TextArea framed label="返工要求" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}

/** 撤回：理由 + 后果；撤回后不能恢复 */
function Withdraw({ id, onClose }: { id: string; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [reason, setReason] = useState('');
  const missing = reason.trim() ? undefined : '要写为什么撤回';
  return (
    <Dialog title="撤回这张单" confirm="撤回这张单" onClose={onClose} onConfirm={() => check.submit([missing], () => act?.engine({ kind: 'assignment.withdraw', assignmentId: id, reason: reason.trim() }))}>
      <Text tone="secondary">撤回后这张单不再算数，接单的停下，不能恢复。</Text>
      <FormRow label="理由" error={check.show(missing)}>
        <Input label="理由" value={reason} placeholder="比如 需求取消了" onChange={(e) => setReason(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}
