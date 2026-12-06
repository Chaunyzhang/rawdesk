import { Bell, Building2, FolderOpen, Gauge, History, Palette, ShieldAlert, UserRound, X, type LucideIcon } from 'lucide-react';
import { Children, useState, type ReactNode } from 'react';
import { AgentLogo, Button, Dialog, FormRow, Icon, IconButton, Input, ListRow, Meter, SectionLabel, Segmented, Select, Surface, Swatches, Switch, Text, ThemeTiles, useEscape, useSubmit } from '../shared/ui/index.js';
import { useActions, type MoneyLine, type SettingsSection, type SettingsView } from '../features/desk/index.js';
import { baseSkin, setSkin, useSkin } from '../shared/skin/index.js';
import { accents, motionModes, setAccent, setMotion, setTextSize, setThemeMode, textSizes, themeModes, useAppearance } from '../shared/appearance/index.js';
import { notify, openNotifySettings, useAgentIcons, useNotifyStatus } from '../shared/api/index.js';
import styles from './SettingsDialog.module.css';

/** 设置类弹窗左栏的一个分区 */
export interface FrameSection<K extends string> {
  key: K;
  icon: LucideIcon;
  label: string;
}

/**
 * 设置里的分区，按作用域分两组（Spec §3 对象归属与入口核对：公司 / 这台电脑不混排）。
 * 业务的设置在业务设置弹窗，岗位的设置在岗位设置弹窗；“外观”（深浅、主题色）总是在，“界面”那一块只在登记了别的界面时出现。
 */
export const settingsGroups: readonly { label: string; sections: readonly FrameSection<SettingsSection>[] }[] = [
  {
    label: '公司',
    sections: [
      { key: 'company', icon: Building2, label: '基本' },
      { key: 'usage', icon: Gauge, label: '用量' },
      { key: 'rules', icon: ShieldAlert, label: '不可逆清单' },
    ],
  },
  {
    label: '这台电脑',
    sections: [
      { key: 'accounts', icon: UserRound, label: '账号' },
      { key: 'workspaces', icon: FolderOpen, label: '工作目录' },
      { key: 'notifications', icon: Bell, label: '通知' },
      { key: 'appearance', icon: Palette, label: '外观' },
      { key: 'versions', icon: History, label: '版本与退版' },
    ],
  },
];

const drivers = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'agy', label: 'Antigravity' },
] as const;

/**
 * 一组（三个设置弹窗共用，2026-12-06）：组名一行粗字（13 号半粗、主文字色），下面一行一项、行间细线，再下面一行小字说明；
 * 直接铺在弹窗底上，不垫底板（老板：“直接把内容铺在上面就好”）。组里只有一行、组名和那一行的名字重复时不写组名（比如“公司名”）。
 */
export function Block({ title, note, children }: { title?: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className={styles['block']} {...(title ? { 'aria-label': title } : {})}>
      {title && <Text role="group" as="h3">{title}</Text>}
      <Surface variant="rows">{children}</Surface>
      {note && <Text role="caption" tone="tertiary">{note}</Text>}
    </section>
  );
}

/** 一行：左边名字，右边控件按自身宽度靠右 */
export function Entry({ children, end }: { children?: ReactNode; end?: ReactNode }) {
  return (
    <div className={styles['entry']}>
      {children}
      <span className={styles['grow']} />
      {end}
    </div>
  );
}

/** 一行（三个设置弹窗共用）：名字，下面可有一行小字（现在怎样、要怎么办），右边可放一步能做的事 */
export function Line({ name, line, end }: { name: ReactNode; line?: ReactNode; end?: ReactNode }) {
  return (
    <Entry end={end}>
      <span className={styles['who']}>
        <Text tone="primary">{name}</Text>
        {line && <Text role="caption" tone="tertiary">{line}</Text>}
      </span>
    </Entry>
  );
}

/**
 * 一组里的表单（三个设置弹窗共用）：每个 FormRow 是一行，最后一行是靠右的按钮；
 * 只有一项时按钮跟在控件右边、同一行、放最右（不单占一行）。
 */
