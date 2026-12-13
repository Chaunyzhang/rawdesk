import { useState, type ReactNode } from 'react';
import { Globe, Gauge, History, KeyRound, Puzzle, ShieldAlert, Wrench } from 'lucide-react';
import { useActions, type CompanySection, type CompanySettingsView } from '../../../../features/desk/index.js';
import { Button, TextInput } from '../../ui/controls.js';
import { Block, Entry, Field, Frame, Problem, Revisions, useCheck, type FrameSection } from './SettingsDialog.js';
import { ProCredentials, ProTools } from './McpSettings.js';
import { Usage } from './Usage.js';
import styles from './Settings.module.css';

/** 公司设置的分区（老板 2026-12-06：设置按 本机 → 公司 → 业务 → 岗位 分层；公司是主体，从公司本身打开）。也给 ⌘K 搜索用 */
export const companySections: readonly FrameSection<CompanySection>[] = [
  { key: 'basics', icon: Globe, label: '基本' },
  { key: 'usage', icon: Gauge, label: '用量' },
  { key: 'rules', icon: ShieldAlert, label: '审批规则' },
  { key: 'skills', icon: Puzzle, label: '技能库' },
  { key: 'tools', icon: Wrench, label: 'MCP 服务器' },
  { key: 'credentials', icon: KeyRound, label: '凭据' },
  { key: 'history', icon: History, label: '修改记录' },
];

/** 名称、默认目录。名称改完点保存；默认目录显示路径，“选择目录…”弹系统选目录框，选了就生效 */
function Basics({ view }: { view: CompanySettingsView }) {
  const act = useActions();
  const check = useCheck();
  const [name, setName] = useState(view.name);
  const missing = name.trim() ? undefined : '请输入名称';
  const chooseOffice = async () => {
    const picked = await act?.pickFolder();
    if (picked) act?.engine({ kind: 'company.office', office: picked.ref });
  };
  return (
    <>
      <Block>
        <div className={styles['form']}>
          <Field label="名称" error={check.show(missing)}>
            <TextInput value={name} placeholder="未命名" invalid={!!check.show(missing)} onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className={styles['actions']}>
            <Button variant="primary" disabled={name.trim() === view.name.trim()} onClick={() => check.submit([missing], () => act?.engine({ kind: 'company.rename', name: name.trim() }))}>
              保存
            </Button>
          </div>
        </div>
      </Block>
      <Block>
        <Entry sub={<span className={styles['path']}>{view.officePath ?? '未设置'}</span>} end={<Button variant="soft" onClick={() => void chooseOffice()}>选择目录…</Button>}>
          默认目录
        </Entry>
      </Block>
    </>
  );
}

function Rules({ view }: { view: CompanySettingsView }) {
  const act = useActions();
  const check = useCheck();
  const [operation, setOperation] = useState('');
  const [repository, setRepository] = useState('');
  const [branch, setBranch] = useState('');
  const set = (rules: CompanySettingsView['rawRules']) => act?.engine({ kind: 'rules.set', rules });
  const missing = operation.trim() ? undefined : '请输入操作';
  // 读不到清单时只说原因：加一条是把整张清单写回去，读不到就等于拿空清单覆盖原来的
  if (view.errors.rules) return <Problem text={view.errors.rules} />;
  return (
    <>
      <Block title="规则">
        {view.rules.length ? (
          view.rules.map((r) => (
            <Entry key={r.id} sub={[r.repository, r.targetBranch].filter(Boolean).join(' · ') || undefined} end={<Button onClick={() => set(view.rawRules.filter((x) => x.ruleId !== r.id))}>删除</Button>}>
              <span className={styles['mono']}>{r.operation}</span>
            </Entry>
          ))
        ) : (
          <Entry sub="暂无规则" />
        )}
      </Block>
      <Block title="添加规则">
        <div className={styles['form']}>
          <Field label="操作" error={check.show(missing)}>
            <TextInput value={operation} placeholder="git.push" invalid={!!check.show(missing)} onChange={(e) => setOperation(e.target.value)} />
          </Field>
          <Field label="仓库">
            <TextInput value={repository} placeholder="全部仓库" onChange={(e) => setRepository(e.target.value)} />
          </Field>
          <Field label="分支">
            <TextInput value={branch} placeholder="全部分支" onChange={(e) => setBranch(e.target.value)} />
          </Field>
          <div className={styles['actions']}>
            <Button
              variant="primary"
              onClick={() =>
                check.submit([missing], () => {
                  set([
                    ...view.rawRules,
                    {
                      ruleId: `rule-${Date.now().toString(36)}`,
                      operation: operation.trim(),
                      ...(repository.trim() ? { repository: repository.trim() } : {}),
                      ...(branch.trim() ? { targetBranch: branch.trim() } : {}),
                    },
                  ]);
                  setOperation('');
                  setRepository('');
                  setBranch('');
                })
              }
            >
              添加
            </Button>
          </div>
        </div>
      </Block>
    </>
  );
}

/** 技能库：装了哪些技能、各被哪些岗位用；点岗位名打开它的岗位设置 › 技能（装、更新在那里） */
function Skills({ view }: { view: CompanySettingsView }) {
  const act = useActions();
  return (
    <Block>
      {view.skills.length ? (
        view.skills.map((k) => (
          <Entry
            key={`${k.packageId}@${k.version}`}
            sub={
              <span className={styles['links']}>
                {k.roles.map((r) => (
                  <button key={r.id} type="button" className={styles['link']} onClick={() => act?.roleSettings('skills', r.id)}>
                    {r.name}
                  </button>
                ))}
              </span>
            }
            end={<span className={styles['value']}>{k.version}</span>}
          >
            <span className={styles['mono']}>{k.packageId}</span>
          </Entry>
        ))
      ) : (
        <Entry sub="暂无技能" />
      )}
    </Block>
  );
}

function HistoryPage({ view }: { view: CompanySettingsView }) {
  return <Revisions list={view.revisions} error={view.errors.revisions} subject={{ kind: 'company', id: view.id }} />;
}

const pages: Record<CompanySection, (p: { view: CompanySettingsView }) => ReactNode> = {
  basics: Basics,
  usage: Usage,
  rules: Rules,
  skills: Skills,
  tools: ProTools,
  credentials: ProCredentials,
  history: HistoryPage,
};

/** 公司设置：和业务设置、岗位设置同一个弹窗样子，是三层里最上面一层（没有路径） */
export function CompanySettingsDialog({ section, view }: { section: CompanySection | undefined; view: CompanySettingsView }) {
  const act = useActions();
  const current = section ?? 'basics';
  const Page = pages[current];
  return (
    <Frame
      open={!!section}
      label="世界设置"
      heading={view.name || '未命名世界'}
      groups={[{ sections: companySections }]}
      current={current}
      onPick={(key) => act?.company(key)}
      onClose={() => act?.company(undefined)}
      closeLabel="关闭世界设置"
      pageKey={`${current}:${view.id}:${view.version}:${view.office}`}
    >
      {view.missing ? <p className={styles['problem']}>无法读取世界</p> : <Page view={view} />}
    </Frame>
  );
}
