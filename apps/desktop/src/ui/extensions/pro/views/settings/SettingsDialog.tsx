import { AnimatePresence, motion } from 'motion/react';
import { useState, type ReactNode } from 'react';
import { Bell, Blocks, Bot, ChevronRight, FolderOpen, History, Palette, Settings2, X, type LucideIcon } from 'lucide-react';
import { useActions, type RevisionView, type SettingsSection, type SettingsView, type Subject, type TemplatePluginItem } from '../../../../features/desk/index.js';
import { notify, openNotifySettings, useAgentIcons, useNotifyStatus } from '../../../../shared/api/index.js';
import { accents, motionModes, setAccent, setMotion, setTextSize, setThemeMode, textSizes, themeModes, useAppearance } from '../../../../shared/appearance/index.js';
import { baseSkin, setSkin, useSkin } from '../../../../shared/skin/index.js';
import { Swatches } from '../../ui/Swatches.js';
import { ThemePicker } from './ThemePicker.js';
import { Button, IconButton, Segmented, Switch, TextInput } from '../../ui/controls.js';
import { Dialog } from '../../ui/Menu.js';
import { Ask } from '../../ui/Ask.js';
import { Row, Tag } from '../../ui/parts.js';
import { fade } from '../../ui/springs.js';
import styles from './Settings.module.css';
import { Field, useCheck } from '../../ui/Field.js';

export { Field, useCheck };

export interface FrameSection<K extends string> {
  key: K;
  icon: LucideIcon;
  label: string;
}

/**
 * 设置（⌘,）只放 RawDesk 本机的事：换一家公司还在的（老板 2026-12-06：设置按 本机 → 公司 → 业务 → 岗位 分层）。
 * 公司、业务、岗位各有自己的设置，从它们自己身上打开。也给 ⌘K 搜索用。
 */
export const settingsGroups: readonly { label?: string; sections: readonly FrameSection<SettingsSection>[] }[] = [
  {
    sections: [
      { key: 'general', icon: Settings2, label: '通用' },
      { key: 'appearance', icon: Palette, label: '外观' },
      { key: 'notifications', icon: Bell, label: '通知' },
      { key: 'agents', icon: Bot, label: 'Agent 登录' },
      { key: 'templates', icon: Blocks, label: '模板' },
      { key: 'files', icon: FolderOpen, label: '文件访问' },
      { key: 'versions', icon: History, label: '版本' },
    ],
  },
];

/**
 * 设置、岗位设置、业务设置共用的弹窗样子：左边分区（压暗一档，选中块用弹簧滑），右边当前分区，分区之间淡入淡出。
 * pageKey 带上数据版本：保存后引擎回新版本，分区按新版本重新读。
 */
/** 设置的一级：公司、业务、岗位各是一层，路径从公司往下排 */
export interface Step {
  label: string;
  go: () => void;
}

export function Frame<K extends string>(p: {
  open: boolean;
  label: string;
  heading: string;
  groups: readonly { label?: string; sections: readonly FrameSection<K>[] }[];
  current: K;
  onPick: (key: K) => void;
  onClose: () => void;
  closeLabel: string;
  pageKey: string;
  /** 上面几层（公司 › 业务），点哪一级就打开那一级的设置；本机设置没有 */
  path?: readonly Step[];
  children: ReactNode;
}) {
  const title = p.groups.flatMap((g) => g.sections).find((s) => s.key === p.current)?.label ?? '';
  // 读屏念的弹窗名和基础版一样：设置 / 岗位设置 · 岗位名 / 业务设置 · 业务名
  const name = p.heading && p.heading !== p.label ? `${p.label} · ${p.heading}` : p.label;
  return (
    <Dialog open={p.open} onClose={p.onClose} label={name}>
      <nav className={styles['nav']} aria-label={`${p.label}分区`}>
        {p.path?.length ? (
          <ol className={styles['trail']} aria-label="上级">
            {p.path.map((step) => (
              <li key={step.label}>
                <button type="button" onClick={step.go}>
                  {step.label}
                </button>
                <ChevronRight size={12} strokeWidth={2} aria-hidden />
              </li>
            ))}
          </ol>
        ) : null}
        <h2 className={styles['navTitle']}>{p.heading}</h2>
        {p.groups.map((g, i) => (
          <div key={g.label ?? i} className={styles['navGroup']} {...(g.label ? { 'aria-label': g.label } : {})}>
            {g.label && <span className={styles['navLabel']}>{g.label}</span>}
            {g.sections.map(({ key, icon: I, label }) => (
              <Row key={key} group={p.label} current={key === p.current} lead={<I size={16} strokeWidth={1.75} />} onClick={() => p.onPick(key)}>
                {label}
              </Row>
            ))}
          </div>
        ))}
      </nav>
      <section className={styles['content']}>
        <header className={styles['head']}>
          <h2>{title}</h2>
          <IconButton icon={X} label={p.closeLabel} onClick={p.onClose} />
        </header>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={p.pageKey} className={styles['scroll']} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0, transition: fade }} exit={{ opacity: 0, transition: fade }}>
            {p.children}
          </motion.div>
        </AnimatePresence>
      </section>
    </Dialog>
  );
}

