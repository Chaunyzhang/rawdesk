import { ChevronLeft, X } from 'lucide-react';
import { Children, useState, type ReactNode } from 'react';
import { AgentLogo, Button, Dialog, FormRow, Icon, IconButton, Input, ListRow, SectionLabel, Segmented, Surface, Swatches, Switch, Tag, Text, ThemeTiles, useEscape, useSubmit } from '../shared/ui/index.js';
import { useActions, type MoneyLine, type RevisionView, type SettingsSection, type SettingsView, type Subject, type TemplatePluginItem } from '../features/desk/index.js';
import { baseSkin, setSkin, useSkin } from '../shared/skin/index.js';
import { accents, motionModes, setAccent, setMotion, setTextSize, setThemeMode, textSizes, themeModes, useAppearance } from '../shared/appearance/index.js';
import { notify, openNotifySettings, useAgentIcons, useNotifyStatus } from '../shared/api/index.js';
import styles from './SettingsDialog.module.css';

import { settingsSections, type FrameSection } from './sections.js';
export { settingsSections, type FrameSection };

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
 * 没有可挑的目录时的一行（三个设置弹窗共用）：名字 + 一行小字写现在的值（路径 / 未设置 / 暂无目录），右边给能做的那一步“添加目录…”。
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
          添加目录…
        </Button>
      }
    />
  );
}

/** 读不出来时的一行原因（业务设置弹窗也用） */
export function Problem({ text }: { text?: string | undefined }) {
  return text ? <Text role="secondary" tone="tertiary">{text}</Text> : null;
}

/** 百万分之一货币单位 → “$1.23” */
export const money = (n: number, currency = 'USD') => `${currency === 'USD' ? '$' : `${currency} `}${(n / 1_000_000).toFixed(2)}`;

/** 订阅窗口的额度是万分比 → “42%” */
export const percent = (n: number) => `${Math.round(n / 100)}%`;

/** 一行用量的小字：“已用 $x（+ $y 进行中）· 上限 $z / 不限”（公司设置 › 用量、业务设置 › 基本 › 预算） */
export function spent(line: MoneyLine): string {
  const show = (n: number) => (line.unit === 'percent' ? percent(n) : money(n, line.currency));
  return `已用 ${show(line.used)}${line.reserved > 0 ? ` + ${show(line.reserved)} 进行中` : ''} · 上限 ${line.limit !== undefined ? show(line.limit) : '不限'}`;
}

/**
 * 修改记录（公司、业务、岗位三层共用）：新的在前，一行“第 n 版 · 改了哪些”+ 谁改的，旧版本右边“恢复此版本”（恢复也是新的一版）。
 * 读不到时只写原因
 */
export function RevisionList({ revisions, error, subject }: { revisions: RevisionView[]; error?: string | undefined; subject: Subject }) {
  const run = useActions()?.engine;
  return (
    <Block>
      {error && (
        <Entry>
          <Text role="secondary" tone="tertiary">{error}</Text>
        </Entry>
      )}
      {!error && revisions.length === 0 && (
        <Entry>
          <Text role="secondary" tone="tertiary">暂无记录</Text>
        </Entry>
      )}
      {revisions.map((r, i) => (
        <Entry
          key={`${r.version}-${r.what}`}
          end={
            i > 0 && (
              <Button size="sm" variant="ghost" onClick={() => run?.({ kind: 'revision.restore', subject, version: r.version, what: r.what })}>
                恢复此版本
              </Button>
            )
          }
        >
          <Text tone="primary" truncate>{`第 ${r.version} 版 · ${r.fields}`}</Text>
          <Text role="secondary" tone="tertiary">{r.who}</Text>
        </Entry>
      ))}
    </Block>
  );
}

