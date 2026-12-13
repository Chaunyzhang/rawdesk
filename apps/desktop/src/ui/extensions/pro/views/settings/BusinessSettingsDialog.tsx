import { useState, type ReactNode } from 'react';
import { Bot, BriefcaseBusiness, FolderOpen, History, KeyRound, ScrollText } from 'lucide-react';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import type { WorkspaceRoots } from '@rawdesk/contracts/organization';
import { useActions, type AgentStatus, type BusinessSection, type BusinessSettingsView } from '../../../../features/desk/index.js';
import { Button, Switch, TextArea, TextInput } from '../../ui/controls.js';
import { Empty, StatusMark } from '../../ui/parts.js';
import { statusLabel } from '../org/status.js';
import { useAgentIcons } from '../../../../shared/api/index.js';
import { show } from './Usage.js';
import { Field, useCheck } from '../../ui/Field.js';
import { Block, Entry, Form, Frame, Problem, Revisions, type FrameSection } from './SettingsDialog.js';
import styles from './Settings.module.css';

/** 节点设置的分区（和 CSS 版同一组）：预算在基本里只显示，上限在世界设置 › 用量里改。节点叫什么（业务、部门……）由模板给（kindLabel） */
const sectionsOf = (kind: string): readonly FrameSection<BusinessSection>[] => [
  { key: 'basics', icon: BriefcaseBusiness, label: '基本' },
  { key: 'folders', icon: FolderOpen, label: '工作目录' },
  { key: 'grants', icon: KeyRound, label: '凭据' },
  { key: 'rules', icon: ScrollText, label: `${kind}规则` },
  { key: 'history', icon: History, label: '修改记录' },
];

/** 成员一行的标记：等你、在干活两种，和侧栏同一种图形，不写字 */
function Mark({ status }: { status: AgentStatus | undefined }) {
  if (status === 'waiting' || status === 'running') return <StatusMark status={status} label={statusLabel[status]} />;
  return null;
}

function Logo({ harness, avatar }: { harness: string | undefined; avatar?: string | undefined }) {
  const icons = useAgentIcons();
  const src = avatar ?? (harness ? icons[harness as keyof typeof icons] : undefined);
  return <span className={styles['logo']}>{src ? <img src={src} alt="" /> : <Bot size={16} strokeWidth={1.75} />}</span>;
}

