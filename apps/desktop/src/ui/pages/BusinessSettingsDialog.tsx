import { BriefcaseBusiness, FolderOpen, History, KeyRound, ScrollText } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import type { WorkspaceRoots } from '@rawdesk/contracts/organization';
import { AgentLogo, Button, EmptyState, FormRow, Input, Select, StatusDot, Switch, Tag, Text, TextArea, useSubmit } from '../shared/ui/index.js';
import { useActions, type BusinessSection, type BusinessSettingsView } from '../features/desk/index.js';
import { useAgentIcons } from '../shared/api/index.js';
import { Block, Entry, Form, Line, NoFolder, Problem, RevisionList, SettingsFrame, spent, type FrameSection } from './SettingsDialog.js';
import styles from './SettingsDialog.module.css';

/**
 * 业务设置的分区（Spec §3 业务设置弹窗；老板 2026-12-06 按主体分层）：基本（名称、成员、预算）、工作目录、凭据、业务规则、修改记录。
 * 预算在这里只显示本业务那一行，上限在公司设置 › 用量里改
 */
const sections: readonly FrameSection<BusinessSection>[] = [
  { key: 'basics', icon: BriefcaseBusiness, label: '基本' },
  { key: 'folders', icon: FolderOpen, label: '工作目录' },
  { key: 'grants', icon: KeyRound, label: '凭据' },
  { key: 'rules', icon: ScrollText, label: '业务规则' },
  { key: 'history', icon: History, label: '修改记录' },
];