const drivers = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'agy', label: 'Antigravity' },
] as const;

/** 卡里的表单：一项一行，右下角一个按钮 */
export function Form({ children, action }: { children: ReactNode; action: ReactNode }) {
  return (
    <div className={styles['form']}>
      {children}
      <div className={styles['actions']}>{action}</div>
    </div>
  );
}

export function Block({ title, children, foot }: { title?: string; children: ReactNode; foot?: ReactNode }) {
  return (
    <section className={styles['block']}>
      {title && <h3 className={styles['blockTitle']}>{title}</h3>}
      <div className={styles['card']}>{children}</div>
      {foot && <p className={styles['foot']}>{foot}</p>}
    </section>
  );
}

/** 一行（56 高）：左边可选一个图标（跨两行字），字（主 + 下面一行小字），右边控件 */
export function Entry({ children, end, sub, lead }: { children?: ReactNode; end?: ReactNode; sub?: ReactNode; lead?: ReactNode }) {
  return (
    <div className={styles['entry']}>
      {lead}
      <span className={styles['entryText']}>
        {children && <span className={styles['entryMain']}>{children}</span>}
        {sub && <span className={styles['entrySub']}>{sub}</span>}
      </span>
      {end !== undefined && <span className={styles['entryEnd']}>{end}</span>}
    </div>
  );
}

/** 修改记录（公司、业务、岗位共用）：新的在前，除了最新一版都能恢复 */
export function Revisions({ list, error, subject }: { list: readonly RevisionView[]; error?: string | undefined; subject: Subject }) {
  const run = useActions()?.engine;
  return (
    <Block>
      {error && <Entry sub={error} />}
      {!error && list.length === 0 && <Entry sub="暂无记录" />}
      {list.map((r, i) => (
        <Entry key={`${r.version}-${r.what}`} sub={r.who} end={i > 0 && <Button onClick={() => run?.({ kind: 'revision.restore', subject, version: r.version, what: r.what })}>恢复此版本</Button>}>
          {`第 ${r.version} 版 · ${r.fields}`}
        </Entry>
      ))}
    </Block>
  );
}

export function Problem({ text }: { text?: string | undefined }) {
  return text ? <p className={styles['problem']}>{text}</p> : null;
}


