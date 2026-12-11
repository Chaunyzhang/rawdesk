import { Ellipsis } from 'lucide-react';
import { useState } from 'react';
import { useActions, type AssignmentDetailView } from '../../../../features/desk/index.js';
import { Ask } from '../../ui/Ask.js';
import { IconButton, Select, TextArea, TextInput } from '../../ui/controls.js';
import { Field, useCheck } from '../../ui/Field.js';
import { anchorOf, Menu, type Anchor, type MenuEntry } from '../../ui/Menu.js';

type Which = 'transfer' | 'rework' | 'withdraw';

/**
 * 任务的“⋯”（和 CSS 版同一组）：转派…、退回返工…（交过货才有）、撤回任务…。
 * 老板以派单那个岗位的名义做；单撤回了就不出这个菜单。返回按钮和要画的菜单、小弹窗。
 */
export function useAssignmentMenu(detail: AssignmentDetailView) {
  const act = useActions();
  const [at, setAt] = useState<Anchor>();
  const [dialog, setDialog] = useState<Which>();
  const id = detail.assignmentId;
  if (!act || !id || detail.none || detail.status === 'withdrawn') return { button: undefined, layer: undefined };
  const entries: MenuEntry[] = [
    { label: '转派…', onSelect: () => setDialog('transfer') },
    ...(detail.deliveries.length ? [{ label: '退回返工…', onSelect: () => setDialog('rework') }] : []),
    'gap',
    { label: '撤回任务…', danger: true, onSelect: () => setDialog('withdraw') },
  ];
  const close = () => setDialog(undefined);
  const button = <IconButton icon={Ellipsis} label="任务操作" aria-haspopup="menu" aria-expanded={!!at} onClick={(e) => setAt(at ? undefined : anchorOf(e.currentTarget))} />;
  const layer = (
    <>
      <Menu label="任务操作" anchor={at} entries={entries} onClose={() => setAt(undefined)} />
      <Transfer key={`t${dialog}`} open={dialog === 'transfer'} id={id} targets={detail.targets} onClose={close} />
      <Rework key={`r${dialog}`} open={dialog === 'rework'} id={id} who={detail.claimant} onClose={close} />
      <Withdraw key={`w${dialog}`} open={dialog === 'withdraw'} id={id} onClose={close} />
    </>
  );
  return { button, layer };
}

/** 转派：转给谁（除了现在接单的以外的岗位）+ 理由 */
function Transfer({ open, id, targets, onClose }: { open: boolean; id: string; targets: AssignmentDetailView['targets']; onClose: () => void }) {
  const act = useActions();
  const check = useCheck();
  const [to, setTo] = useState(targets[0]?.id ?? '');
  const [reason, setReason] = useState('');
  const errors = { to: to ? undefined : '暂无可转交的岗位', reason: reason.trim() ? undefined : '请输入原因' };
  return (
    <Ask
      open={open}
      title="转派任务"
      confirm="转派"
      onClose={onClose}
      onConfirm={() =>
        check.submit([errors.to, errors.reason], () => {
          act?.engine({ kind: 'assignment.transfer', assignmentId: id, toRoleId: to, reason: reason.trim() });
          onClose();
        })
      }
    >
      <Field label="转派给" error={check.show(errors.to)}>
        <Select value={to} onChange={(e) => setTo(e.target.value)}>
          {targets.length ? (
            targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))
          ) : (
            <option value="">无</option>
          )}
        </Select>
      </Field>
      <Field label="原因" error={check.show(errors.reason)}>
        <TextInput value={reason} invalid={!!check.show(errors.reason)} placeholder="例如 更熟悉这部分代码" onChange={(e) => setReason(e.target.value)} />
      </Field>
    </Ask>
  );
}

/** 打回返工：返工要求，以派单那个岗位的名义发给接单的 */
function Rework({ open, id, who, onClose }: { open: boolean; id: string; who: string; onClose: () => void }) {
  const act = useActions();
  const check = useCheck();
  const [body, setBody] = useState('');
  const missing = body.trim() ? undefined : '请输入返工要求';
  return (
    <Ask
      open={open}
      title="退回返工"
      confirm="退回"
      onClose={onClose}
      onConfirm={() =>
        check.submit([missing], () => {
          act?.engine({ kind: 'assignment.rework', assignmentId: id, body: body.trim() });
          onClose();
        })
      }
    >
      <Field label="返工要求" error={check.show(missing)} hint={who ? `发给 ${who}` : undefined}>
        <TextArea rows={4} value={body} invalid={!!check.show(missing)} onChange={(e) => setBody(e.target.value)} />
      </Field>
    </Ask>
  );
}

/** 撤回：理由 + 后果；撤回后不能恢复 */
function Withdraw({ open, id, onClose }: { open: boolean; id: string; onClose: () => void }) {
  const act = useActions();
  const check = useCheck();
  const [reason, setReason] = useState('');
  const missing = reason.trim() ? undefined : '请输入原因';
  return (
    <Ask
      open={open}
      title="撤回任务"
      confirm="撤回任务"
      danger
      onClose={onClose}
      onConfirm={() =>
        check.submit([missing], () => {
          act?.engine({ kind: 'assignment.withdraw', assignmentId: id, reason: reason.trim() });
          onClose();
        })
      }
    >
      <p>撤回后任务作废、接单岗位停止，无法恢复。</p>
      <Field label="原因" error={check.show(missing)}>
        <TextInput value={reason} invalid={!!check.show(missing)} placeholder="例如 需求已取消" onChange={(e) => setReason(e.target.value)} />
      </Field>
    </Ask>
  );
}