export function Form({ children, action }: { children: ReactNode; action: ReactNode }) {
  if (Children.toArray(children).length === 1) {
    return (
      <div className={styles['inline']}>
        <div className={styles['field']}>{children}</div>
        <div className={styles['inlineAction']}>{action}</div>
      </div>
    );
  }
  return (
    <>
      {children}
      <div className={styles['actions']}>{action}</div>
    </>
  );
}

/**
 * 没有可挑的目录时的一行（三个设置弹窗共用）：名字 + 一行小字说清楚现在怎样、要怎么办，右边给能做的那一步“登记新目录…”。
 * 不放选不了的下拉、不放假选项（老板 2026-12-06：设置里不能摆死东西）。
 */
export function NoFolder({ name, line }: { name: string; line: string }) {
  const act = useActions();
  return (
    <Line
      name={name}
      line={line}
      end={
        <Button size="sm" onClick={() => act?.engine({ kind: 'folder.add' })}>
          登记新目录…
        </Button>
      }
    />
  );
}

/** 读不出来时的一行原因（业务设置弹窗也用） */
export function Problem({ text }: { text?: string | undefined }) {
  return text ? <Text role="secondary" tone="tertiary">{text}</Text> : null;
}

/** 登记一个账号的小弹窗：档案名 + 登录方式 */
function Register({ driver, onClose }: { driver: (typeof drivers)[number]; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [configRef, setConfig] = useState('');
  const [authMode, setAuth] = useState<'subscription' | 'apiKey'>('subscription');
  const missing = configRef.trim() ? undefined : '要填档案名';
  return (
    <Dialog
      title={`登记 ${driver.label} 账号`}
      confirm="登记"
      onConfirm={() => check.submit([missing], () => act?.engine({ kind: 'account.register', driverId: driver.value, configRef: configRef.trim(), authMode }))}
      onClose={onClose}
    >
      <FormRow stacked label="档案名" hint="本机登录这个 Agent 用的配置目录" error={check.show(missing)}>
        <Input label="档案名" value={configRef} placeholder="比如 ~/.rawdesk-claude" onChange={(e) => setConfig(e.target.value)} />
      </FormRow>
      <FormRow stacked label="登录方式">
        <Segmented
          label="登录方式"
          value={authMode}
          options={[
            { value: 'subscription', label: '订阅' },
            { value: 'apiKey', label: 'API 密钥' },
          ]}
          onChange={setAuth}
        />
      </FormRow>
    </Dialog>
  );
}

/**
 * 设置 · 账号（Spec §3）：照 ChatGPT“连接的应用”、Claude“连接器”，一家 Agent 一行（图标、名字、状态、右边“登记账号…”），
 * 这次登记的账号挂在那一家下面；登记在小弹窗里。三家固定都在，没登记过也不塌。
 */
function Accounts({ view }: { view: SettingsView }) {
  const icons = useAgentIcons();
  const [adding, setAdding] = useState<(typeof drivers)[number]>();
  return (
    <>
      <Block note="登记后，在岗位设置 › Agent 与模型里给岗位挑账号">
        {drivers.map((d) => {
          const mine = view.accounts.filter((a) => a.driver === d.value);
          return (
            <div key={d.value} className={styles['provider']}>
              <Entry
                end={
                  <Button size="sm" onClick={() => setAdding(d)}>
                    登记账号…
                  </Button>
                }
              >
                <AgentLogo harness={d.value} src={icons[d.value]} size="lg" />
                <span className={styles['who']}>
                  <Text tone="primary">{d.label}</Text>
                  <Text role="secondary" tone="tertiary">{mine.length ? `这次登记了 ${mine.length} 个` : '用本机默认登录'}</Text>
                </span>
              </Entry>
              {mine.map((a) => (
                <div key={a.accountRef} className={styles['account']}>
                  <Text tone="primary" truncate>{a.accountRef}</Text>
                  <Text role="secondary" tone="tertiary">{a.authMode}</Text>
                </div>
              ))}
            </div>
          );
        })}
      </Block>
      {adding && <Register driver={adding} onClose={() => setAdding(undefined)} />}
    </>
  );
}

/** 系统通知那一行的状态：按这个窗口开着以后最近一次弹的结果说 */
const systemLines: Record<string, string> = {
  shown: '能弹',
  failed: '系统没让弹，改在窗口右上角提醒',
  unsupported: '这台电脑不支持，改在窗口右上角提醒',
  invalid: '没弹出来，改在窗口右上角提醒',
};

/** 系统通知：现在能不能弹 + 发一条试试；系统没让弹时给“打开系统通知设置…”（Spec §3 设置 · 这台电脑 · 通知） */
function SystemNotify() {
  const status = useNotifyStatus();
  const line = !status.supported ? systemLines['unsupported'] : status.last ? systemLines[status.last] : '还没弹过';
  const refused = status.supported && status.last !== undefined && status.last !== 'shown';
  return (
    <Block title="系统通知">
      <Entry end={<Button size="sm" onClick={() => void notify({ tag: 'rawdesk-test', title: 'RawDesk', body: '有事找你时，会像这样提醒你', sound: false })}>发一条试试</Button>}>
        <Text tone="primary" truncate>{line}</Text>
      </Entry>
      {refused && status.settings && (
        <Entry end={<Button size="sm" onClick={() => void openNotifySettings()}>打开系统通知设置…</Button>}>
          <Text tone="secondary" truncate>在系统设置里允许 RawDesk 发通知</Text>
        </Entry>
      )}
    </Block>
  );
}

function Notifications({ view }: { view: SettingsView }) {
  const act = useActions();
  const n = view.notifications;
  return (
    <>
      {n ? (
        <Block title="提醒">
          <Entry end={<Switch checked={n.enabled} label="提醒我" onChange={(enabled) => act?.engine({ kind: 'notifications', enabled, sound: n.sound })} />}>
            <Text tone="primary">有事找我时提醒我</Text>
          </Entry>
          <Entry end={<Switch checked={n.sound} label="带声音" onChange={(sound) => act?.engine({ kind: 'notifications', enabled: n.enabled, sound })} />}>
            <Text tone="primary">提醒带声音</Text>
          </Entry>
        </Block>
      ) : (
        <Problem text={view.errors.notifications ?? '读不到通知设置'} />
      )}
      <SystemNotify />
    </>
  );
}

/** 公司：公司名（改完点保存）、办公目录（引擎只许公司有办公目录，从这台电脑登记的目录里挑，选了就生效） */
function Company({ view }: { view: SettingsView }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState(view.company);
  const [office, setOffice] = useState(view.office);
  const missing = name.trim() ? undefined : '要填公司名';
  // 不放“还没设”这种假选项：没设时按钮上写占位字；现在的目录不在本机登记的里时照样列出来（选它等于不改）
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
            <Button size="sm" variant="primary" disabled={name.trim() === (view.company ?? '').trim()} onClick={() => check.submit([missing], () => act?.engine({ kind: 'company.rename', name: name.trim() }))}>
              保存
            </Button>
          }
        >
          <FormRow label="公司名" error={check.show(missing)}>
            <Input label="公司名" value={name} placeholder="还没起名" onChange={(e) => setName(e.target.value)} />
          </FormRow>
        </Form>
      </Block>
      <Block>
        {view.folders.length ? (
          <FormRow label="办公目录" hint="公司直属的岗位没设默认目录时，在这里干活">
            <Select label="办公目录" value={office} placeholder="还没设" options={options} onChange={pick} />
          </FormRow>
        ) : (
          <NoFolder name="办公目录" line={view.office ? `现在是 ${view.officePath ?? view.office}；要换，先在这台电脑上登记一个目录` : '还没设；先在这台电脑上登记一个目录'} />
        )}
      </Block>
    </>
  );
}