function Accounts({ view }: { view: SettingsView }) {
  const act = useActions();
  const icons = useAgentIcons();
  const check = useCheck();
  const [adding, setAdding] = useState<(typeof drivers)[number]>();
  const [removing, setRemoving] = useState<{ id: string; name: string }>();
  const [configRef, setConfig] = useState('');
  const [authMode, setAuth] = useState<'subscription' | 'apiKey'>('subscription');
  const missing = configRef.trim() ? undefined : '请选择配置目录';
  return (
    <>
      <Block>
        {drivers.map((d) => {
          const mine = view.accounts.filter((a) => a.driver === d.value);
          const src = icons[d.value];
          return (
            <div key={d.value} className={styles['provider']}>
              <Entry
                lead={<span className={styles['logo']}>{src ? <img src={src} alt="" /> : <Bot size={16} strokeWidth={1.75} />}</span>}
                end={
                  d.value === 'agy' ? (
                    // 照 Orca：agy 一台电脑只有一份登录，先在 agy 里登好，再存下来；切换就是换这份登录
                    <Button variant="soft" onClick={() => act?.engine({ kind: 'accounts.configure', params: { action: 'saveAgy' } })}>
                      保存当前账号
                    </Button>
                  ) : (
                    <Button variant="soft" onClick={() => setAdding(d)}>
                      添加账号…
                    </Button>
                  )
                }
                sub={mine.length || (d.value === 'agy' && view.agyAccounts?.length) ? undefined : '默认登录'}
              >
                {d.label}
              </Entry>
              {d.value === 'agy' &&
                (view.agyAccounts ?? []).map((a) => (
                  <div key={a.id} className={styles['account']}>
                    <span>{a.name}</span>
                    {a.current ? (
                      <Tag tone="ok">当前</Tag>
                    ) : (
                      <span className={styles['accountActions']}>
                        <Button variant="soft" onClick={() => act?.engine({ kind: 'accounts.configure', params: { action: 'selectAgy', id: a.id } })}>
                          切换
                        </Button>
                        <Button variant="soft" onClick={() => setRemoving(a)}>
                          删除
                        </Button>
                      </span>
                    )}
                  </div>
                ))}
              {mine.map((a) => (
                <div key={a.accountRef} className={styles['account']}>
                  <span>{a.accountRef}</span>
                  <span className={styles['entrySub']}>{a.authMode}</span>
                </div>
              ))}
            </div>
          );
        })}
      </Block>
      <Block title="自动换账号">
        {view.autoSwitch === undefined ? (
          view.errors.accounts ? <Problem text={view.errors.accounts} /> : null
        ) : (
          <Entry
            end={
              <Switch
                checked={view.autoSwitch}
                label="额度用完时自动换账号"
                onChange={(enabled) => act?.engine({ kind: 'accounts.configure', params: { action: 'automatic', enabled } })}
              />
            }
          >
            额度用完时自动换账号
          </Entry>
        )}
      </Block>
      <Ask
        open={!!removing}
        title={`删除 ${removing?.name ?? ''}？`}
        confirm="删除"
        onClose={() => setRemoving(undefined)}
        onConfirm={() => {
          if (removing) act?.engine({ kind: 'accounts.configure', params: { action: 'deleteAgy', id: removing.id } });
          setRemoving(undefined);
        }}
      >
        {null}
      </Ask>
      {/* 登记账号是一个小弹窗（和 CSS 版一样），不在卡里就地展开 */}
      <Ask
        open={!!adding}
        title={adding ? `添加 ${adding.label} 账号` : '添加账号'}
        confirm="添加"
        onClose={() => setAdding(undefined)}
        onConfirm={() =>
          check.submit([missing], () => {
            if (adding) act?.engine({ kind: 'account.register', driverId: adding.value, configRef: configRef.trim(), authMode });
            setAdding(undefined);
            setConfig('');
          })
        }
      >
        <Field stacked group label="配置目录" error={check.show(missing)}>
          <span className={styles['pathPick']}>
            <span className={styles['path']} data-empty={!configRef || undefined}>
              {configRef || '未选择'}
            </span>
            <Button variant="soft" onClick={() => void act?.pickPath().then((p) => p && setConfig(p))}>
              选择目录…
            </Button>
          </span>
        </Field>
        <Field stacked group label="登录方式">
          <Segmented label="登录方式" value={authMode} options={[['subscription', '订阅'], ['apiKey', 'API 密钥']]} onChange={setAuth} />
        </Field>
      </Ask>
    </>
  );
}

/** 系统通知那一行的状态：按这个窗口开着以后最近一次弹的结果说 */
const systemLines: Record<string, string> = {
  shown: '已允许',
  failed: '未允许',
  unsupported: '不支持',
  invalid: '发送失败',
};

/** 系统通知：系统权限（没允许时给“打开系统设置…”）+ 测试通知 */
function SystemNotify() {
  const status = useNotifyStatus();
  const line = !status.supported ? systemLines['unsupported'] : status.last ? systemLines[status.last] : '未检测';
  const refused = status.supported && status.last !== undefined && status.last !== 'shown';
  return (
    <Block title="系统通知">
      <Entry
        end={
          <>
            <span className={styles['value']}>{line}</span>
            {refused && status.settings && (
              <Button variant="soft" onClick={() => void openNotifySettings()}>
                打开系统设置…
              </Button>
            )}
          </>
        }
      >
        系统权限
      </Entry>
      <Entry end={<Button variant="soft" onClick={() => void notify({ tag: 'rawdesk-test', title: 'RawDesk', body: '测试通知', sound: false })}>发送</Button>}>测试通知</Entry>
    </Block>
  );
}

/**
 * 通用（老板 2026-12-11 设置对照第 1、10 条，和基础版同两项）：本机名称（别的电脑、配对时看到的名字；没改过时是电脑名）、
 * Agent 工作时防止电脑休眠（照 T3 Code 的 Keep awake while agents work，默认关）。这台电脑不支持时那一行不出现。
 */
function ProGeneral({ view }: { view: SettingsView }) {
  const act = useActions();
  const awake = view.keepAwake;
  return (
    <>
      <Block>{view.deviceName ? <ProDeviceName key={view.deviceName.name} name={view.deviceName.name} /> : <Problem text={view.errors.device ?? '正在读取本机名称'} />}</Block>
      {awake ? (
        awake.supported && (
          <Block>
            <Entry
              sub={awake.holding ? `正在防止休眠 · ${awake.working} 个岗位在工作` : undefined}
              end={<Switch checked={awake.on} label="Agent 工作时防止电脑休眠" onChange={(enabled) => act?.engine({ kind: 'power.keepAwake', enabled })} />}
            >
              Agent 工作时防止电脑休眠
            </Entry>
          </Block>
        )
      ) : (
        <Problem text={view.errors.power} />
      )}
    </>
  );
}