/** 名称、成员（岗位和临时 Worker；点“岗位设置…”打开那个人的）、预算（只显示，上限在公司设置 › 用量里改，老板定“钱的刹车一处改”） */
function Basics({ view }: { view: BusinessSettingsView }) {
  const act = useActions();
  const run = act?.engine;
  const check = useCheck();
  const [name, setName] = useState(view.name);
  const missing = name.trim() ? undefined : '请输入名称';
  const { roles, workers } = view.members;
  const b = view.budget;
  return (
    <>
      <Block>
        <div className={styles['form']}>
          <Field label="名称" error={check.show(missing)}>
            <TextInput value={name} placeholder="未命名" invalid={!!check.show(missing)} onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className={styles['actions']}>
            <Button variant="primary" disabled={name.trim() === view.name} onClick={() => check.submit([missing], () => run?.({ kind: 'business.rename', businessId: view.id, name: name.trim() }))}>
              保存
            </Button>
          </div>
        </div>
      </Block>
      <Block title="成员">
        {roles.length || workers.length ? (
          <>
            {roles.map((r) => (
              <Entry
                key={r.id}
                lead={<Logo harness={r.harness} avatar={r.avatar} />}
                sub={r.leader ? (r.supervisor ? `负责人 · 上级 ${r.supervisor.name}` : '负责人') : r.supervisor ? `上级 ${r.supervisor.name}` : undefined}
                end={
                  <>
                    <Mark status={r.status} />
                    <Button variant="soft" onClick={() => act?.roleSettings('basics', r.id)}>
                      岗位设置…
                    </Button>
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
                    <Button variant="soft" onClick={() => act?.roleSettings('basics', x.parent.id)}>
                      {`${x.parent.name}的设置…`}
                    </Button>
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
      <Block title="预算">
        {b ? (
          <Entry sub={`已用 ${show(b, b.used)}${b.reserved > 0 ? ` + ${show(b, b.reserved)} 进行中` : ''} · 上限 ${b.limit !== undefined ? show(b, b.limit) : '不限'}`} end={<Button variant="soft" onClick={() => act?.company('usage')}>调整…</Button>}>
            {`本${view.kindLabel}`}
          </Entry>
        ) : (
          <Entry sub={view.errors.budget ?? '暂无数据'} />
        )}
      </Block>
    </>
  );
}

/** 节点规则（NodeSettings.rules）：存在节点上，本节点各岗位共用，每一轮都带给它们；清空保存就是没有规则 */
function Rules({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  const [rules, setRules] = useState(view.rules);
  const changed = rules.trim() !== view.rules.trim();
  return (
    <Block>
      <Form
        action={
          <Button variant="primary" disabled={!changed} onClick={() => run?.({ kind: 'business.rules', businessId: view.id, rules })}>
            保存
          </Button>
        }
      >
        <Field label={`${view.kindLabel}规则`}>
          <TextArea rows={8} value={rules} placeholder={`本${view.kindLabel}各岗位都要守的规矩`} onChange={(e) => setRules(e.target.value)} />
        </Field>
      </Form>
    </Block>
  );
}

function HistoryPage({ view }: { view: BusinessSettingsView }) {
  return <Revisions list={view.revisions} error={view.errors.revisions} subject={{ kind: 'node', id: view.id }} />;
}

type Root = { kind: 'folder' | 'repository'; workspace: WorkspaceRef };

/**
 * 工作目录：可以几个，一个是首选；整组一起提交（引擎要求至少一个、首选在列表里）。
 * “加一个目录…”弹系统选目录框，选了就加；只剩一个时不能移除；移除首选的那个，剩下的第一个变首选。
 */
function Folders({ view }: { view: BusinessSettingsView }) {
  const act = useActions();
  const run = act?.engine;
  const save = (roots: Root[], preferredRoot: WorkspaceRef) =>
    roots.length > 0 && run?.({ kind: 'business.roots', businessId: view.id, roots: { roots: roots as WorkspaceRoots['roots'], preferredRoot } });
  const current: Root[] = view.roots.map((r) => ({ kind: r.kind, workspace: r.ref }));
  const preferred = view.roots.find((r) => r.preferred)?.ref;
  const add = async () => {
    const picked = await act?.pickFolder();
    if (picked) save([...current, { kind: 'folder', workspace: picked.ref }], preferred ?? picked.ref);
  };
  return (
    <Block>
      {view.roots.length ? (
        view.roots.map((r) => (
          <Entry
            key={r.key}
            end={
              <>
                {r.preferred ? <span className={styles['tag']}>默认</span> : <Button onClick={() => save(current, r.ref)}>设为默认</Button>}
                {/* 只剩一个时不能移除：不摆灰按钮，直接不出 */}
                {view.roots.length > 1 && (
                  <Button
                    onClick={() => {
                      const rest = view.roots.filter((x) => x.key !== r.key);
                      const next = r.preferred ? rest[0]?.ref : preferred;
                      if (next) save(rest.map((x) => ({ kind: x.kind, workspace: x.ref })), next);
                    }}
                  >
                    删除
                  </Button>
                )}
              </>
            }
          >
            <span className={styles['path']}>{r.path}</span>
          </Entry>
        ))
      ) : (
        <Entry sub="暂无目录" />
      )}
      <Entry end={<Button variant="soft" onClick={() => void add()}>添加目录…</Button>} />
    </Block>
  );
}

/** 凭据授权：这个业务用到的每个凭据一个开关（老板 2026-12-04 定用开关不用“移除”）；改动要老板本人确认 */
function Grants({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  if (view.errors.grants) return <Problem text={view.errors.grants} />;
  if (!view.grants.length) return <Empty>暂无凭据</Empty>;
  return (
    <Block title="凭据">
      {view.grants.map((g) => (
        <Entry key={g.id} end={<Switch checked={g.granted} label={`授权 ${g.credential}`} onChange={(granted) => run?.({ kind: 'grant.set', businessId: view.id, credentialRef: g.credential, granted })} />}>
          {g.credential}
        </Entry>
      ))}
    </Block>
  );
}

const pages: Record<BusinessSection, (p: { view: BusinessSettingsView }) => ReactNode> = {
  basics: Basics,
  folders: Folders,
  grants: Grants,
  rules: Rules,
  history: HistoryPage,
};

/** 节点设置（业务、部门……叫法由模板给）：和设置、岗位设置同一个弹窗样子。入口是组织菜单（侧栏组织行、架构页组织框头）和业务页；每个分区自己保存，保存后按新版本重读 */
export function BusinessSettingsDialog({ section, view }: { section: BusinessSection | undefined; view: BusinessSettingsView }) {
  const act = useActions();
  const current = section ?? 'basics';
  const Page = pages[current];
  const kind = view.kindLabel;
  return (
    <Frame
      open={!!section}
      label={`${kind}设置`}
      heading={view.name || `未命名${kind}`}
      groups={[{ sections: sectionsOf(kind) }]}
      current={current}
      onPick={(key) => act?.business({ id: view.id, section: key })}
      onClose={() => act?.business(undefined)}
      closeLabel={`关闭${kind}设置`}
      path={[{ label: view.company || '未命名世界', go: () => act?.company('basics') }]}
      pageKey={`${current}:${view.id}:${view.version}`}
    >
      {view.missing ? <p className={styles['problem']}>{`无法读取${kind}`}</p> : <Page view={view} />}
    </Frame>
  );
}
