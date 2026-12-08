import { Building2, Gauge, History, Puzzle, ShieldAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button, EmptyState, FormRow, Input, Meter, Select, Text, useSubmit } from '../shared/ui/index.js';
import { useActions, type CompanySection, type CompanySettingsView, type MoneyLine } from '../features/desk/index.js';
import { Block, Entry, Form, Line, NoFolder, Problem, RevisionList, SettingsFrame, money, percent, type FrameSection } from './SettingsDialog.js';
import styles from './SettingsDialog.module.css';

/**
 * 公司设置的分区（老板 2026-12-06 按主体分层：这家公司自己的配置，换一家公司就不在了）：
 * 基本（名称、默认目录）、用量（公司、业务、账号三种上限都在这里改）、审批规则、技能库、修改记录
 */
export const companySections: readonly FrameSection<CompanySection>[] = [
  { key: 'basics', icon: Building2, label: '基本' },
  { key: 'usage', icon: Gauge, label: '用量' },
  { key: 'rules', icon: ShieldAlert, label: '审批规则' },
  { key: 'skills', icon: Puzzle, label: '技能库' },
  { key: 'history', icon: History, label: '修改记录' },
];

/** 公司：公司名（改完点保存）、默认目录（引擎里叫办公目录，只许公司有；从本机登记的目录里挑，选了就生效） */
function CompanyBasics({ view }: { view: CompanySettingsView }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState(view.name);
  const [office, setOffice] = useState(view.office);
  const missing = name.trim() ? undefined : '请输入公司名';
  // 不放“未设置”这种假选项：没设时按钮上写占位字；现在的目录不在本机登记的里时照样列出来（选它等于不改）
  const options = [
    ...(view.office && !view.folders.some((f) => f.key === view.office) ? [{ value: view.office, label: view.officePath ?? view.office }] : []),
    ...view.folders.map((f) => ({ value: f.key, label: f.path })),
  ];
  const pick = (key: string) => {
    setOffice(key);
    const folder = view.folders.find((f) => f.key === key);
    if (folder && key !== view.office) act?.engine({ kind: 'company.office', office: folder.ref });
  };
  return (
    <>
      <Block>
        <Form
          action={
            <Button size="sm" variant="primary" disabled={name.trim() === view.name.trim()} onClick={() => check.submit([missing], () => act?.engine({ kind: 'company.rename', name: name.trim() }))}>
              保存
            </Button>
          }
        >
          <FormRow label="公司名" error={check.show(missing)}>
            <Input label="公司名" value={name} placeholder="未命名" onChange={(e) => setName(e.target.value)} />
          </FormRow>
        </Form>
      </Block>
      <Block>
        {view.folders.length ? (
          <FormRow label="默认目录">
            <Select label="默认目录" value={office} placeholder="未设置" options={options} onChange={pick} />
          </FormRow>
        ) : (
          <NoFolder name="默认目录" line={view.office ? (view.officePath ?? view.office) : '未设置'} />
        )}
      </Block>
    </>
  );
}

/** 钱按百万分之一存、额度按万分比存；输入框里写美元 / 百分比 */
const scale = (line: MoneyLine) => (line.unit === 'percent' ? 100 : 1_000_000);

/**
 * 一行上限，照设置行排（老板 2026-12-06：设置里不能摆死东西）：左边名字，下面一行小字“已用 $x（+ $y 进行中）· 上限 $z / 不限”；
 * 右边 180 宽的上限框（空着不限）；改了数才在框左边出现“保存”，回车也存（要老板本人确认；钱的上限只在这里改，Spec §3 对象归属）。
 * 框是普通文字框、数字键盘（不带上下小箭头）；写的不是数、或百分比超过 100 时不出“保存”。设了上限才在下面画一根 4px 的条，不限时不画空条。引擎接口只收数字上限，不能清掉已设的上限：框清空时不出“保存”。
 */
