import { useState } from 'react';
import { Bot } from 'lucide-react';
import { useActions, type AgentStatus, type BusinessSettingsView, type SidebarView } from '../../../../features/desk/index.js';
import { useAgentIcons } from '../../../../shared/api/index.js';
import { Shell } from '../../shell/Shell.js';
import { Button, TextInput } from '../../ui/controls.js';
import { Field, useCheck } from '../../ui/Field.js';
import { Empty, StatusMark } from '../../ui/parts.js';
import { statusLabel } from '../org/status.js';
import { Block, Entry } from '../settings/SettingsDialog.js';
import { show } from '../settings/Usage.js';
import settings from '../settings/Settings.module.css';
import styles from './Business.module.css';

/** 成员一行的标记：等你、在干活两种，和侧栏同一种图形，不写字 */
function Mark({ status }: { status: AgentStatus | undefined }) {
  if (status === 'waiting' || status === 'running') return <StatusMark status={status} label={statusLabel[status]} />;
  return null;
}

function Logo({ harness, avatar }: { harness: string | undefined; avatar?: string | undefined }) {
  const icons = useAgentIcons();
  const src = avatar ?? (harness ? icons[harness as keyof typeof icons] : undefined);
  return <span className={settings['logo']}>{src ? <img src={src} alt="" /> : <Bot size={16} strokeWidth={1.75} />}</span>;
}

/** 基本：名称（就地改、保存）、默认工作目录（“管理…”开业务设置 › 工作目录）、本业务预算（只显示，“调整…”去世界设置 › 用量，钱的刹车一处改） */
function Basics({ view }: { view: BusinessSettingsView }) {
  const act = useActions();
  const check = useCheck();
  const [name, setName] = useState(view.name);
  const missing = name.trim() ? undefined : '请输入名称';
  const root = view.roots.find((r) => r.preferred) ?? view.roots[0];
  const b = view.budget;
  return (
    <Block title="基本">
      <div className={settings['form']}>
        <Field label="名称" error={check.show(missing)}>
          <TextInput value={name} placeholder="未命名" invalid={!!check.show(missing)} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className={settings['actions']}>
          <Button variant="primary" disabled={name.trim() === view.name} onClick={() => check.submit([missing], () => act?.engine({ kind: 'business.rename', businessId: view.id, name: name.trim() }))}>
            保存
          </Button>
        </div>
      </div>
      <Entry sub={root ? root.path : '暂无目录'} end={<Button variant="soft" onClick={() => act?.business({ id: view.id, section: 'folders' })}>管理…</Button>}>
        工作目录
      </Entry>
      <Entry
        sub={b ? `已用 ${show(b, b.used)}${b.reserved > 0 ? ` + ${show(b, b.reserved)} 进行中` : ''} · 上限 ${b.limit !== undefined ? show(b, b.limit) : '不限'}` : (view.errors.budget ?? '暂无数据')}
        end={<Button variant="soft" onClick={() => act?.company('usage')}>调整…</Button>}
      >
        预算
      </Entry>
    </Block>
  );
}

/** 成员：岗位（负责人在前，按上下级排，同侧栏二级页）和临时 Worker；“对话”进那个人的对话 */
function Members({ view }: { view: BusinessSettingsView }) {
  const act = useActions();
  const { roles, workers } = view.members;
  const talk = (id: string, name: string) => (
    <Button variant="soft" aria-label={`和${name}对话`} onClick={() => act?.open(id)}>
      对话
    </Button>
  );
  return (
    <Block title="成员">
      {roles.length || workers.length ? (
        <>
          {roles.map((r) => (
            <Entry
              key={r.id}
              lead={<Logo harness={r.harness} avatar={r.avatar} />}
              sub={[r.leader && '负责人', r.supervisor && `上级 ${r.supervisor.name}`].filter(Boolean).join(' · ') || undefined}
              end={
                <>
                  <Mark status={r.status} />
                  {talk(r.id, r.name)}
                </>
              }
            >
              {r.name}
            </Entry>
          ))}
          {workers.map((x) => (
            <Entry
              key={x.id}
              lead={<Logo harness={x.harness} avatar={x.avatar} />}
              sub={`临时 Worker · ${x.parent.name}派出`}
              end={
                <>
                  <Mark status={x.status} />
                  {talk(x.id, x.name)}
                </>
              }
            >
              {x.name}
            </Entry>
          ))}
        </>
      ) : (
        <Entry sub="暂无成员" />
      )}
    </Block>
  );
}

/**
 * 业务页（老板 2026-12-08：“点击业务，进入之后，业务这个选项卡还是在的，然后打开的是业务页，业务页可以加一些东西，比如基本信息、基本设置这些”）。
 * 侧栏进业务二级页的同时主区打开它，不再直接进 Leader 的对话；从业务里返回首页，主区换成这个业务的业务页、首页上这一行选中，
 * 不会出现侧栏已经看不见 Leader、右边还开着 Leader 对话的情况。
 * 页头：业务名 + “业务设置…”（凭据、业务规则、修改记录在弹窗里）。下面两组：基本、成员。和基础版同一份数据（businessSettingsView）。
 */
export function BusinessPage({ sidebar, view }: { sidebar: SidebarView; view: BusinessSettingsView }) {
  const act = useActions();
  const kind = view.kindLabel;
  const name = view.name || `未命名${kind}`;
  return (
    <Shell
      sidebar={sidebar}
      page="business"
      title={view.missing ? kind : name}
      {...(view.missing ? {} : { actions: <Button variant="soft" onClick={() => act?.business({ id: view.id, section: 'basics' })}>{`${kind}设置…`}</Button> })}
    >
      <div className={styles['scroll']} data-ui-frame="business">
        {view.missing ? (
          <Empty>{`这个${kind}已归档或不存在`}</Empty>
        ) : (
          <div className={styles['column']}>
            {/* 名称改了以后按新名字重挂，输入框里是新名字 */}
            <Basics key={`${view.id}:${view.name}`} view={view} />
            <Members view={view} />
          </div>
        )}
      </div>
    </Shell>
  );
}
