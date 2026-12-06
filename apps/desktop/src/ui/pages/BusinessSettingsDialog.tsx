import { BriefcaseBusiness, FolderOpen, KeyRound } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import type { WorkspaceRoots } from '@rawdesk/contracts/organization';
import { Button, EmptyState, FormRow, Input, Select, Switch, Tag, Text, useSubmit } from '../shared/ui/index.js';
import { useActions, type BusinessSection, type BusinessSettingsView } from '../features/desk/index.js';
import { Block, Entry, Form, NoFolder, Problem, SettingsFrame, type FrameSection } from './SettingsDialog.js';

/** 业务设置的分区（Spec §3 业务设置弹窗）：业务预算不在这里，钱的上限只在用量改 */
const sections: readonly FrameSection<BusinessSection>[] = [
  { key: 'basics', icon: BriefcaseBusiness, label: '基本' },
  { key: 'folders', icon: FolderOpen, label: '工作目录' },
  { key: 'grants', icon: KeyRound, label: '凭据授权' },
];

function BusinessName({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  const check = useSubmit();
  const [name, setName] = useState(view.name);
  const missing = name.trim() ? undefined : '要填业务名';
  return (
    <Block>
      <Form
        action={
          <Button size="sm" variant="primary" disabled={name.trim() === view.name} onClick={() => check.submit([missing], () => run?.({ kind: 'business.rename', businessId: view.id, name: name.trim() }))}>
            保存
          </Button>
        }
      >
        <FormRow label="业务名" error={check.show(missing)}>
          <Input label="业务名" value={name} placeholder="未命名业务" onChange={(e) => setName(e.target.value)} />
        </FormRow>
      </Form>
    </Block>
  );
}

/**
 * 工作目录（引擎只许业务有，WorkspaceRoots）：可以几个，一个是首选；整组一起提交。
 * 只剩一个时不能移除；移除首选的那个，剩下的第一个变首选。
 */
function BusinessFolders({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  const fresh = view.folders.filter((f) => !view.roots.some((r) => r.key === f.key));
  const [adding, setAdding] = useState(fresh[0]?.key ?? '');
  // 引擎要求至少一个目录、首选在列表里（WorkspaceRoots）
  const save = (roots: { kind: 'folder' | 'repository'; workspace: WorkspaceRef }[], preferredRoot: WorkspaceRef) =>
    roots.length > 0 && run?.({ kind: 'business.roots', businessId: view.id, roots: { roots: roots as WorkspaceRoots['roots'], preferredRoot } });
  const current = view.roots.map((r) => ({ kind: r.kind, workspace: r.ref }));
  const preferred = view.roots.find((r) => r.preferred)?.ref;
  const pick = fresh.find((f) => f.key === adding) ?? fresh[0];
  // 只剩一个目录时不出“移除”（引擎要求至少一个）；首选是个小标签；能加的都加了时“加一个”不摆表单（老板 2026-12-06：设置里不能摆死东西）
  return (
    <>
      <Block title="已有的" note="岗位没设默认目录时，在首选目录里干活。">
        {view.roots.length ? (
          view.roots.map((r) => (
            <Entry
              key={r.key}
              end={
                <>
                  {r.preferred ? (
                    <Tag tone="field" size="md">首选</Tag>
                  ) : (
                    <Button size="sm" onClick={() => save(current, r.ref)}>
                      设为首选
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
            <Text role="secondary" tone="tertiary">还没有</Text>
          </Entry>
        )}
      </Block>
      <Block title="加一个">
        {pick ? (
          <Form
            action={
              <Button size="sm" variant="primary" onClick={() => save([...current, { kind: 'folder', workspace: pick.ref }], preferred ?? pick.ref)}>
                加上
              </Button>
            }
          >
            <FormRow label="目录">
              <Select label="目录" value={pick.key} options={fresh.map((f) => ({ value: f.key, label: f.path }))} onChange={setAdding} />
            </FormRow>
          </Form>
        ) : (
          <NoFolder name={view.folders.length ? '登记过的目录都加进来了' : '这台电脑还没登记目录'} line="要用别的目录，先在这台电脑上登记一个" />
        )}
      </Block>
    </>
  );
}

/** 凭据授权：这个业务用到的每个凭据一个开关（ScopeGrant.granted；老板 2026-12-04 定用开关不用“移除”）；改动要老板本人确认 */
function BusinessGrants({ view }: { view: BusinessSettingsView }) {
  const run = useActions()?.engine;
  if (view.errors.grants) return <Problem text={view.errors.grants} />;
  if (!view.grants.length) return <EmptyState icon={KeyRound} title="这个业务还没用到凭据" />;
  return (
    <Block title="凭据">
      {view.grants.map((g) => (
        <Entry key={g.id} end={<Switch checked={g.granted} label={`给这个业务用 ${g.credential}`} onChange={(granted) => run?.({ kind: 'grant.set', businessId: view.id, credentialRef: g.credential, granted })} />}>
          <Text tone="primary" truncate>{g.credential}</Text>
        </Entry>
      ))}
    </Block>
  );
}

const pages: Record<BusinessSection, (p: { view: BusinessSettingsView }) => ReactNode> = {
  basics: BusinessName,
  folders: BusinessFolders,
  grants: BusinessGrants,
};

/**
 * 业务设置弹窗（Spec §3）：和岗位设置弹窗同一个框（`SettingsFrame`）。入口：业务菜单“业务设置…”（侧栏业务组头、架构页业务卡头）。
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
      closeLabel="关上业务设置"
    >
      {view.missing ? <Text tone="secondary">读不到这个业务</Text> : <Page key={`${section}:${view.id}:${view.version}`} view={view} />}
    </SettingsFrame>
  );
}