/** 本机名称：改完点保存；读到新名字时整块重来（key 是名字） */
function ProDeviceName({ name: saved }: { name: string }) {
  const act = useActions();
  const check = useCheck();
  const [name, setName] = useState(saved);
  const missing = name.trim() ? undefined : '请输入本机名称';
  return (
    <Form
      action={
        <Button variant="primary" disabled={name.trim() === saved} onClick={() => check.submit([missing], () => act?.engine({ kind: 'device.rename', name: name.trim() }))}>
          保存
        </Button>
      }
    >
      <Field label="本机名称" error={check.show(missing)}>
        <TextInput value={name} maxLength={64} invalid={!!check.show(missing)} onChange={(e) => setName(e.target.value)} />
      </Field>
    </Form>
  );
}

function Notifications({ view }: { view: SettingsView }) {
  const act = useActions();
  const n = view.notifications;
  return (
    <>
      {n ? (
        <Block>
          <Entry end={<Switch checked={n.enabled} label="允许通知" onChange={(enabled) => act?.engine({ kind: 'notifications', enabled, sound: n.sound })} />}>允许通知</Entry>
          <Entry end={<Switch checked={n.sound} label="播放声音" onChange={(sound) => act?.engine({ kind: 'notifications', enabled: n.enabled, sound })} />}>播放声音</Entry>
        </Block>
      ) : (
        <Problem text={view.errors.notifications ?? '无法读取通知设置'} />
      )}
      <SystemNotify />
    </>
  );
}

/**
 * 外观，照 macOS 系统设置 › 外观：一行一项，名字在左、控件在右。
 * 第一组是整套界面（Pro / 基础版）；第二组深浅（三张小窗口预览）和主题色；第三组文字大小和动效。两套界面共用同一份外观存值（rawdesk.appearance）。
 */
function Appearance() {
  const { id, skins } = useSkin();
  const look = useAppearance();
  const options = [[baseSkin, '基础版'] as const, ...skins.map((s) => [s.id, s.label] as const)];
  return (
    <>
      <Block>
        <Entry end={<Segmented label="界面" value={id} options={options} onChange={setSkin} />}>界面</Entry>
      </Block>
      <Block>
        <Entry end={<ThemePicker value={look.mode} options={themeModes} onChange={setThemeMode} />}>主题</Entry>
        <Entry end={<Swatches label="强调色" value={look.accent} options={accents.map((a) => ({ value: a.id, label: a.label, color: `var(--p-swatch-${a.id})` }))} onChange={setAccent} />}>强调色</Entry>
      </Block>
      <Block>
        <Entry end={<Segmented label="文字大小" value={look.text} options={textSizes.map((t) => [t.value, t.label] as const)} onChange={setTextSize} />}>文字大小</Entry>
        <Entry end={<Segmented label="动效" value={look.motion} options={motionModes.map((m) => [m.value, m.label] as const)} onChange={setMotion} />}>动效</Entry>
      </Block>
    </>
  );
}

/**
 * 版本与退版：照“关于本机 / 关于 Chrome”，一行写清现在的版本，正在更新时下面一行小字写到哪一步；
 * 有可退的上一版才出现“退回上一版”（点了先确认），没有就不摆一颗常灰的按钮。
 */

function Versions({ view }: { view: SettingsView }) {
  const act = useActions();
  const [asking, setAsking] = useState(false);
  const r = view.runtime;
  if (!r) return <Problem text={view.errors.runtime ?? '无法读取版本'} />;
  return (
    <Block>
      {r.desktop && <Entry end={<span className={styles['value']}>{r.desktop}</span>}>桌面版本</Entry>}
      {r.instance && <Entry end={<span className={styles['value']}>{r.instance.slice(0, 12)}</span>}>当前实例</Entry>}
      <Entry sub={r.stage} end={<span className={styles['value']}>{r.build ?? '未知'}</span>}>
        引擎版本
      </Entry>
      {r.previous && (
        <Entry end={<><span className={styles['value']}>{r.previous}</span><Button onClick={() => setAsking(true)}>回退…</Button></>}>
          上一版本
        </Entry>
      )}
      <Ask
        open={asking}
        title={`回退到 ${r.previous}？`}
        confirm={`回退到 ${r.previous}`}
        onClose={() => setAsking(false)}
        onConfirm={() => {
          act?.engine({ kind: 'runtime.rollback' });
          setAsking(false);
        }}
      >
        <p>引擎将切换到 {r.previous}。</p>
      </Ask>
    </Block>
  );
}