/** 百万分之一货币单位 → “$1.23” */
const money = (n: number, currency = 'USD') => `${currency === 'USD' ? '$' : `${currency} `}${(n / 1_000_000).toFixed(2)}`;

/** 订阅窗口的额度是万分比 → “42%” */
const percent = (n: number) => `${Math.round(n / 100)}%`;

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
              label={`${line.name}的上限`}
              inputMode="decimal"
              value={text}
              placeholder={line.unit === 'percent' ? '上限 %，空着不限' : '上限 $，空着不限'}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) save();
              }}
            />
          </span>
        )}
      </div>
      {line.limit !== undefined && <Meter label={`${line.name}用了多少`} value={line.used + line.reserved} max={line.limit} />}
    </div>
  );
}

/**
 * 设置 · 公司 · 用量（Spec §3）：公司、业务、账号窗口三种上限集中在这一节看和改（老板 2026-12-06：用量是设置，账本归公司）。
 * 花了多少的趋势和分布在统计页看，这里不放图。
 */
function Usage({ view }: { view: SettingsView }) {
  const u = view.usage;
  // 读不到（或还没读到）时只写原因，不出空着的两组
  if (u.error || !u.company) return <Problem text={u.error ?? '还没读到用量'} />;
  return (
    <>
      <Block title="公司和业务">
        {u.company && <Limit key={`${u.company.id}:${u.company.limit ?? ''}`} line={u.company} />}
        {u.businesses.map((b) => (
          <Limit key={`${b.id}:${b.limit ?? ''}`} line={b} />
        ))}
        {!u.company && !u.businesses.length && (
          <Entry>
            <Text role="secondary" tone="tertiary">还没有记过账</Text>
          </Entry>
        )}
      </Block>
      <Block title="账号额度">
        {u.accounts.length ? (
          u.accounts.map((a) => <Limit key={`${a.id}:${a.windowId ?? ''}:${a.limit ?? ''}`} line={a} />)
        ) : (
          <Entry>
            <Text role="secondary" tone="tertiary">还没有账号记过账</Text>
          </Entry>
        )}
      </Block>
    </>
  );
}

