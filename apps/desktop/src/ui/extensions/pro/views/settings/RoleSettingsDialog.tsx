import { useState, type ReactNode } from 'react';
import { Bot, Clock, FolderOpen, History, Puzzle, ScrollText, UserRound, Wrench } from 'lucide-react';
import { autoMode, DEFAULT_NODE_KIND_LABEL, effortsOf, findModel, harnesses, modelsOf, repeats, useActions, type EngineOp, type Repeat, type RolePanelView, type RoleSection } from '../../../../features/desk/index.js';
import { pickFile, useAgentModels } from '../../../../shared/api/index.js';
import { Ask } from '../../ui/Ask.js';
import { Button, Select, Switch, TextArea, TextInput } from '../../ui/controls.js';
import { Field, useCheck } from '../../ui/Field.js';
import { Slider } from '../../ui/Slider.js';
import { ModelDetail } from '../chat/ModelDetail.js';
import { Block, Entry, Form, Frame, Problem, Revisions, type FrameSection, type Step } from './SettingsDialog.js';
import styles from './Settings.module.css';

/**
 * 岗位设置：分区、每节里的块、块里的行都和 CSS 版一一对应（同样的顺序、同样一项一行），两套界面切换时每一项落在同一个位置。
 * 每个分区自己保存（引擎里是各自的改动）；保存后引擎回新版本，分区按新版本重新读。
 */
const sections: readonly FrameSection<RoleSection>[] = [
  { key: 'basics', icon: UserRound, label: '基本' },
  { key: 'agent', icon: Bot, label: 'Agent 与模型' },
  { key: 'folders', icon: FolderOpen, label: '工作目录' },
  { key: 'instructions', icon: ScrollText, label: '指令' },
  { key: 'skills', icon: Puzzle, label: '技能' },
  { key: 'tools', icon: Wrench, label: 'MCP 服务器' },
  { key: 'wakes', icon: Clock, label: '定时' },
  { key: 'history', icon: History, label: '历史版本' },
];