function Limit({ line }: { line: MoneyLine }) {
  const act = useActions();
  const show = (n: number) => (line.unit === 'percent' ? percent(n) : money(n, line.currency));
  const [text, setText] = useState(line.limit !== undefined ? (line.limit / scale(line)).toString() : '');
  const value = Number.parseFloat(text);
  const next = text.trim() && Number.isFinite(value) && value >= 0 && (line.unit === 'money' || value <= 100) ? Math.round(value * scale(line)) : undefined;
  const scope =
    line.scope === 'account'
      ? line.windowId
        ? { kind: 'accountWindow' as const, scopeId: line.id, windowId: line.windowId }
        : undefined
      : { kind: line.scope, scopeId: line.id };
  const changed = scope !== undefined && next !== undefined && next !== line.limit;
  const save = () => {
    if (changed) act?.engine({ kind: 'limit.set', scope, limit: next });
  };
  return (
    <div className={styles['limit']}>
      <div className={styles['limitHead']}>
        <span className={styles['who']}>
          <Text tone="primary" truncate>{line.name}</Text>
          <Text role="caption" tone="tertiary" numeric>
            已用 {show(line.used)}
            {line.reserved > 0 && ` + ${show(line.reserved)} 进行中`} · 上限 {line.limit !== undefined ? show(line.limit) : '不限'}
          </Text>
        </span>
        <span className={styles['grow']} />
        {changed && (
          <Button size="sm" variant="primary" onClick={save}>
            保存
          </Button>
        )}
        {scope && (
          <span className={styles['amount']}>
            <Input
              label={`${line.name}上限`}
              inputMode="decimal"
              value={text}
              placeholder={line.unit === 'percent' ? '不限（%）' : '不限（$）'}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) save();
              }}
            />
          </span>
        )}
      </div>
      {line.limit !== undefined && <Meter label={`${line.name}用量`} value={line.used + line.reserved} max={line.limit} />}
    </div>
  );
}

/**
 * 公司设置 · 用量（Spec §3）：公司、业务、账号窗口三种上限集中在这一节看和改（老板 2026-12-06：用量是设置，账本归公司）。
 * 花了多少的趋势和分布在统计页看，这里不放图。
 */
function Usage({ view }: { view: CompanySettingsView }) {
  const u = view.usage;
  // 读不到（或还没读到）时只写原因，不出空着的两组
  if (u.error || !u.company) return <Problem text={u.error ?? '暂无用量'} />;
  return (
    <>
      <Block title="公司和业务">
        {u.company && <Limit key={`${u.company.id}:${u.company.limit ?? ''}`} line={u.company} />}
        {u.businesses.map((b) => (
          <Limit key={`${b.id}:${b.limit ?? ''}`} line={b} />
        ))}
        {!u.company && !u.businesses.length && (
          <Entry>
            <Text role="secondary" tone="tertiary">暂无记录</Text>
          </Entry>
        )}
      </Block>
      <Block title="账号额度">
        {u.accounts.length ? (
          u.accounts.map((a) => <Limit key={`${a.id}:${a.windowId ?? ''}:${a.limit ?? ''}`} line={a} />)
        ) : (
          <Entry>
            <Text role="secondary" tone="tertiary">暂无记录</Text>
          </Entry>
        )}
      </Block>
    </>
  );
}

/**
 * 审批规则（引擎里叫不可逆清单）：操作 + 限定的仓库和分支（IrreversibleRule）；整张表一起提交，要老板本人确认。
 * 读不到时只写原因，不出“规则”和“添加规则”：添加是把整张表写回去，读不到时现有规则当成空的，一写回就把原有规则冲掉了（老板 2026-12-06）。
 */