function BusinessName({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  const check = useSubmit();
  const [name, setName] = useState(view.name);
  const missing = name.trim() ? undefined : '请输入名称';
  return (
    <Block>
      <Form
        action={
          <Button size="sm" variant="primary" disabled={name.trim() === view.name} onClick={() => check.submit([missing], () => run?.({ kind: 'business.rename', businessId: view.id, name: name.trim() }))}>
            保存
          </Button>
        }
      >
        <FormRow label="名称" error={check.show(missing)}>
          <Input label="名称" value={name} placeholder="未命名" onChange={(e) => setName(e.target.value)} />
        </FormRow>
      </Form>
    </Block>
  );
}

/**
 * 工作目录（引擎只许业务有，WorkspaceRoots）：可以几个，一个是默认（引擎里叫首选）；整组一起提交。
 * 只剩一个时不能移除；移除默认的那个，剩下的第一个变默认。
 */
function BusinessFolders({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  const fresh = view.folders.filter((f) => !view.roots.some((r) => r.key === f.key));
  const [adding, setAdding] = useState(fresh[0]?.key ?? '');
  // 引擎要求至少一个目录、默认目录在列表里（WorkspaceRoots）
  const save = (roots: { kind: 'folder' | 'repository'; workspace: WorkspaceRef }[], preferredRoot: WorkspaceRef) =>
    roots.length > 0 && run?.({ kind: 'business.roots', businessId: view.id, roots: { roots: roots as WorkspaceRoots['roots'], preferredRoot } });
  const current = view.roots.map((r) => ({ kind: r.kind, workspace: r.ref }));
  const preferred = view.roots.find((r) => r.preferred)?.ref;
  const pick = fresh.find((f) => f.key === adding) ?? fresh[0];
  // 只剩一个目录时不出“移除”（引擎要求至少一个）；默认是个小标签；能加的都加了时“添加目录”不摆表单（老板 2026-12-06：设置里不能摆死东西）
  return (
    <>
      <Block>
        {view.roots.length ? (
          view.roots.map((r) => (
            <Entry
              key={r.key}
              end={
                <>
                  {r.preferred ? (
                    <Tag tone="field" size="md">默认</Tag>
                  ) : (
                    <Button size="sm" onClick={() => save(current, r.ref)}>
                      设为默认
                    </Button>
                  )}
                  {view.roots.length > 1 && (
                    <Button
                      size="sm"
                      onClick={() => {
                        const rest = view.roots.filter((x) => x.key !== r.key);
                        const next = r.preferred ? rest[0]?.ref : preferred;
                        if (next) save(rest.map((x) => ({ kind: x.kind, workspace: x.ref })), next);
                      }}
                    >
                      移除
                    </Button>
                  )}
                </>
              }
            >
              <Text tone="primary" truncate>{r.path}</Text>
            </Entry>
          ))
        ) : (
          <Entry>
            <Text role="secondary" tone="tertiary">暂无目录</Text>
          </Entry>
        )}
      </Block>
      <Block title="添加目录">
        {pick ? (
          <Form
            action={
              <Button size="sm" variant="primary" onClick={() => save([...current, { kind: 'folder', workspace: pick.ref }], preferred ?? pick.ref)}>
                添加
              </Button>
            }
          >
            <FormRow label="目录">
              <Select label="目录" value={pick.key} options={fresh.map((f) => ({ value: f.key, label: f.path }))} onChange={setAdding} />
            </FormRow>
          </Form>
        ) : (
          <NoFolder name="目录" line={view.folders.length ? '已全部添加' : '暂无目录'} />
        )}
      </Block>
    </>
  );
}

/** 凭据：这个业务用到的每个凭据一个开关（ScopeGrant.granted；老板 2026-12-04 定用开关不用“移除”）；改动要老板本人确认 */
function BusinessGrants({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  if (view.errors.grants) return <Problem text={view.errors.grants} />;
  if (!view.grants.length) return <EmptyState icon={KeyRound} title="暂无凭据" />;
  return (
    <Block>
      {view.grants.map((g) => (
        <Entry key={g.id} end={<Switch checked={g.granted} label={`授权 ${g.credential}`} onChange={(granted) => run?.({ kind: 'grant.set', businessId: view.id, credentialRef: g.credential, granted })} />}>
          <Text tone="primary" truncate>{g.credential}</Text>
        </Entry>
      ))}
    </Block>
  );
}

/** 侧栏只标这两种（等你、在干活），成员行照侧栏 */
const marked = (status: string): status is 'waiting' | 'running' => status === 'waiting' || status === 'running';

/**
 * 成员：业务里的岗位（负责人在前，按上下级排，同侧栏二级页）和临时 Worker。行首是用的那家 Agent，下面一行写“负责人”“上级 X”（负责人的上级在业务外，比如 CEO，也写）、
 * Worker 写“临时 Worker · X 派出”；点了开那个人的岗位设置（Worker 的岗位设置写“设置沿用 X”）
 */
function Member({ id, name, line, status, harness }: { id: string; name: string; line: string; status: string; harness?: string | undefined }) {
  const act = useActions();
  const icons = useAgentIcons();
  return (
    <Entry
      end={
        <>
          {marked(status) && <StatusDot status={status} />}
          <Button size="sm" variant="ghost" onClick={() => act?.roleSettings('basics', id)}>
            岗位设置…
          </Button>
        </>
      }
    >
      {harness ? <AgentLogo harness={harness} src={icons[harness as keyof typeof icons]} /> : <span className={styles['iconSlot']} aria-hidden="true" />}
      <span className={styles['who']}>
        <Text tone="primary" truncate>{name}</Text>
        <Text role="caption" tone="tertiary" truncate>{line}</Text>
      </span>
    </Entry>
  );
}

function Members({ view }: { view: BusinessSettingsView }) {
  const { roles, workers } = view.members;
  if (!roles.length && !workers.length) return null;
  return (
    <Block title="成员">
      {roles.map((r) => (
        <Member key={r.id} {...r} line={[r.leader && '负责人', r.supervisor ? `上级 ${r.supervisor.name}` : !r.leader && '没有上级'].filter(Boolean).join(' · ')} />
      ))}
      {workers.map((x) => (
        <Member key={x.id} {...x} line={`临时 Worker · ${x.parent.name} 派出`} />
      ))}
    </Block>
  );
}

/** 预算：只显示本业务那一行（已用、上限），“调整…”去公司设置 › 用量（钱的上限只在那里改） */
function Budget({ view }: { view: BusinessSettingsView }) {
  const act = useActions();
  const b = view.budget;
  return (
    <Block title="预算">
      <Line
        name="本业务"
        line={b ? spent(b) : (view.errors.budget ?? '暂无记录')}
        end={
          <Button size="sm" onClick={() => act?.company('usage')}>
            调整…
          </Button>
        }
      />
    </Block>
  );
}

function BusinessBasics({ view }: { view: BusinessSettingsView }) {
  return (
    <>
      <BusinessName view={view} />
      <Members view={view} />
      <Budget view={view} />
    </>
  );
}

/** 业务规则（业务自己的设置 NodeSettings.businessRules）：业务里的岗位在这个业务的轮里都读它，下一轮生效 */
function BusinessRules({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  const [rules, setRules] = useState(view.rules);
  return (
    <Block>
      <Form
        action={
          <Button size="sm" variant="primary" disabled={rules === view.rules} onClick={() => run?.({ kind: 'business.rules', businessId: view.id, rules })}>
            保存
          </Button>
        }
      >
        <FormRow stacked label="业务规则">
          <TextArea framed label="业务规则" rows={8} value={rules} placeholder="这个业务里所有岗位都要遵守的规则" onChange={(e) => setRules(e.target.value)} />
        </FormRow>
      </Form>
    </Block>
  );
}

function BusinessHistory({ view }: { view: BusinessSettingsView }) {
  return <RevisionList revisions={view.revisions} error={view.errors.revisions} subject={{ kind: 'node', id: view.id }} />;
}

const pages: Record<BusinessSection, (p: { view: BusinessSettingsView }) => ReactNode> = {
  basics: BusinessBasics,
  folders: BusinessFolders,
  grants: BusinessGrants,
  rules: BusinessRules,
  history: BusinessHistory,
};

/**
 * 业务设置弹窗（Spec §3）：和岗位设置弹窗同一个框（`SettingsFrame`）。入口：业务菜单“业务设置…”（侧栏业务二级页的“⋯”、首页业务行右键、架构页业务卡头）。
 * 上一层是公司（左栏标题前的“‹”开公司设置）。
 * 每个分区自己保存；保存后引擎回新版本，分区按新版本重新读（key 带版本）。
 */
export function BusinessSettingsDialog({ section, view }: { section: BusinessSection; view: BusinessSettingsView }) {
  const act = useActions();
  const Page = pages[section];
  return (
    <SettingsFrame
      frame="business-settings"
      label={`业务设置 · ${view.name || '未命名业务'}`}
      heading={view.name || '未命名业务'}
      groups={[{ sections }]}
      current={section}
      onPick={(key) => act?.business({ id: view.id, section: key })}
      onClose={() => act?.business(undefined)}
      closeLabel="关闭业务设置"
      up={act && { label: '世界设置', onClick: () => act.company('basics') }}
    >
      {view.missing ? <Text tone="secondary">无法读取业务</Text> : <Page key={`${section}:${view.id}:${view.version}:${view.settingsVersion}`} view={view} />}
    </SettingsFrame>
  );
}