/** 原生下拉的选项 */
function Options({ list }: { list: readonly { value: string; label: string }[] }) {
  return (
    <>
      {list.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </>
  );
}

function Basics({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [name, setName] = useState(view.name);
  const [duty, setDuty] = useState(view.responsibility);
  const check = useCheck();
  const changed = name.trim() !== view.name || duty !== view.responsibility;
  const missing = name.trim() ? undefined : '请输入名称';
  return (
    <Block>
      <Form
        action={
          <Button variant="primary" disabled={!changed} onClick={() => check.submit([missing], () => run?.({ kind: 'role.basics', roleId: view.roleId, displayName: name.trim(), responsibility: duty }))}>
            保存
          </Button>
        }
      >
        <Field label="名称" error={check.show(missing)}>
          <TextInput value={name} invalid={!!check.show(missing)} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="职责">
          <TextArea rows={4} value={duty} onChange={(e) => setDuty(e.target.value)} />
        </Field>
      </Form>
    </Block>
  );
}

/** 放在哪：世界直属或某个能承载范围的节点；单选，选了就生效（改动历史里能恢复）。换了以后上级要是不在新范围，引擎那边一并去掉，到“上级”重挑 */
function Place({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  return (
    <Block>
      <div className={styles['form']}>
        <Field label="组织位置"><span>{view.placement}</span></Field>
        <Field label="执行范围">
          <Select
            value={view.businessId}
            onChange={(e) => {
              const next = e.target.value;
              if (next === view.businessId) return;
              run?.({ kind: 'role.scope', roleId: view.roleId, ...(next ? { businessId: next } : {}) });
            }}
          >
            <Options list={view.places.map((p) => ({ value: p.id, label: p.name }))} />
          </Select>
        </Field>
      </div>
    </Block>
  );
}

/** 上级：同一业务的岗位和公司直属岗位里挑（不含自己和自己的下级），或者没有上级；单选，选了就生效 */
function Supervisor({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [boss, setBoss] = useState(view.supervisor);
  return (
    <Block>
      <div className={styles['form']}>
        <Field label="上级">
          <Select
            value={boss}
            onChange={(e) => {
              const next = e.target.value;
              if (next === view.supervisor) return;
              setBoss(next);
              run?.({ kind: 'role.supervisor', roleId: view.roleId, ...(next ? { supervisorId: next } : {}) });
            }}
          >
            <Options list={[{ value: '', label: '无' }, ...view.supervisors.map((r) => ({ value: r.id, label: r.name }))]} />
          </Select>
        </Field>
      </div>
    </Block>
  );
}

/** 权限标签：逗号隔开；接口没有标签清单，只能手填 */
function Tags({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [text, setText] = useState(view.permissionTags.join('，'));
  const tags = [...new Set(text.split(/[,，]/).map((t) => t.trim()).filter(Boolean))];
  const changed = tags.join('\n') !== view.permissionTags.join('\n');
  return (
    <Block>
      <Form
        action={
          <Button variant="primary" disabled={!changed} onClick={() => run?.({ kind: 'role.tags', roleId: view.roleId, tags })}>
            保存
          </Button>
        }
      >
        <Field label="权限标签">
          <TextInput value={text} placeholder="用逗号分隔" onChange={(e) => setText(e.target.value)} />
        </Field>
      </Form>
    </Block>
  );
}

/** 引擎收的头像：png、jpeg、webp，256 KB 以内（RoleAvatarRef） */
const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const AVATAR_MAX = 262144;

/** 头像：没设用 Agent 图标；“更换…”从本机挑一张图，“移除”回到 Agent 图标（同基础版） */
function AvatarRow({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [problem, setProblem] = useState<string>();
  const change = async () => {
    const file = await pickFile(AVATAR_TYPES.join(','));
    if (!file) return;
    if (!AVATAR_TYPES.includes(file.type)) return setProblem('请选择 PNG、JPEG 或 WebP 图片');
    if (file.size > AVATAR_MAX) return setProblem('请选择 256 KB 以内的图片');
    setProblem(undefined);
    run?.({ kind: 'role.avatar', roleId: view.roleId, bytesBase64: file.base64 });
  };
  return (
    <Block>
      <Entry
        lead={view.avatar ? <span className={styles['logo']}><img src={view.avatar} alt="" /></span> : undefined}
        sub={problem}
        end={
          <>
            <Button onClick={() => void change()}>
              更换…
            </Button>
            {view.avatar && (
              <Button onClick={() => run?.({ kind: 'role.avatar', roleId: view.roleId })}>
                移除
              </Button>
            )}
          </>
        }
      >
        头像
      </Entry>
    </Block>
  );
}

/** 基本：头像、名字和职责、放在、上级、权限标签（各自保存） */
function BasicsPage({ view }: { view: RolePanelView }) {
  return (
    <>
      <AvatarRow view={view} />
      <Basics view={view} />
      <Place view={view} />
      <Supervisor view={view} />
      <Tags view={view} />
    </>
  );
}

/** 工作目录：岗位自己的默认目录；没设时跟业务的首选目录（公司直属的跟公司办公目录）。显示路径，“选择目录…”弹系统选目录框，选了就生效 */
function Folders({ view }: { view: RolePanelView }) {
  const act = useActions();
  const choose = async () => {
    const picked = await act?.pickFolder();
    if (picked) act?.engine({ kind: 'role.defaultRoot', roleId: view.roleId, root: picked.ref });
  };
  // 自己没设时写明沿用哪一层（老板 2026-12-06：设置按 本机 → 公司 → 业务 → 岗位 分层，下层没设就沿用上一层）。
  // 设过以后引擎清不掉（改不回沿用），见 Chaunyzhang/rawdesk 的 issue
  const kind = view.nodeKindLabel ?? DEFAULT_NODE_KIND_LABEL;
  const from = view.inherited ? (view.inherited.from === 'node' ? `沿用${view.inherited.kindLabel ?? DEFAULT_NODE_KIND_LABEL}「${view.inherited.name}」` : '沿用世界') : undefined;
  const line = view.defaultRoot ? view.workdir : view.inherited ? `${view.inherited.path} · ${from}` : view.business ? `沿用${kind}「${view.business}」 · 未设置` : '沿用世界 · 未设置';
  return (
    <Block>
      <Entry sub={<span className={styles['path']}>{line}</span>} end={<Button variant="soft" onClick={() => void choose()}>选择目录…</Button>}>
        默认目录
      </Entry>
    </Block>
  );
}

/**
 * Agent 与模型：哪家 Agent、哪个登录、模型、思考强度、权限模式。读岗位的 Agent 绑定（agents.bindings，数据层 view.agent），
 * 保存时一次交齐（role.agent → occupancy.selectAgent，整份替换，和基础版同一个动作）；还没连接的默认 Claude、模型空
 */
function Agent({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const saved = {
    driverId: view.agent?.driverId ?? 'claude',
    loginRef: view.agent?.loginRef ?? '',
    model: view.agent?.model ?? '',
    effort: view.agent?.reasoningEffort ?? '',
    permissionMode: view.agent?.permissionMode ?? '',
  };
  const [agent, setAgent] = useState(saved);
  const accounts = view.accounts.filter((a) => a.driverId === agent.driverId);
  // 正在用的登录不在这次登记过的里面（接口查不到以前登记的，Chaunyzhang/rawdesk#7）也列上，下拉里看得到
  const logins = [...accounts.map((a) => a.accountRef), ...(agent.loginRef && !accounts.some((a) => a.accountRef === agent.loginRef) ? [agent.loginRef] : [])];
  const modes = view.permissionModes[agent.driverId] ?? [];
  const mode = [autoMode, ...modes].find((m) => m.mode === agent.permissionMode) ?? autoMode;
  const changed = JSON.stringify(agent) !== JSON.stringify(saved) || !view.agent?.driverId;
  const check = useCheck();
  // 换了一家 Agent 要重选模型；同一家留空就是 Agent 默认模型
  const missing = agent.driverId !== view.agent?.driverId && !agent.model.trim() ? '请选择模型' : undefined;
  // 模型表问 Agent 本身（和“未连接”卡、输入框同一份）：写 Agent 的叫法、鼠标停在一项上浮出详细信息（精确型号、别名、能选的思考强度），存精确型号；老的别名（sonnet）对得上就显示成它指向的那个。
  // 问不到时退回常用别名，再没有就手填
  const models = useAgentModels(agent.driverId);
  const listed = models?.length ? models : undefined;
  const found = findModel(listed, agent.model);
  const aliases = [...new Set([...(modelsOf[agent.driverId] ?? []), ...(agent.model ? [agent.model] : [])])];
  const [handoff, setHandoff] = useState<'carry' | 'summary'>('carry');
  const occupied = view.started || (view.agent?.occupancyGeneration ?? 0) > 0;
  const replacing = occupied && (!view.agent?.driverId || agent.driverId !== saved.driverId || agent.loginRef !== saved.loginRef);
  const switching = replacing || (occupied && agent.model.trim() !== saved.model);
  const save = () => run?.({ kind: 'role.agent', roleId: view.roleId, ...agent, model: agent.model.trim(),
    ...(replacing || (switching && handoff === 'summary') ? { handoff } : {}) });
  return (
    <Block>
      {view.handoff && <div role="status">{view.handoff.text}</div>}
      <Form
        action={
          <Button variant="primary" disabled={!changed || !!view.handoff?.pending} onClick={() => check.submit([missing], save)}>
            保存
          </Button>
        }
      >
        <Field label="Agent">
          <Select
            value={agent.driverId}
            onChange={(e) =>
              // 换 Agent：模型、思考强度清空重选，登录回到默认，权限模式各家不同也清掉
              setAgent({ driverId: e.target.value, loginRef: '', model: '', effort: '', permissionMode: '' })
            }
          >
            <Options list={harnesses} />
          </Select>
        </Field>
        <Field label="Agent 登录">
          <Select value={agent.loginRef} onChange={(e) => setAgent({ ...agent, loginRef: e.target.value })}>
            <Options list={[{ value: '', label: '默认' }, ...logins.map((ref) => ({ value: ref, label: ref }))]} />
          </Select>
        </Field>
        {switching && (
          <Field label="上下文">
            <Select aria-label="上下文" value={handoff} onChange={(e) => setHandoff(e.target.value === 'summary' ? 'summary' : 'carry')}>
              <option value="carry">{replacing ? '携带上下文' : '沿用当前会话'}</option>
              <option value="summary">只交接摘要</option>
            </Select>
          </Field>
        )}
        <Field label="模型" error={check.show(missing)}>
          {models === undefined ? (
            <Select value="" disabled>
              <option value="">正在加载…</option>
            </Select>
          ) : listed ? (
            <Select
              value={found?.id ?? agent.model}
              detailOf={(v) => {
                const m = listed.find((x) => x.id === v);
                return m && <ModelDetail model={m} />;
              }}
              onChange={(e) => setAgent({ ...agent, model: e.target.value })}
            >
              <option value="">Agent 默认模型</option>
              <Options list={[...listed.map((m) => ({ value: m.id, label: m.name })), ...(agent.model && !found ? [{ value: agent.model, label: agent.model }] : [])]} />
            </Select>
          ) : modelsOf[agent.driverId]?.length ? (
            <Select value={agent.model} onChange={(e) => setAgent({ ...agent, model: e.target.value })}>
              <option value="">Agent 默认模型</option>
              <Options list={aliases.map((m) => ({ value: m, label: m }))} />
            </Select>
          ) : (
            <TextInput value={agent.model} placeholder="例如 gpt-5" onChange={(e) => setAgent({ ...agent, model: e.target.value })} />
          )}
        </Field>
        <Field label="思考强度" group>
          <Slider<string>
            label="思考强度"
            value={agent.effort}
            options={effortsOf(listed ? found?.efforts : undefined).map((e) => [e.value, e.label] as const)}
            onChange={(effort) => setAgent({ ...agent, effort })}
          />
        </Field>
        {modes.length > 0 && (
          <Field label="权限模式" hint={mode.description}>
            <Select value={agent.permissionMode} onChange={(e) => setAgent({ ...agent, permissionMode: e.target.value })}>
              <Options list={[autoMode, ...modes].map((m) => ({ value: m.mode, label: m.name }))} />
            </Select>
          </Field>
        )}
      </Form>
    </Block>
  );
}

/** 更换 Agent 登录接手（occupancy.replace）：开过会话才有；上下文 保留 / 摘要 */
function Replace({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const harness = view.agent?.driverId ?? 'claude';
  const accounts = view.accounts.filter((a) => a.driverId === harness);
  const [picked, setAccountRef] = useState('');
  // 没挑过或挑的那个已经不在了，就用第一个：下拉里永远是真登录
  const accountRef = accounts.some((a) => a.accountRef === picked) ? picked : (accounts[0]?.accountRef ?? '');
  const [mode, setMode] = useState<'carry' | 'summary'>('carry');
  // 本机还没添加这家 Agent 的别的登录：不摆表单，只写一行（老板 2026-12-06：设置里不能摆死东西）
  if (!accounts.length)
    return (
      <Block title="更换 Agent">
        <Entry sub="暂无其他 Agent" />
      </Block>
    );
  return (
    <Block title="更换 Agent">
      <Form
        action={
          <Button variant="primary" onClick={() => run?.({ kind: 'role.replace', roleId: view.roleId, accountRef, driverId: harness, ...(view.agent?.model ? { model: view.agent.model } : {}), mode })}>
            更换
          </Button>
        }
      >
        <Field label="Agent 登录">
          <Select value={accountRef} onChange={(e) => setAccountRef(e.target.value)}>
            <Options list={accounts.map((a) => ({ value: a.accountRef, label: a.accountRef }))} />
          </Select>
        </Field>
        <Field label="上下文">
          <Select value={mode} onChange={(e) => setMode(e.target.value as 'carry' | 'summary')}>
            <Options
              list={[
                { value: 'carry', label: '携带上下文' },
                { value: 'summary', label: '只交接摘要' },
              ]}
            />
          </Select>
        </Field>
      </Form>
    </Block>
  );
}

/** Agent 与模型：用哪个 Agent 和模型；开过会话的还能换个账号接手 */
function AgentPage({ view }: { view: RolePanelView }) {
  return (
    <>
      <Agent view={view} />
      {view.started && <Replace view={view} />}
    </>
  );
}

function Instructions({ view }: { view: RolePanelView }) {
  const act = useActions();
  const run = act?.engine;
  const [prompt, setPrompt] = useState(view.settings.prompt ?? '');
  const [soul, setSoul] = useState(view.settings.soul ?? '');
  const kind = view.nodeKindLabel ?? DEFAULT_NODE_KIND_LABEL;
  const changed = prompt !== (view.settings.prompt ?? '') || soul !== (view.settings.soul ?? '');
  return (
    <>
    <Block>
      <Form
        action={
          <Button variant="primary" disabled={!changed} onClick={() => run?.({ kind: 'role.settings', roleId: view.roleId, settings: { ...view.settings, prompt, soul } })}>
            保存
          </Button>
        }
      >
        <Field label="提示词">
          <TextArea rows={8} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </Field>
        <Field label="个性">
          <TextArea rows={3} value={soul} onChange={(e) => setSoul(e.target.value)} />
        </Field>
      </Form>
    </Block>
    {view.business && (
      <Block>
        <Entry sub={`存在${kind}上，${view.business}的岗位共用`} end={<Button variant="soft" onClick={() => act?.business({ id: view.businessId, section: 'rules' })}>{`在${kind}设置里改…`}</Button>}>
          {`${kind}规则`}
        </Entry>
      </Block>
    )}
    </>
  );
}


/**
 * 技能：装、更新、导出都是点了弹系统选目录框，选完就做（装 / 更新选技能包所在的文件夹，里面要有 SKILL.md；导出选放到哪）。
 * 选的文件夹由数据层换算成登记目录 + 相对路径，不用再挑目录、手填路径。
 */
function Skills({ view }: { view: RolePanelView }) {
  const act = useActions();
  const pick = async (then: (rootId: string, relativePath: string) => EngineOp) => {
    const picked = await act?.pickFolder();
    if (picked) act?.engine(then(picked.ref.rootId, picked.ref.relativePath));
  };
  const roleId = view.roleId;
  return (
    <Block title="已安装">
      {view.skillRefs.length ? (
        view.skillRefs.map((k) => (
          <Entry
            key={`${k.packageId}@${k.version}`}
            end={
              <>
                <Button onClick={() => void pick((rootId, relativePath) => ({ kind: 'skill.update', roleId, packageId: k.packageId, rootId, relativePath }))}>更新…</Button>
                <Button onClick={() => void pick((rootId, relativePath) => ({ kind: 'skill.export', roleId, packageId: k.packageId, version: k.version, rootId, relativePath }))}>导出…</Button>
              </>
            }
          >
            {`${k.packageId} · ${k.version}`}
          </Entry>
        ))
      ) : (
        <Entry sub="暂无技能" />
      )}
      <Entry end={<Button variant="soft" onClick={() => void pick((rootId, relativePath) => ({ kind: 'skill.install', roleId, rootId, relativePath }))}>安装技能…</Button>} />
    </Block>
  );
}

/**
 * MCP 服务器（老板 2026-12-11 选 B：在设置里登记，逐个岗位勾选；和基础版同一组动作）：世界里登记的服务器一行一个，开关就是这个岗位用不用，下一轮生效。
 * 登记、修改在世界设置 › MCP 服务器。带凭据的服务器改过以后要在那里重新保存才会给岗位，勾着的写“需重新保存”。
 */
function ProRoleTools({ view }: { view: RolePanelView }) {
  const act = useActions();
  if (!view.tools) return <Problem text={view.errors.mcp ?? '正在读取 MCP 服务器'} />;
  const selected = view.tools.filter((t) => t.selected).map((t) => t.name);
  const toggle = (name: string, on: boolean) =>
    act?.engine({ kind: 'role.settings', roleId: view.roleId, settings: { ...view.settings, mcpServers: on ? [...selected, name] : selected.filter((n) => n !== name) } });
  return (
    <Block>
      {view.tools.length ? (
        view.tools.map((t) => (
          <Entry
            key={t.name}
            sub={[t.summary, t.selected && t.awaitingOwner ? '需重新保存' : ''].filter(Boolean).join(' · ')}
            end={<Switch checked={t.selected} label={`使用 ${t.name}`} onChange={(on) => toggle(t.name, on)} />}
          >
            <span className={styles['mono']}>{t.name}</span>
          </Entry>
        ))
      ) : (
        <Entry sub="暂无 MCP 服务器" />
      )}
      <Entry
        end={
          <Button variant="soft" onClick={() => act?.company('tools')}>
            管理 MCP 服务器…
          </Button>
        }
      />
    </Block>
  );
}

type Wake = RolePanelView['wakeRules'][number];

/** 改一个定时：同“加一个定时”的三项 */
function WakeEdit({ view, wake, onClose }: { view: RolePanelView; wake: Wake | undefined; onClose: () => void }) {
  const run = useActions()?.engine;
  const check = useCheck();
  const [next, setNext] = useState({ time: wake?.clock ?? '09:00', repeat: wake?.repeat ?? ('daily' as Repeat), prompt: wake?.prompt ?? '' });
  const missing = next.prompt.trim() ? undefined : '请输入任务';
  return (
    <Ask
      open={!!wake}
      title="编辑定时"
      confirm="保存"
      onClose={onClose}
      onConfirm={() =>
        check.submit([missing], () => {
          if (wake) run?.({ kind: 'wake.edit', roleId: view.roleId, ruleId: wake.id, localTime: next.time, repeat: next.repeat, prompt: next.prompt.trim(), active: wake.active });
          onClose();
        })
      }
    >
      <Field label="时间">
        <TextInput type="time" value={next.time} onChange={(e) => setNext({ ...next, time: e.target.value })} />
      </Field>
      <Field label="重复">
        <Select value={next.repeat} onChange={(e) => setNext({ ...next, repeat: e.target.value as Repeat })}>
          <Options list={repeats} />
        </Select>
      </Field>
      <Field label="任务" error={check.show(missing)}>
        <TextInput value={next.prompt} invalid={!!check.show(missing)} onChange={(e) => setNext({ ...next, prompt: e.target.value })} />
      </Field>
    </Ask>
  );
}

/** 循环：一轮做完自己接着来一轮；一行一个（开关 + 删除），下面“加一个循环” */
function Loops({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [prompt, setPrompt] = useState('');
  return (
    <>
      <Block title="循环">
        {view.loops.length === 0 && <Entry sub="暂无循环" />}
        {view.loops.map((l) => (
          <Entry
            key={l.id}
            end={
              <>
                <Switch checked={l.active} label={l.active ? '暂停' : '恢复'} onChange={(active) => run?.({ kind: 'loop.set', roleId: view.roleId, loopId: l.id, active })} />
                <Button onClick={() => run?.({ kind: 'loop.remove', roleId: view.roleId, loopId: l.id })}>删除</Button>
              </>
            }
          >
            <span className={l.active ? undefined : styles['entrySub']}>{l.prompt || '继续上一轮'}</span>
          </Entry>
        ))}
      </Block>
      <Block title="添加循环">
        <Form
          action={
            <Button
              variant="primary"
              onClick={() => {
                run?.({ kind: 'loop.add', roleId: view.roleId, prompt: prompt.trim() });
                setPrompt('');
              }}
            >
              添加
            </Button>
          }
        >
          <Field label="任务">
            <TextInput value={prompt} placeholder="留空则继续上一轮" onChange={(e) => setPrompt(e.target.value)} />
          </Field>
        </Form>
      </Block>
    </>
  );
}

function Wakes({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [wake, setWake] = useState<{ time: string; repeat: Repeat; prompt: string }>({ time: '09:00', repeat: 'daily', prompt: '' });
  const check = useCheck();
  const missing = wake.prompt.trim() ? undefined : '请输入任务';
  const [editing, setEditing] = useState<Wake>();
  return (
    <>
      <WakeEdit key={editing?.id ?? ''} view={view} wake={editing} onClose={() => setEditing(undefined)} />
      <Block>
        {view.errors.wakes && <Entry sub={view.errors.wakes} />}
        {!view.errors.wakes && view.wakes.length === 0 && <Entry sub="暂无定时" />}
        {view.wakes.map((x) => {
          const rule = view.wakeRules.find((r) => r.id === x.id);
          return (
            <Entry
              key={x.id}
              end={
                <>
                  {rule && (
                    <Switch
                      checked={x.active}
                      label={x.active ? '暂停' : '恢复'}
                      onChange={(active) => run?.({ kind: 'wake.edit', roleId: view.roleId, ruleId: x.id, localTime: rule.clock, repeat: rule.repeat, prompt: rule.prompt, active })}
                    />
                  )}
                  {rule && <Button onClick={() => setEditing(rule)}>编辑…</Button>}
                  <Button onClick={() => run?.({ kind: 'wake.remove', roleId: view.roleId, ruleId: x.id })}>删除</Button>
                </>
              }
            >
              <span className={x.active ? undefined : styles['entrySub']}>{`${x.time} · ${x.repeat} · ${x.prompt}`}</span>
            </Entry>
          );
        })}
      </Block>
      <Block title="添加定时">
        <Form
          action={
            <Button
              variant="primary"
              onClick={() =>
                check.submit([missing], () => {
                  run?.({ kind: 'wake.add', roleId: view.roleId, localTime: wake.time, repeat: wake.repeat, prompt: wake.prompt.trim() });
                  setWake({ ...wake, prompt: '' });
                })
              }
            >
              添加
            </Button>
          }
        >
          <Field label="时间">
            <TextInput type="time" value={wake.time} onChange={(e) => setWake({ ...wake, time: e.target.value })} />
          </Field>
          <Field label="重复">
            <Select value={wake.repeat} onChange={(e) => setWake({ ...wake, repeat: e.target.value as Repeat })}>
              <Options list={repeats} />
            </Select>
          </Field>
          <Field label="任务" error={check.show(missing)}>
            <TextInput value={wake.prompt} invalid={!!check.show(missing)} placeholder="例如：汇总昨天各业务的进度" onChange={(e) => setWake({ ...wake, prompt: e.target.value })} />
          </Field>
        </Form>
      </Block>
      <Loops view={view} />
    </>
  );
}

function HistoryList({ view }: { view: RolePanelView }) {
  return <Revisions list={view.revisions} error={view.errors.revisions} subject={{ kind: 'role', id: view.roleId }} />;
}

/** 临时 Worker 不单独设置：沿用派它的岗位，点一下打开那个岗位的设置 */
function Inherits({ view }: { view: RolePanelView }) {
  const act = useActions();
  const parent = view.parent;
  return (
    <Block>
      <Entry end={parent && <Button variant="soft" onClick={() => act?.roleSettings('basics', parent.id)}>{`${parent.name}的设置…`}</Button>}>
        {parent ? `沿用 ${parent.name} 的设置` : '沿用派出岗位的设置'}
      </Entry>
    </Block>
  );
}

const pages: Record<RoleSection, (p: { view: RolePanelView }) => ReactNode> = {
  basics: BasicsPage,
  agent: AgentPage,
  folders: Folders,
  instructions: Instructions,
  skills: Skills,
  tools: ProRoleTools,
  wakes: Wakes,
  history: HistoryList,
};

/** 岗位设置：和公司设置、业务设置同一个弹窗样子。临时 Worker 只有“基本”（设置沿用谁）和定时 */
export function RoleSettingsDialog({ section, view, path }: { section: RoleSection | undefined; view: RolePanelView; path: readonly Step[] }) {
  const act = useActions();
  const close = () => act?.roleSettings(undefined);
  const shown = view.worker ? sections.filter((s) => s.key === 'basics' || s.key === 'wakes') : sections;
  const current = shown.some((s) => s.key === section) ? (section as RoleSection) : (shown[0]?.key ?? 'wakes');
  const Page = view.worker && current === 'basics' ? Inherits : pages[current];
  return (
    <Frame
      open={!!section}
      label="岗位设置"
      heading={view.name}
      groups={[{ sections: shown }]}
      current={current}
      onPick={(key) => act?.roleSettings(key)}
      onClose={close}
      closeLabel="关闭岗位设置"
      path={path}
      pageKey={`${current}:${view.roleId}:${view.objectVersion}:${view.settingsVersion}:${view.supervisor}:${view.businessId}`}
    >
      {view.missing ? <p className={styles['problem']}>无法读取岗位</p> : <Page view={view} />}
    </Frame>
  );
}