/**
 * 模板：列出装着的组织模板（plugins.list），名称、版本、能不能用（不能用写原因）；
 * 能卸载（先确认，说明已有组织会保留）、装回卸掉的预装模板、从本地文件夹安装（和基础版同一组动作）
 */
function Templates({ view }: { view: SettingsView }) {
  const act = useActions();
  const [uninstalling, setUninstalling] = useState<TemplatePluginItem>();
  const installed = view.templates.filter((t) => t.status !== 'uninstalled');
  const uninstalled = view.templates.filter((t) => t.status === 'uninstalled');
  const install = async () => {
    const dir = await act?.pickPath();
    if (dir) act?.engine({ kind: 'plugin.install', path: dir });
  };
  const sub = (t: TemplatePluginItem) =>
    [`v${t.version}`, t.description, t.status === 'unavailable' ? (t.reason ? `不可用原因：${t.reason}` : '当前不可用') : undefined].filter(Boolean).join(' · ');
  return (
    <>
      <Block title="已安装模板" foot="卸载模板不会删除已创建的组织和历史记录；预装模板卸载后可随时装回。">
        {view.errors.plugins ? (
          <Problem text={view.errors.plugins} />
        ) : installed.length ? (
          installed.map((t) => (
            <Entry
              key={t.id}
              sub={sub(t)}
              end={
                <>
                  <Tag tone={t.status === 'available' ? 'ok' : 'attn'}>{t.status === 'available' ? '可用' : '不可用'}</Tag>
                  <Button onClick={() => setUninstalling(t)}>卸载…</Button>
                </>
              }
            >
              {t.name}
            </Entry>
          ))
        ) : (
          <Entry sub={view.pluginsLoaded ? '暂无已安装模板' : '正在读取模板列表…'} />
        )}
        <Entry
          end={
            <Button variant="soft" onClick={() => void install()}>
              从文件夹安装…
            </Button>
          }
        />
      </Block>
      {uninstalled.length > 0 && (
        <Block title="已卸载的预装模板">
          {uninstalled.map((t) => (
            <Entry key={t.id} sub={sub(t)} end={<Button variant="soft" onClick={() => act?.engine({ kind: 'plugin.restore', id: t.id })}>装回</Button>}>
              {t.name}
            </Entry>
          ))}
        </Block>
      )}
      <Ask
        open={!!uninstalling}
        title={`卸载「${uninstalling?.name ?? ''}」？`}
        confirm="卸载"
        danger
        onClose={() => setUninstalling(undefined)}
        onConfirm={() => {
          if (uninstalling) act?.engine({ kind: 'plugin.uninstall', id: uninstalling.id });
          setUninstalling(undefined);
        }}
      >
        <p>卸载后，已按此模板创建的组织、岗位和聊天记录都会保留；只是新建组织时不再列出该模板，其组织图树形布局和规则约束也会停用。</p>
      </Ask>
    </>
  );
}

function Workspaces({ view }: { view: SettingsView }) {
  const act = useActions();
  return (
    <Block title="允许访问的文件夹">
      {view.folders.length ? (
        view.folders.map((f) => (
          <Entry key={f.id}>
            <span className={styles['path']}>{f.path}</span>
          </Entry>
        ))
      ) : (
        <Entry sub="暂无目录" />
      )}
      <Entry
        end={
          <Button variant="soft" onClick={() => void act?.pickFolder()}>
            添加目录…
          </Button>
        }
      />
    </Block>
  );
}

const pages: Record<SettingsSection, (p: { view: SettingsView }) => ReactNode> = {
  general: ProGeneral,
  appearance: Appearance,
  notifications: Notifications,
  agents: Accounts,
  templates: Templates,
  files: Workspaces,
  versions: Versions,
};

/** 设置弹窗（本机；低频、需要时才打开）。每个分区都接真接口 */
export function SettingsDialog({ section, view }: { section: SettingsSection | undefined; view: SettingsView }) {
  const act = useActions();
  const current = section ?? 'appearance';
  const Page = pages[current];
  return (
    <Frame
      open={!!section}
      label="设置"
      heading="设置"
      groups={settingsGroups}
      current={current}
      onPick={(key) => act?.settings(key)}
      onClose={() => act?.settings(undefined)}
      closeLabel="关闭设置"
      pageKey={current}
    >
      <Page view={view} />
    </Frame>
  );
}