/** 添加账号的小弹窗：配置目录 + 登录方式 */
function Register({ driver, onClose }: { driver: (typeof drivers)[number]; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [configRef, setConfig] = useState('');
  const [authMode, setAuth] = useState<'subscription' | 'apiKey'>('subscription');
  const missing = configRef.trim() ? undefined : '请输入配置目录';
  return (
    <Dialog
      title={`添加 ${driver.label} 登录`}
      confirm="添加"
      onConfirm={() => check.submit([missing], () => act?.engine({ kind: 'account.register', driverId: driver.value, configRef: configRef.trim(), authMode }))}
      onClose={onClose}
    >
      <FormRow stacked label="配置目录" error={check.show(missing)}>
        <Input label="配置目录" value={configRef} placeholder="~/.rawdesk-claude" onChange={(e) => setConfig(e.target.value)} />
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
 * 设置 · Agent 登录（Spec §3；原“账号”，老板 2026-12-06 改名）：照 ChatGPT“连接的应用”、Claude“连接器”，一家 Agent 一行（图标、名字、没添加过时写“默认登录”、右边“添加账号…”），
 * 添加过的账号挂在那一家下面；添加在小弹窗里。三家固定都在，没添加过也不塌。
 */
function Accounts({ view }: { view: SettingsView }) {
  const icons = useAgentIcons();
  const [adding, setAdding] = useState<(typeof drivers)[number]>();
  return (
    <>
      <Block>
        {drivers.map((d) => {
          const mine = view.accounts.filter((a) => a.driver === d.value);
          return (
            <div key={d.value} className={styles['provider']}>
              <Entry
                end={
                  <Button size="sm" onClick={() => setAdding(d)}>
                    添加登录…
                  </Button>
                }
              >
                <AgentLogo harness={d.value} src={icons[d.value]} size="lg" />
                <span className={styles['who']}>
                  <Text tone="primary">{d.label}</Text>
                  <Text role="secondary" tone="tertiary">{mine.length ? `${mine.length} 个登录` : '默认登录'}</Text>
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

/** 系统权限那一行的值：按这个窗口开着以后最近一次弹的结果写；系统弹不出时提醒改在窗口右上角出（不写出来） */
const systemLines: Record<string, string> = {
  shown: '已允许',
  failed: '未允许',
  unsupported: '不支持',
  invalid: '发送失败',
};

/** 系统通知（Spec §3 设置 · 本机 · 通知）：系统权限（已允许 / 未允许 / 不支持 / 发送失败 / 未检测，没允许时右边给“打开系统设置…”）+ 测试通知 [发送] */
function SystemNotify() {
  const status = useNotifyStatus();
  const value = !status.supported ? systemLines['unsupported'] : status.last ? systemLines[status.last] : '未检测';
  const refused = status.supported && status.last !== undefined && status.last !== 'shown';
  return (
    <Block title="系统通知">
      <Entry
        end={
          <>
            <Text tone="secondary">{value}</Text>
            {refused && status.settings && (
              <Button size="sm" onClick={() => void openNotifySettings()}>
                打开系统设置…
              </Button>
            )}
          </>
        }
      >
        <Text tone="primary">系统权限</Text>
      </Entry>
      <Entry end={<Button size="sm" onClick={() => void notify({ tag: 'rawdesk-test', title: 'RawDesk', body: '测试通知', sound: false })}>发送</Button>}>
        <Text tone="primary">测试通知</Text>
      </Entry>
    </Block>
  );
}

/**
 * 通用（老板 2026-12-11 设置对照第 1、10 条）：本机名称（别的电脑、配对时看到的名字；没改过时是电脑名）、
 * Agent 工作时防止电脑休眠（照 T3 Code 的 Keep awake while agents work，默认关）。这台电脑不支持时那一行不出现。
 */
function General({ view }: { view: SettingsView }) {
  const act = useActions();
  const awake = view.keepAwake;
  return (
    <>
      <Block>
        {view.deviceName ? <DeviceName key={view.deviceName.name} name={view.deviceName.name} /> : <Problem text={view.errors.device ?? '正在读取本机名称'} />}
      </Block>
      {awake ? (
        awake.supported && (
          <Block>
            <Line
              name="Agent 工作时防止电脑休眠"
              line={awake.holding ? `正在防止休眠 · ${awake.working} 个岗位在工作` : undefined}
              end={<Switch checked={awake.on} label="Agent 工作时防止电脑休眠" onChange={(enabled) => act?.engine({ kind: 'power.keepAwake', enabled })} />}
            />
          </Block>
        )
      ) : (
        <Problem text={view.errors.power} />
      )}
    </>
  );
}

/** 本机名称：改完点保存；读到新名字时整块重来（key 是名字） */
function DeviceName({ name: saved }: { name: string }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState(saved);
  const missing = name.trim() ? undefined : '请输入本机名称';
  return (
    <Form
      action={
        <Button size="sm" variant="primary" disabled={name.trim() === saved} onClick={() => check.submit([missing], () => act?.engine({ kind: 'device.rename', name: name.trim() }))}>
          保存
        </Button>
      }
    >
      <FormRow label="本机名称" error={check.show(missing)}>
        <Input label="本机名称" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
      </FormRow>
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
          <Entry end={<Switch checked={n.enabled} label="允许通知" onChange={(enabled) => act?.engine({ kind: 'notifications', enabled, sound: n.sound })} />}>
            <Text tone="primary">允许通知</Text>
          </Entry>
          <Entry end={<Switch checked={n.sound} label="播放声音" onChange={(sound) => act?.engine({ kind: 'notifications', enabled: n.enabled, sound })} />}>
            <Text tone="primary">播放声音</Text>
          </Entry>
        </Block>
      ) : (
        <Problem text={view.errors.notifications ?? '无法读取通知设置'} />
      )}
      <SystemNotify />
    </>
  );
}

/**
 * 版本（老板 2026-12-06：设置里不能摆死东西）：不写组名。一行“引擎版本”，右边版本号；正在更新、更新失败、已退回上一版这些
 * 原样写在名字下面一行小字（view.ts 的 stages），平常状态数据层就不给。有上一版时才出第二行“上一版本”，右边版本号 +“回退…”，点了先弹确认框（按钮“回退到 x”）；没有上一版时整页就一行。
 */
function Versions({ view }: { view: SettingsView }) {
  const act = useActions();
  const [confirm, setConfirm] = useState(false);
  const r = view.runtime;
  if (!r) return <Problem text={view.errors.runtime ?? '无法读取版本'} />;
  return (
    <>
      <Block>
        {r.desktop && <Line name="桌面版本" end={<Text tone="secondary" numeric>{r.desktop}</Text>} />}
        {r.instance && <Line name="当前实例" end={<Text tone="secondary" numeric>{r.instance.slice(0, 12)}</Text>} />}
        <Line name="引擎版本" line={r.stage} end={<Text tone="secondary" numeric>{r.build ?? '未知'}</Text>} />
        {r.previous && (
          <Line
            name="上一版本"
            end={
              <>
                <Text tone="secondary" numeric>{r.previous}</Text>
                <Button size="sm" onClick={() => setConfirm(true)}>
                  回退…
                </Button>
              </>
            }
          />
        )}
      </Block>
      {confirm && r.previous && (
        <Dialog title={`回退到 ${r.previous}？`} confirm={`回退到 ${r.previous}`} onConfirm={() => act?.engine({ kind: 'runtime.rollback' })} onClose={() => setConfirm(false)}>
          <Text tone="secondary">引擎将切换到 {r.previous}。</Text>
        </Dialog>
      )}
    </>
  );
}

/**
 * 设置 · 模板：列出 plugins.list 里的组织模板，显示名称、介绍、可用状态（不可用时显示原因）；
 * 支持卸载（先确认并说明已有组织会保留）、装回已卸载的预装模板、从本地文件夹安装。
 */
function Templates({ view }: { view: SettingsView }) {
  const act = useActions();
  const [uninstalling, setUninstalling] = useState<TemplatePluginItem>();
  const installed = view.templates.filter((t) => t.status !== 'uninstalled');
  const uninstalled = view.templates.filter((t) => t.status === 'uninstalled');

  const installFromFolder = async () => {
    const dir = await act?.pickPath();
    if (dir) act?.engine({ kind: 'plugin.install', path: dir });
  };

  return (
    <>
      <Block title="已安装模板" note="卸载模板不会删除已创建的组织和历史记录；预装模板卸载后可随时装回。">
        {view.errors.plugins ? (
          <Entry>
            <Problem text={view.errors.plugins} />
          </Entry>
        ) : installed.length === 0 ? (
          <Entry>
            <Text role="secondary" tone="tertiary">
              {view.pluginsLoaded ? '暂无已安装模板' : '正在读取模板列表…'}
            </Text>
          </Entry>
        ) : (
          installed.map((tpl) => (
            <Entry
              key={tpl.id}
              end={
                <Button size="sm" onClick={() => setUninstalling(tpl)}>
                  卸载…
                </Button>
              }
            >
              <span className={styles['who']}>
                <span className={styles['tplHead']}>
                  <Text tone="primary">{tpl.name}</Text>
                  <Text role="caption" tone="tertiary" numeric>{`v${tpl.version}`}</Text>
                  <Tag tone={tpl.status === 'available' ? 'field' : 'warning'}>
                    {tpl.status === 'available' ? '可用' : '不可用'}
                  </Tag>
                </span>
                {tpl.description && <Text role="caption" tone="tertiary">{tpl.description}</Text>}
                {tpl.status === 'unavailable' && (
                  <Text role="caption" tone="danger">
                    {tpl.reason ? `不可用原因：${tpl.reason}` : '当前不可用'}
                  </Text>
                )}
              </span>
            </Entry>
          ))
        )}
        <Entry
          end={
            <Button size="sm" onClick={() => void installFromFolder()}>
              从文件夹安装…
            </Button>
          }
        />
      </Block>

      {uninstalled.length > 0 && (
        <Block title="已卸载的预装模板">
          {uninstalled.map((tpl) => (
            <Entry
              key={tpl.id}
              end={
                <Button size="sm" onClick={() => act?.engine({ kind: 'plugin.restore', id: tpl.id })}>
                  装回
                </Button>
              }
            >
              <span className={styles['who']}>
                <span className={styles['tplHead']}>
                  <Text tone="primary">{tpl.name}</Text>
                  <Text role="caption" tone="tertiary" numeric>{`v${tpl.version}`}</Text>
                  <Tag>已卸载</Tag>
                </span>
                {tpl.description && <Text role="caption" tone="tertiary">{tpl.description}</Text>}
              </span>
            </Entry>
          ))}
        </Block>
      )}

      {view.pluginErrors.length > 0 && (
        <Block title="插件扫描异常">
          {view.pluginErrors.map((err, i) => (
            <Line key={`${err.location}-${i}`} name={err.location} line={err.reason} />
          ))}
        </Block>
      )}

      {uninstalling && (
        <Dialog
          title={`卸载「${uninstalling.name}」？`}
          confirm="卸载"
          onClose={() => setUninstalling(undefined)}
          onConfirm={() => act?.engine({ kind: 'plugin.uninstall', id: uninstalling.id })}
        >
          <Text tone="secondary">
            卸载后，已按此模板创建的组织、岗位和聊天记录都会保留；只是新建组织时不再列出该模板，其组织图树形布局和规则约束也会停用。
          </Text>
        </Dialog>
      )}
    </>
  );
}

/**
 * 设置 · 文件访问（原本机的“工作目录”，老板 2026-12-06 改名）：允许 RawDesk 访问的文件夹。世界、节点、岗位上的“工作目录”都从这里挑，
 * 那几处仍叫工作目录
 */
function Files({ view }: { view: SettingsView }) {
  const act = useActions();
  return (
    <Block note="世界、节点、岗位的工作目录都从这些文件夹里挑">
      {view.folders.length ? (
        view.folders.map((f) => (
          <Entry key={f.id}>
            <Text tone="primary" truncate>{f.path}</Text>
          </Entry>
        ))
      ) : (
        <Entry>
          <Text role="secondary" tone="tertiary">暂无目录</Text>
        </Entry>
      )}
      <Entry
        end={
          <Button size="sm" onClick={() => act?.engine({ kind: 'folder.add' })}>
            添加目录…
          </Button>
        }
      />
    </Block>
  );
}

/**
 * 设置 · 外观（Spec §3，照 macOS 外观设置）：三组，都不写说明。① 界面（基础版 + 扩展登记的界面，只在登记了别的界面时出现）；
 * ② 主题（三张小窗预览：跟随系统 / 浅色 / 深色）、强调色（一排色块）；③ 文字大小（小 / 标准 / 大，只缩放对话和汇报的阅读字号）、动效（跟随系统 / 减少 / 标准）。
 * 都存在这台电脑上，换了立刻生效，停在原来那一页；两套界面同一个接口、同样的排法（shared/appearance）。
 */
function Appearance() {
  const { id, skins } = useSkin();
  const look = useAppearance();
  return (
    <>
      {skins.length > 0 && (
        <Block>
          <Entry end={<Segmented label="界面" value={id} options={[{ value: baseSkin, label: '基础版' }, ...skins.map((s) => ({ value: s.id, label: s.label }))]} onChange={setSkin} />}>
            <Text tone="primary">界面</Text>
          </Entry>
        </Block>
      )}
      <Block>
        <Entry end={<ThemeTiles label="主题" value={look.mode} options={themeModes.map((m) => ({ ...m, look: m.value === 'system' ? 'split' : m.value }))} onChange={setThemeMode} />}>
          <Text tone="primary">主题</Text>
        </Entry>
        <Entry end={<Swatches label="强调色" value={look.accent} options={accents.map((a) => ({ value: a.id, label: a.label, color: `var(--color-swatch-${a.id})` }))} onChange={setAccent} />}>
          <Text tone="primary">强调色</Text>
        </Entry>
      </Block>
      <Block>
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
  general: General,
  appearance: Appearance,
  notifications: Notifications,
  agents: Accounts,
  templates: Templates,
  files: Files,
  versions: Versions,
};

/**
 * 设置类弹窗的框（设置、公司设置、业务设置、岗位设置共用，Spec §3）：左栏分区（暗一档，可以分组，组名是小节名）、右边当前分区的页标题（20 号粗体）和一组一组的行，直接铺在弹窗底上；
 * 打开时下面的应用不可操作；Esc、点外面、右上角的关闭按钮都能关闭。
 * up：上一层（老板 2026-12-06 按主体分层，业务的上一层是公司，岗位的是所在业务或公司）：左栏标题前一个“‹”，点了换到上一层的设置，同侧栏业务二级页的返回。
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
  up,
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
  /** 上一层：读屏念“返回公司设置”这类，点了开上一层的设置 */
  up?: { label: string; onClick: () => void } | undefined;
  children: ReactNode;
}) {
  useEscape(onClose);
  const title = sectionGroups.flatMap((g) => g.sections).find((s) => s.key === current)?.label ?? '';
  return (
    <Surface variant="scrim" className={styles['scrim']}>
      <div className={styles['backdrop']} onClick={onClose} />
      <Surface variant="overlay" className={styles['dialog']} frame={frame} dialog={label}>
        <Surface as="nav" variant="sunken" className={styles['nav']}>
          <div className={[styles['title'], up && styles['up']].filter(Boolean).join(' ')}>
            {up && <IconButton icon={ChevronLeft} label={`返回${up.label}`} variant="option" size="sm" onClick={up.onClick} />}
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
 * 设置是弹窗，不是页面（老板在 UI 实验里定的）。低频、需要时才打开。这里只放本机的（老板 2026-12-06 按主体分层）：外观、通知、Agent 登录、文件访问、版本；
 * 入口是侧栏底部“设置”、⌘,、⌘K。右边直接铺在弹窗底上：一组一组，组名一行粗字、一行一项左名右控件、行间 0.5px 细线、说明一行小字（2026-12-06）。每个分区都接真接口。
 */
export function SettingsDialog({ section, view }: { section: SettingsSection; view: SettingsView }) {
  const act = useActions();
  const current = settingsSections.some((s) => s.key === section) ? section : 'appearance';
  const Page = pages[current];
  return (
    <SettingsFrame frame="settings" label="设置" heading="设置" groups={[{ sections: settingsSections }]} current={current} onPick={(key) => act?.settings(key)} onClose={() => act?.settings(undefined)} closeLabel="关闭设置">
      <Page key={current} view={view} />
    </SettingsFrame>
  );
}