/**
 * 不可逆清单：操作 + 限定的仓库和分支（IrreversibleRule）；整张表一起提交，要老板本人确认。
 * 读不到时只写原因，不出“清单”和“加一条”：加一条是把整张清单写回去，读不到时现有清单当成空的，一写回就把原有规则冲掉了（老板 2026-12-06）。
 */
function Rules({ view }: { view: SettingsView }) {
  const act = useActions();
  const check = useSubmit();
  const [operation, setOperation] = useState('');
  const [repository, setRepository] = useState('');
  const [branch, setBranch] = useState('');
  const set = (rules: SettingsView['rawRules']) => act?.engine({ kind: 'rules.set', rules });
  const missingOperation = operation.trim() ? undefined : '要填操作';
  if (view.errors.rules) return <Problem text={view.errors.rules} />;
  return (
    <>
      <Block title="清单">
        {view.rules.length ? (
          view.rules.map((r) => (
            <Entry key={r.id} end={<Button size="sm" onClick={() => set(view.rawRules.filter((x) => x.ruleId !== r.id))}>移除</Button>}>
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
            <Text role="secondary" tone="tertiary">清单是空的</Text>
          </Entry>
        )}
      </Block>
      <Block title="加一条" note="岗位每次要做清单里的操作，都会先来找你批准">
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
              加进清单
            </Button>
          }
        >
          <FormRow label="操作" error={check.show(missingOperation)}>
            <Input label="操作" value={operation} placeholder="比如 git.push、deploy.production" onChange={(e) => setOperation(e.target.value)} />
          </FormRow>
          <FormRow label="仓库">
            <Input label="仓库" value={repository} placeholder="不填 = 所有仓库" onChange={(e) => setRepository(e.target.value)} />
          </FormRow>
          <FormRow label="分支">
            <Input label="分支" value={branch} placeholder="不填 = 所有分支" onChange={(e) => setBranch(e.target.value)} />
          </FormRow>
        </Form>
      </Block>
    </>
  );
}

/** 更新进度里的平常状态：不写出来（老板 2026-12-06） */
const quietStages = new Set(['没有在更新', '运行正常']);

/**
 * 版本与退版（老板 2026-12-06：设置里不能摆死东西）：不写组名。一行“引擎版本”，右边版本号；正在更新、更新失败、已退回上一版这些
 * 原样写在名字下面一行小字，平常状态不写。有上一版时才出第二行“上一版”+“退回上一版”，点了先弹小确认框；没有上一版时整页就一行。
 */
function Versions({ view }: { view: SettingsView }) {
  const act = useActions();
  const [confirm, setConfirm] = useState(false);
  const r = view.runtime;
  if (!r) return <Problem text={view.errors.runtime ?? '读不到版本'} />;
  const stage = r.stage && !quietStages.has(r.stage) ? r.stage : undefined;
  return (
    <>
      <Block>
        <Line name="引擎版本" line={stage} end={<Text tone="secondary" numeric>{r.build ?? '不知道'}</Text>} />
        {r.previous && (
          <Line
            name="上一版"
            line={`新版本出问题时，可以退回 ${r.previous}`}
            end={
              <Button size="sm" onClick={() => setConfirm(true)}>
                退回上一版
              </Button>
            }
          />
        )}
      </Block>
      {confirm && r.previous && (
        <Dialog title="退回上一版？" confirm="退回" onConfirm={() => act?.engine({ kind: 'runtime.rollback' })} onClose={() => setConfirm(false)}>
          <Text tone="secondary">引擎会换回 {r.previous}。</Text>
        </Dialog>
      )}
    </>
  );
}

function Workspaces({ view }: { view: SettingsView }) {
  const act = useActions();
  return (
    <Block title="已登记的目录">
      {view.folders.length ? (
        view.folders.map((f) => (
          <Entry key={f.id}>
            <Text tone="primary" truncate>{f.path}</Text>
          </Entry>
        ))
      ) : (
        <Entry>
          <Text role="secondary" tone="tertiary">还没有</Text>
        </Entry>
      )}
      <Entry
        end={
          <Button size="sm" onClick={() => act?.engine({ kind: 'folder.add' })}>
            加一个目录
          </Button>
        }
      />
    </Block>
  );
}

/**
 * 设置 · 外观（Spec §3，照 macOS 外观设置）：三组。① 界面（基础版 + 扩展登记的界面，只在登记了别的界面时出现）；
 * ② 深浅（三张小窗预览：跟随系统 / 浅色 / 深色）、主题色（一排色块）；③ 文字大小（小 / 标准 / 大，只缩放对话和汇报的阅读字号）、动效（跟随系统 / 少一些 / 正常）。
 * 都存在这台电脑上，换了立刻生效，停在原来那一页；两套界面同一个接口、同样的排法（shared/appearance）。
 */
function Appearance() {
  const { id, skins } = useSkin();
  const look = useAppearance();
  return (
    <>
      {skins.length > 0 && (
        <Block note="换界面只换样子，岗位、业务和对话都还在">
          <Entry end={<Segmented label="界面" value={id} options={[{ value: baseSkin, label: '基础版' }, ...skins.map((s) => ({ value: s.id, label: s.label }))]} onChange={setSkin} />}>
            <Text tone="primary">界面</Text>
          </Entry>
        </Block>
      )}
      <Block>
        <Entry end={<ThemeTiles label="深浅" value={look.mode} options={themeModes.map((m) => ({ ...m, look: m.value === 'system' ? 'split' : m.value }))} onChange={setThemeMode} />}>
          <Text tone="primary">深浅</Text>
        </Entry>
        <Entry end={<Swatches label="主题色" value={look.accent} options={accents.map((a) => ({ value: a.id, label: a.label, color: `var(--color-swatch-${a.id})` }))} onChange={setAccent} />}>
          <Text tone="primary">主题色</Text>
        </Entry>
      </Block>
      <Block note="文字大小只改对话和汇报的字号；动效跟随系统时，照系统的“减弱动态效果”">
        <Entry end={<Segmented label="文字大小" value={look.text} options={textSizes} onChange={setTextSize} />}>
          <Text tone="primary">文字大小</Text>
        </Entry>
        <Entry end={<Segmented label="动效" value={look.motion} options={motionModes} onChange={setMotion} />}>
          <Text tone="primary">动效</Text>
        </Entry>
      </Block>
    </>
  );
}

const pages: Record<SettingsSection, (p: { view: SettingsView }) => ReactNode> = {
  accounts: Accounts,
  notifications: Notifications,
  appearance: Appearance,
  company: Company,
  usage: Usage,
  rules: Rules,
  versions: Versions,
  workspaces: Workspaces,
};

/**
 * 设置类弹窗的框（设置、业务设置、岗位设置共用，Spec §3）：左栏分区（暗一档，可以分组，组名是小节名）、右边当前分区的页标题（20 号粗体）和一组一组的行，直接铺在弹窗底上；
 * 打开时下面的应用不可操作；Esc、点外面、右上角的关闭都关上。
 */
export function SettingsFrame<K extends string>({
  frame,
  label,
  heading,
  groups: sectionGroups,
  current,
  onPick,
  onClose,
  closeLabel,
  children,
}: {
  frame: string;
  /** 读屏念的弹窗名：设置 / 业务设置 · 业务名 / 岗位设置 · 岗位名 */
  label: string;
  /** 左栏顶上：设置 / 业务名 / 岗位名 */
  heading: string;
  groups: readonly { label?: string; sections: readonly FrameSection<K>[] }[];
  current: K;
  onPick: (key: K) => void;
  onClose: () => void;
  closeLabel: string;
  children: ReactNode;
}) {
  useEscape(onClose);
  const title = sectionGroups.flatMap((g) => g.sections).find((s) => s.key === current)?.label ?? '';
  return (
    <Surface variant="scrim" className={styles['scrim']}>
      <div className={styles['backdrop']} onClick={onClose} />
      <Surface variant="overlay" className={styles['dialog']} frame={frame} dialog={label}>
        <Surface as="nav" variant="sunken" className={styles['nav']}>
          <div className={styles['title']}>
            <Text role="heading" truncate>{heading}</Text>
          </div>
          {sectionGroups.map((g, i) => (
            <div key={g.label ?? i} className={styles['group']} {...(g.label ? { 'aria-label': g.label } : {})}>
              {g.label && <SectionLabel>{g.label}</SectionLabel>}
              {g.sections.map((s) => (
                <ListRow key={s.key} leading={<Icon icon={s.icon} />} current={s.key === current} onClick={() => onPick(s.key)}>
                  <Text tone="primary">{s.label}</Text>
                </ListRow>
              ))}
            </div>
          ))}
        </Surface>
        <section className={styles['content']}>
          <div className={styles['head']}>
            <Text role="page">{title}</Text>
            <span className={styles['grow']} />
            <IconButton icon={X} label={closeLabel} size="sm" onClick={onClose} />
          </div>
          <div className={styles['body']}>{children}</div>
        </section>
      </Surface>
    </Surface>
  );
}

/**
 * 设置是弹窗，不是页面（老板在 UI 实验里定的）。低频、需要时才打开；左栏按作用域分“公司”“这台电脑”两组（Spec §3）。
 * 右边直接铺在弹窗底上：一组一组，组名一行粗字、一行一项左名右控件、行间 0.5px 细线、说明一行小字（2026-12-06）。每个分区都接真接口。
 */
export function SettingsDialog({ section, view }: { section: SettingsSection; view: SettingsView }) {
  const act = useActions();
  const current = settingsGroups.some((g) => g.sections.some((s) => s.key === section)) ? section : 'company';
  const Page = pages[current];
  return (
    <SettingsFrame frame="settings" label="设置" heading="设置" groups={settingsGroups} current={current} onPick={(key) => act?.settings(key)} onClose={() => act?.settings(undefined)} closeLabel="关上设置">
      <Page key={`${current}:${view.company}:${view.office}`} view={view} />
    </SettingsFrame>
  );
}