function Rules({ view }: { view: CompanySettingsView }) {
  const act = useActions();
  const check = useSubmit();
  const [operation, setOperation] = useState('');
  const [repository, setRepository] = useState('');
  const [branch, setBranch] = useState('');
  const set = (rules: CompanySettingsView['rawRules']) => act?.engine({ kind: 'rules.set', rules });
  const missingOperation = operation.trim() ? undefined : '请输入操作';
  if (view.errors.rules) return <Problem text={view.errors.rules} />;
  return (
    <>
      <Block title="规则">
        {view.rules.length ? (
          view.rules.map((r) => (
            <Entry key={r.id} end={<Button size="sm" onClick={() => set(view.rawRules.filter((x) => x.ruleId !== r.id))}>删除</Button>}>
              <Text tone="primary" truncate>{r.operation}</Text>
              {(r.repository || r.targetBranch) && (
                <Text role="secondary" tone="tertiary" truncate>
                  {[r.repository, r.targetBranch].filter(Boolean).join(' · ')}
                </Text>
              )}
            </Entry>
          ))
        ) : (
          <Entry>
            <Text role="secondary" tone="tertiary">暂无规则</Text>
          </Entry>
        )}
      </Block>
      <Block title="添加规则">
        <Form
          action={
            <Button
              size="sm"
              variant="primary"
              onClick={() =>
                check.submit([missingOperation], () =>
                  set([
                    ...view.rawRules,
                    {
                      ruleId: `rule-${Date.now().toString(36)}`,
                      operation: operation.trim(),
                      ...(repository.trim() ? { repository: repository.trim() } : {}),
                      ...(branch.trim() ? { targetBranch: branch.trim() } : {}),
                    },
                  ]),
                )
              }
            >
              添加
            </Button>
          }
        >
          <FormRow label="操作" error={check.show(missingOperation)}>
            <Input label="操作" value={operation} placeholder="git.push" onChange={(e) => setOperation(e.target.value)} />
          </FormRow>
          <FormRow label="仓库">
            <Input label="仓库" value={repository} placeholder="全部仓库" onChange={(e) => setRepository(e.target.value)} />
          </FormRow>
          <FormRow label="分支">
            <Input label="分支" value={branch} placeholder="全部分支" onChange={(e) => setBranch(e.target.value)} />
          </FormRow>
        </Form>
      </Block>
    </>
  );
}


/**
 * 技能库：装了哪些技能（包 + 版本）、各被哪些岗位用。引擎没有列已装技能的查询，按各岗位设置里的技能汇总，没有岗位用的列不出来；
 * 装、更新、导出在岗位设置 › 技能里做（技能装在岗位上）
 */
function SkillLibrary({ view }: { view: CompanySettingsView }) {
  if (!view.skills.length) return <EmptyState icon={Puzzle} title="暂无技能" />;
  return (
    <Block note="在岗位设置 › 技能里安装、更新、导出">
      {view.skills.map((k) => (
        <Line key={`${k.packageId}@${k.version}`} name={`${k.packageId} · ${k.version}`} line={k.roles.map((r) => r.name).join('、')} />
      ))}
    </Block>
  );
}

function CompanyHistory({ view }: { view: CompanySettingsView }) {
  return <RevisionList revisions={view.revisions} error={view.errors.revisions} subject={{ kind: 'company', id: view.id }} />;
}

const pages: Record<CompanySection, (p: { view: CompanySettingsView }) => ReactNode> = {
  basics: CompanyBasics,
  usage: Usage,
  rules: Rules,
  skills: SkillLibrary,
  history: CompanyHistory,
};

/**
 * 公司设置弹窗（老板 2026-12-06 按主体分层）：和业务设置、岗位设置同一个框（`SettingsFrame`）。入口：侧栏底部“公司设置”、⌘K、业务设置 › 基本 › 预算“调整…”。
 * 每个分区自己保存；保存后引擎回新版本，分区按新版本重新读（key 带版本）。
 */
export function CompanySettingsDialog({ section, view }: { section: CompanySection; view: CompanySettingsView }) {
  const act = useActions();
  const Page = pages[section];
  return (
    <SettingsFrame
      frame="company-settings"
      label={`公司设置 · ${view.name || '未命名公司'}`}
      heading={view.name || '未命名公司'}
      groups={[{ sections: companySections }]}
      current={section}
      onPick={(key) => act?.company(key)}
      onClose={() => act?.company(undefined)}
      closeLabel="关闭公司设置"
    >
      {view.missing ? <Text tone="secondary">无法读取公司</Text> : <Page key={`${section}:${view.version}:${view.office}`} view={view} />}
    </SettingsFrame>
  );
}
