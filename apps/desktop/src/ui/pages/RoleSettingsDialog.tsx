import { Bot, Clock, FolderOpen, History, Puzzle, ScrollText, UserRound, Wrench } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { AgentLogo, Button, Dialog, FormRow, Input, Select, Switch, Text, TextArea, useSubmit } from '../shared/ui/index.js';
import { autoMode, DEFAULT_NODE_KIND_LABEL, useActions, type RolePanelView, effortsOf, findModel, harnesses, modelsOf, repeats, type Repeat, type RoleSection } from '../features/desk/index.js';
import { pickFile, useAgentModels } from '../shared/api/index.js';
import { Block, Entry, Form, Line, NoFolder, Problem, RevisionList, SettingsFrame, type FrameSection } from './SettingsDialog.js';

/** 岗位设置的分区（Spec §3 岗位设置弹窗；顺序照 Copilot Studio 的 Agent 概览） */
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

function Basics({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [name, setName] = useState(view.name);
  const [duty, setDuty] = useState(view.responsibility);
  const check = useSubmit();
  const changed = name.trim() !== view.name || duty !== view.responsibility;
  const missingName = name.trim() ? undefined : '请输入名称';
  return (
    <Block>
      <Form
        action={
          <Button size="sm" variant="primary" disabled={!changed} onClick={() => check.submit([missingName], () => run?.({ kind: 'role.basics', roleId: view.roleId, displayName: name.trim(), responsibility: duty }))}>
            保存
          </Button>
        }
      >
        <FormRow label="名称" error={check.show(missingName)}>
          <Input label="名称" value={name} onChange={(e) => setName(e.target.value)} />
        </FormRow>
        <FormRow stacked label="职责">
          <TextArea framed label="职责" rows={4} value={duty} onChange={(e) => setDuty(e.target.value)} />
        </FormRow>
      </Form>
    </Block>
  );
}

/**
 * 所属范围、上级：同一组两行，选了就生效（老板 2026-12-06：单选的下拉不配保存）。
 * 所属范围：世界直属或某个承载范围的节点（岗位对象的 executionScope）；换了以后上级要是不在新范围，引擎那边一并去掉。
 * 上级：组织模板在且声明了层级链接种类时可改；模板已卸或非模板组织内只读不写。
 */
function Placement({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [boss, setBoss] = useState(view.supervisor);
  return (
    <Block>
      <FormRow label="组织位置"><span>{view.placement}</span></FormRow>
      <FormRow label="执行范围">
        <Select
          label="执行范围"
          value={view.businessId}
          options={view.places.map((p) => ({ value: p.id, label: p.name }))}
          onChange={(id) => {
            if (id !== view.businessId) run?.({ kind: 'role.scope', roleId: view.roleId, ...(id ? { businessId: id } : {}) });
          }}
        />
      </FormRow>
      {view.supervisorEditable ? (
        <FormRow label="上级">
          <Select
            label="上级"
            value={boss}
            options={[{ value: '', label: '无' }, ...view.supervisors.map((r) => ({ value: r.id, label: r.name }))]}
            onChange={(id) => {
              setBoss(id);
              if (id !== view.supervisor) run?.({ kind: 'role.supervisor', roleId: view.roleId, ...(id ? { supervisorId: id } : {}) });
            }}
          />
        </FormRow>
      ) : (
        <Line
          name="上级"
          line={view.orgId ? '所属组织模板未安装，暂不可修改上级' : '仅模板组织内的岗位支持设置上级'}
        />
      )}
    </Block>
  );
}

/** 权限标签（岗位对象的 permissionTags）：逗号隔开；接口没有标签清单，只能手填 */
function Tags({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [text, setText] = useState(view.permissionTags.join('，'));
  const tags = [...new Set(text.split(/[,，]/).map((t) => t.trim()).filter(Boolean))];
  const changed = tags.join('\n') !== view.permissionTags.join('\n');
  return (
    <Block>
      <Form
        action={
          <Button size="sm" variant="primary" disabled={!changed} onClick={() => run?.({ kind: 'role.tags', roleId: view.roleId, tags })}>
            保存
          </Button>
        }
      >
        <FormRow label="权限标签">
          <Input label="权限标签" value={text} placeholder="用逗号分隔" onChange={(e) => setText(e.target.value)} />
        </FormRow>
      </Form>
    </Block>
  );
}

/**
 * 临时 Worker 的“基本”（老板 2026-12-06 按主体分层）：Worker 不单独设置，只一行“设置沿用 X”，右边“打开 X 的岗位设置”。
 * 定时照旧在“定时”里（运行控制，不是设置）
 */
function Inherits({ view }: { view: RolePanelView }) {
  const act = useActions();
  const parent = view.parent;
  if (!parent) return <Text tone="secondary">读不到派它的岗位</Text>;
  return (
    <Block note="临时 Worker 不单独设置：Agent 与模型、指令、技能、工作目录都跟派它的岗位">
      <Line
        name={`设置沿用 ${parent.name}`}
        end={
          <Button size="sm" onClick={() => act?.roleSettings('basics', parent.id)}>
            打开 {parent.name} 的岗位设置
          </Button>
        }
      />
    </Block>
  );
}

/** 基本：名称和职责、所属业务、上级、权限标签（各自保存：引擎里是各自的改动）；临时 Worker 是“设置沿用 X” */
/** 引擎收的头像：png、jpeg、webp，256 KB 以内（RoleAvatarRef） */
const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const AVATAR_MAX = 262144;

/** 头像：没设用 Agent 图标；“更换…”从本机挑一张图，“移除”回到 Agent 图标（organization.update avatar） */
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
      <Line
        name="头像"
        line={problem}
        end={
          <>
            {view.avatar && <AgentLogo harness={view.name} avatar={view.avatar} size="lg" />}
            <Button size="sm" onClick={() => void change()}>
              更换…
            </Button>
            {view.avatar && (
              <Button size="sm" variant="ghost" onClick={() => run?.({ kind: 'role.avatar', roleId: view.roleId })}>
                移除
              </Button>
            )}
          </>
        }
      />
    </Block>
  );
}

function BasicsPage({ view }: { view: RolePanelView }) {
  if (view.worker) return <Inherits view={view} />;
  return (
    <>
      <AvatarRow view={view} />
      <Basics view={view} />
      <Placement view={view} />
      <Tags view={view} />
    </>
  );
}

/** 沿用的是哪一层：“节点类别「名称」” / “世界「名称」” */
const layerOf = (from: 'node' | 'company', name: string, kindLabel?: string) => `${from === 'node' ? (kindLabel ?? DEFAULT_NODE_KIND_LABEL) : '世界'}「${name}」`;

/**
 * 工作目录：这个岗位的默认目录（引擎只许岗位有默认目录），从本机登记的目录（设置 › 文件访问）里挑，选了就生效。
 * 没设时沿用上一层（老板 2026-12-06：下层没设的沿用上一层，写明从哪一层沿用来的）：按钮上写占位字“沿用节点「…」”，不当假选项；
 * 下面一行小字写沿用来的目录。自己设了以后改不回沿用（引擎不能清掉 defaultRoot）。本机一个目录都没登记时只写一行 + “添加目录…”。
 */
function Folders({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [root, setRoot] = useState(view.defaultRoot);
  const from = view.inherited;
  const nodeKind = view.nodeKindLabel ?? DEFAULT_NODE_KIND_LABEL;
  const follow = from ? `沿用${layerOf(from.from, from.name, from.kindLabel)}` : view.business ? `沿用${nodeKind}` : '沿用世界';
  const note = view.defaultRoot ? undefined : from ? `沿用${layerOf(from.from, from.name, from.kindLabel)}的工作目录：${from.path}` : `${nodeKind}和世界都没设工作目录`;
  const options = [
    ...(view.defaultRoot && !view.folders.some((f) => f.key === view.defaultRoot) ? [{ value: view.defaultRoot, label: view.workdir ?? view.defaultRoot }] : []),
    ...view.folders.map((f) => ({ value: f.key, label: f.path })),
  ];
  return (
    <Block note={note}>
      {view.folders.length ? (
        <FormRow label="默认目录">
          <Select
            label="默认目录"
            value={root}
            placeholder={follow}
            options={options}
            onChange={(key) => {
              setRoot(key);
              const folder = view.folders.find((f) => f.key === key);
              if (folder && key !== view.defaultRoot) run?.({ kind: 'role.defaultRoot', roleId: view.roleId, root: folder.ref });
            }}
          />
        </FormRow>
      ) : (
        <NoFolder name="默认目录" line={view.defaultRoot ? (view.workdir ?? view.defaultRoot) : follow} />
      )}
    </Block>
  );
}

/**
 * 岗位用的 Agent（引擎放在岗位的 Agent 绑定上，occupancy.selectAgent 一次交齐）：哪家、哪个登录、模型、思考强度、权限模式。
 * 权限模式是那家 Agent 自己的（Claude Code 的 Default、Plan……），选了会问的模式，Agent 动手前老板收件箱里出一张审批卡；那家没报就不出这一行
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
  const changed = JSON.stringify(agent) !== JSON.stringify(saved) || !view.agent;
  const check = useSubmit();
  // 换了一家 Agent 要重选模型；同一家留空就是 Agent 默认模型
  const missingModel = agent.driverId !== view.agent?.driverId && !agent.model.trim() ? '请选择模型' : undefined;
  const [handoff, setHandoff] = useState<'carry' | 'summary'>('carry');
  const occupied = view.started || (view.agent?.occupancyGeneration ?? 0) > 0;
  const replacing = occupied && (!view.agent?.driverId || agent.driverId !== saved.driverId || agent.loginRef !== saved.loginRef);
  const switching = replacing || (occupied && agent.model.trim() !== saved.model);
  const save = () => run?.({ kind: 'role.agent', roleId: view.roleId, ...agent, model: agent.model.trim(),
    ...(replacing || (switching && handoff === 'summary') ? { handoff } : {}) });
  // 模型表问 Agent 本身：写 Agent 的叫法、菜单右边灰字是精确型号，存精确型号；老的别名（sonnet）对得上就显示成它指向的那个。
  // 问不到时退回常用别名，再没有就手填
  const models = useAgentModels(agent.driverId);
  const listed = models?.length ? models : undefined;
  const found = findModel(listed, agent.model);
  const aliases = [...new Set([...(modelsOf[agent.driverId] ?? []), ...(agent.model ? [agent.model] : [])])];
  return (
    <Block>
      {view.handoff && <div role="status">{view.handoff.text}</div>}
      <Form
        action={
          <Button size="sm" variant="primary" disabled={!changed || !!view.handoff?.pending} onClick={() => check.submit([missingModel], save)}>
            保存
          </Button>
        }
      >
        <FormRow label="Agent">
          <Select
            label="Agent"
            value={agent.driverId}
            options={harnesses}
            onChange={(driverId) =>
              // 换 Agent：模型、思考强度清空重选（参考 Copilot、Cline 先选服务商再选模型），登录回到默认，权限模式各家不同也清掉
              setAgent({ driverId, loginRef: '', model: '', effort: '', permissionMode: '' })
            }
          />
        </FormRow>
        <FormRow label="Agent 登录">
          <Select label="Agent 登录" value={agent.loginRef} options={[{ value: '', label: '默认' }, ...logins.map((ref) => ({ value: ref, label: ref }))]} onChange={(loginRef) => setAgent({ ...agent, loginRef })} />
        </FormRow>
        {switching && (
          <FormRow label="上下文">
            <Select label="上下文" value={handoff} options={[
              { value: 'carry', label: replacing ? '携带上下文' : '沿用当前会话' },
              { value: 'summary', label: '只交接摘要' },
            ]} onChange={(value) => setHandoff(value === 'summary' ? 'summary' : 'carry')} />
          </FormRow>
        )}
        <FormRow label="模型" error={check.show(missingModel)}>
          {models === undefined ? (
            <Select label="模型" value="" options={[]} placeholder="正在加载…" disabled />
          ) : listed ? (
            <Select
              label="模型"
              value={found?.id ?? agent.model}
              placeholder="Agent 默认模型"
              options={[...listed.map((m) => ({ value: m.id, label: m.name, hint: m.id })), ...(agent.model && !found ? [{ value: agent.model, label: agent.model }] : [])]}
              onChange={(model) => setAgent({ ...agent, model })}
            />
          ) : modelsOf[agent.driverId]?.length ? (
            <Select label="模型" value={agent.model} placeholder="Agent 默认模型" options={aliases.map((m) => ({ value: m, label: m }))} onChange={(model) => setAgent({ ...agent, model })} />
          ) : (
            <Input label="模型" value={agent.model} placeholder="例如 gpt-5" onChange={(e) => setAgent({ ...agent, model: e.target.value })} />
          )}
        </FormRow>
        <FormRow label="思考强度">
          <Select label="思考强度" value={agent.effort} options={effortsOf(listed ? found?.efforts : undefined)} onChange={(effort) => setAgent({ ...agent, effort })} />
        </FormRow>
        {modes.length > 0 && (
          <FormRow label="权限模式" hint={mode.description}>
            <Select
              label="权限模式"
              value={agent.permissionMode}
              options={[autoMode, ...modes].map((m) => ({ value: m.mode, label: m.name }))}
              onChange={(permissionMode) => setAgent({ ...agent, permissionMode })}
            />
          </FormRow>
        )}
      </Form>
    </Block>
  );
}

/** 更换账号（occupancy.replace）：开过会话才有；上下文 保留 / 摘要 */
function Replace({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const harness = view.agent?.driverId ?? 'claude';
  const accounts = view.accounts.filter((a) => a.driverId === harness);
  const [picked, setAccountRef] = useState('');
  // 没挑过或挑的那个已经不在了，就用第一个：下拉里永远是真账号
  const accountRef = accounts.some((a) => a.accountRef === picked) ? picked : (accounts[0]?.accountRef ?? '');
  const [mode, setMode] = useState<'carry' | 'summary'>('carry');
  // 本机还没添加这个 Agent 的别的账号：不摆表单，只写“暂无其他账号”（老板 2026-12-06：设置里不能摆死东西）
  if (!accounts.length)
    return (
      <Block title="更换 Agent">
        <Line name="暂无其他 Agent" />
      </Block>
    );
  return (
    <Block title="更换 Agent">
      <Form
        action={
          <Button
            size="sm"
            variant="primary"
            disabled={!!view.handoff?.pending}
            onClick={() => run?.({ kind: 'role.replace', roleId: view.roleId, accountRef, driverId: harness, ...(view.agent?.model ? { model: view.agent.model } : {}), mode })}
          >
            更换
          </Button>
        }
      >
        <FormRow label="Agent 登录">
          <Select label="Agent 登录" value={accountRef} options={accounts.map((a) => ({ value: a.accountRef, label: a.accountRef }))} onChange={setAccountRef} />
        </FormRow>
        <FormRow label="上下文">
          <Select
            label="上下文"
            value={mode}
            options={[
              { value: 'carry', label: '携带上下文' },
              { value: 'summary', label: '只交接摘要' },
            ]}
            onChange={setMode}
          />
        </FormRow>
      </Form>
    </Block>
  );
}

/** Agent 与模型：用哪个 Agent 和模型；开过会话的还能更换账号 */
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
  const [prompt, setPrompt] = useState(view.settings.prompt ?? '');
  const [soul, setSoul] = useState(view.settings.soul ?? '');
  const changed = prompt !== (view.settings.prompt ?? '') || soul !== (view.settings.soul ?? '');
  const save = () => act?.engine({ kind: 'role.settings', roleId: view.roleId, settings: { ...view.settings, prompt, soul } });
  return (
    <>
      <Block>
        <Form
          action={
            <Button size="sm" variant="primary" disabled={!changed} onClick={save}>
              保存
            </Button>
          }
        >
          <FormRow stacked label="提示词">
            <TextArea framed label="提示词" rows={8} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </FormRow>
          <FormRow stacked label="个性">
            <TextArea framed label="个性" rows={3} value={soul} onChange={(e) => setSoul(e.target.value)} />
          </FormRow>
        </Form>
      </Block>
      {/* 节点规则（NodeSettings.rules）：该节点里的岗位都读它，在节点设置里改 */}
      {view.business && view.businessId && (() => {
        const nodeKind = view.nodeKindLabel ?? DEFAULT_NODE_KIND_LABEL;
        return (
          <Block title={`${nodeKind}规则`}>
            <Line
              name={`由“${view.business}”统一设置，此${nodeKind}下所有岗位都遵守`}
              end={
                <Button size="sm" onClick={() => act?.business({ id: view.businessId, section: 'rules' })}>
                  {`在${nodeKind}设置里改…`}
                </Button>
              }
            />
          </Block>
        );
      })()}
    </>
  );
}

function Skills({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [picked, setRoot] = useState('');
  const root = picked || view.folders[0]?.id || '';
  const [path, setPath] = useState('');
  const [skillDialog, setSkillDialog] = useState<{ kind: 'update' | 'export'; skill: { packageId: string; version: string } }>();
  return (
    <>
      {skillDialog && <SkillFolder view={view} {...skillDialog} onClose={() => setSkillDialog(undefined)} />}
      <Block title="已安装">
        {view.skillRefs.length ? (
          view.skillRefs.map((k) => (
            <Entry
              key={`${k.packageId}@${k.version}`}
              end={
                <>
                  <Button size="sm" variant="ghost" onClick={() => setSkillDialog({ kind: 'update', skill: k })}>
                    更新…
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setSkillDialog({ kind: 'export', skill: k })}>
                    导出…
                  </Button>
                </>
              }
            >
              <Text tone="primary" truncate>{`${k.packageId} · ${k.version}`}</Text>
            </Entry>
          ))
        ) : (
          <Entry>
            <Text role="secondary" tone="tertiary">暂无技能</Text>
          </Entry>
        )}
      </Block>
      <Block title="安装技能">
        {view.folders.length ? (
          <Form
            action={
              <Button size="sm" variant="primary" onClick={() => run?.({ kind: 'skill.install', roleId: view.roleId, rootId: root, relativePath: path.trim() || '.' })}>
                安装
              </Button>
            }
          >
            <FormRow label="工作目录">
              <Select label="工作目录" value={root} options={view.folders.map((f) => ({ value: f.id, label: f.path }))} onChange={setRoot} />
            </FormRow>
            <FormRow label="技能文件夹">
              <Input label="技能文件夹" value={path} placeholder="留空为根目录" onChange={(e) => setPath(e.target.value)} />
            </FormRow>
          </Form>
        ) : (
          <NoFolder name="工作目录" line="暂无目录" />
        )}
      </Block>
    </>
  );
}

/**
 * MCP 服务器（老板 2026-12-11 选 B：在设置里登记，逐个岗位勾选）：世界里登记的服务器一行一个，开关就是这个岗位用不用，下一轮生效。
 * 登记、修改在世界设置 › MCP 服务器。带凭据的服务器改过以后要在那里重新保存才会给岗位，勾着的写“需重新保存”。
 */
function RoleTools({ view }: { view: RolePanelView }) {
  const act = useActions();
  if (!view.tools) return <Problem text={view.errors.mcp ?? '正在读取 MCP 服务器'} />;
  const selected = view.tools.filter((t) => t.selected).map((t) => t.name);
  const toggle = (name: string, on: boolean) =>
    act?.engine({ kind: 'role.settings', roleId: view.roleId, settings: { ...view.settings, mcpServers: on ? [...selected, name] : selected.filter((n) => n !== name) } });
  return (
    <>
      <Block>
        {view.tools.length ? (
          view.tools.map((t) => (
            <Line
              key={t.name}
              name={t.name}
              line={[t.summary, t.selected && t.awaitingOwner ? '需重新保存' : ''].filter(Boolean).join(' · ')}
              end={<Switch checked={t.selected} label={`使用 ${t.name}`} onChange={(on) => toggle(t.name, on)} />}
            />
          ))
        ) : (
          <Line name="暂无 MCP 服务器" />
        )}
      </Block>
      <div>
        <Button size="sm" variant="ghost" onClick={() => act?.company('tools')}>
          管理 MCP 服务器…
        </Button>
      </div>
    </>
  );
}

/** 技能的“更新…”（从哪个目录装新版本）和“导出…”（导出到哪个目录）：同一个小弹窗，目录 + 子文件夹 */
function SkillFolder({ view, kind, skill, onClose }: { view: RolePanelView; kind: 'update' | 'export'; skill: { packageId: string; version: string }; onClose: () => void }) {
  const run = useActions()?.engine;
  const check = useSubmit();
  const [root, setRoot] = useState(view.folders[0]?.id ?? '');
  const [path, setPath] = useState('');
  const missingRoot = root ? undefined : '请选择目录';
  const update = kind === 'update';
  return (
    <Dialog
      title={update ? `更新 ${skill.packageId}` : `导出 ${skill.packageId} ${skill.version}`}
      confirm={update ? '更新' : '导出'}
      onClose={onClose}
      onConfirm={() =>
        check.submit([missingRoot], () =>
          run?.(
            update
              ? { kind: 'skill.update', roleId: view.roleId, packageId: skill.packageId, rootId: root, relativePath: path.trim() || '.' }
              : { kind: 'skill.export', roleId: view.roleId, packageId: skill.packageId, version: skill.version, rootId: root, relativePath: path.trim() || '.' },
          ),
        )
      }
    >
      <FormRow label={update ? '来源目录' : '目标目录'} error={check.show(missingRoot)}>
        <Select label={update ? '来源目录' : '目标目录'} value={root} options={view.folders.map((f) => ({ value: f.id, label: f.path }))} onChange={setRoot} />
      </FormRow>
      <FormRow label="文件夹">
        <Input label="文件夹" value={path} placeholder="留空为根目录" onChange={(e) => setPath(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}

/** 编辑定时：同“添加定时”的三项 */
function WakeEdit({ view, wake, onClose }: { view: RolePanelView; wake: RolePanelView['wakeRules'][number]; onClose: () => void }) {
  const run = useActions()?.engine;
  const check = useSubmit();
  const [next, setNext] = useState({ time: wake.clock, repeat: wake.repeat, prompt: wake.prompt });
  const missing = next.prompt.trim() ? undefined : '请输入任务';
  return (
    <Dialog
      title="编辑定时"
      confirm="保存"
      onClose={onClose}
      onConfirm={() => check.submit([missing], () => run?.({ kind: 'wake.edit', roleId: view.roleId, ruleId: wake.id, localTime: next.time, repeat: next.repeat, prompt: next.prompt.trim(), active: wake.active }))}
    >
      <FormRow label="时间">
        <Input label="时间" type="time" value={next.time} onChange={(e) => setNext({ ...next, time: e.target.value })} />
      </FormRow>
      <FormRow label="重复">
        <Select label="重复" value={next.repeat} options={repeats} onChange={(repeat) => setNext({ ...next, repeat })} />
      </FormRow>
      <FormRow label="任务" error={check.show(missing)}>
        <Input label="任务" value={next.prompt} onChange={(e) => setNext({ ...next, prompt: e.target.value })} />
      </FormRow>
    </Dialog>
  );
}

/** 循环（wakeups.setLoop）：一轮做完自己接着来一轮；一行一个（开关 + 删除），下面“添加循环” */
function Loops({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [prompt, setPrompt] = useState('');
  return (
    <>
      <Block title="循环">
        {view.loops.length === 0 && (
          <Entry>
            <Text role="secondary" tone="tertiary">暂无循环</Text>
          </Entry>
        )}
        {view.loops.map((l) => (
          <Entry
            key={l.id}
            end={
              <>
                <Switch checked={l.active} label={l.active ? '暂停' : '恢复'} onChange={(active) => run?.({ kind: 'loop.set', roleId: view.roleId, loopId: l.id, active })} />
                <Button size="sm" variant="ghost" onClick={() => run?.({ kind: 'loop.remove', roleId: view.roleId, loopId: l.id })}>
                  删除
                </Button>
              </>
            }
          >
            <Text tone={l.active ? 'primary' : 'tertiary'} truncate>{l.prompt || '继续上一轮'}</Text>
          </Entry>
        ))}
      </Block>
      <Block title="添加循环">
        <Form
          action={
            <Button
              size="sm"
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
          <FormRow label="任务">
            <Input label="任务" value={prompt} placeholder="留空则继续上一轮" onChange={(e) => setPrompt(e.target.value)} />
          </FormRow>
        </Form>
      </Block>
    </>
  );
}

function Wakes({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [wake, setWake] = useState<{ time: string; repeat: Repeat; prompt: string }>({ time: '09:00', repeat: 'daily', prompt: '' });
  const check = useSubmit();
  const missingPrompt = wake.prompt.trim() ? undefined : '请输入任务';
  const [editing, setEditing] = useState<RolePanelView['wakeRules'][number]>();
  return (
    <>
      {editing && <WakeEdit view={view} wake={editing} onClose={() => setEditing(undefined)} />}
      <Block>
        {view.errors.wakes && (
          <Entry>
            <Text role="secondary" tone="tertiary">{view.errors.wakes}</Text>
          </Entry>
        )}
        {!view.errors.wakes && view.wakes.length === 0 && (
          <Entry>
            <Text role="secondary" tone="tertiary">暂无定时</Text>
          </Entry>
        )}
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
                  {rule && (
                    <Button size="sm" variant="ghost" onClick={() => setEditing(rule)}>
                      编辑…
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => run?.({ kind: 'wake.remove', roleId: view.roleId, ruleId: x.id })}>
                    删除
                  </Button>
                </>
              }
            >
              <Text tone={x.active ? 'primary' : 'tertiary'} truncate>{`${x.time} · ${x.repeat} · ${x.prompt}`}</Text>
            </Entry>
          );
        })}
      </Block>
      <Block title="添加定时">
        <Form
          action={
            <Button
              size="sm"
              variant="primary"
              onClick={() =>
                check.submit([missingPrompt], () => {
                  run?.({ kind: 'wake.add', roleId: view.roleId, localTime: wake.time, repeat: wake.repeat, prompt: wake.prompt.trim() });
                  setWake({ ...wake, prompt: '' });
                })
              }
            >
              添加
            </Button>
          }
        >
          <FormRow label="时间">
            <Input label="时间" type="time" value={wake.time} onChange={(e) => setWake({ ...wake, time: e.target.value })} />
          </FormRow>
          <FormRow label="重复">
            <Select label="重复" value={wake.repeat} options={repeats} onChange={(repeat) => setWake({ ...wake, repeat })} />
          </FormRow>
          <FormRow label="任务" error={check.show(missingPrompt)}>
            <Input label="任务" value={wake.prompt} placeholder="例如 汇总昨天的工作进度" onChange={(e) => setWake({ ...wake, prompt: e.target.value })} />
          </FormRow>
        </Form>
      </Block>
      <Loops view={view} />
    </>
  );
}

function HistoryList({ view }: { view: RolePanelView }) {
  return <RevisionList revisions={view.revisions} error={view.errors.revisions} subject={{ kind: 'role', id: view.roleId }} />;
}

const pages: Record<RoleSection, (p: { view: RolePanelView }) => ReactNode> = {
  basics: BasicsPage,
  agent: AgentPage,
  folders: Folders,
  instructions: Instructions,
  skills: Skills,
  tools: RoleTools,
  wakes: Wakes,
  history: HistoryList,
};

/**
 * 岗位设置弹窗（Spec §3）：和设置弹窗同一个框（`SettingsFrame`）。
 * 入口：岗位行“⋯”→“岗位设置…”、概况栏的行、业务设置 › 基本 › 成员。临时 Worker 不单独设置：“基本”写“设置沿用 X”，另有定时。
 * 上一层是所在业务（公司直属的是公司）：左栏标题前的“‹”开那一层的设置。
 * 每个分区自己保存；保存后引擎回新版本，分区按新版本重新读（key 带版本）。
 */
export function RoleSettingsDialog({ section, view }: { section: RoleSection; view: RolePanelView }) {
  const act = useActions();
  const shown = view.worker ? sections.filter((s) => s.key === 'basics' || s.key === 'wakes') : sections;
  const current = shown.some((s) => s.key === section) ? section : (shown[0]?.key ?? 'basics');
  const nodeKind = view.nodeKindLabel ?? DEFAULT_NODE_KIND_LABEL;
  const up = !act || view.worker ? undefined : view.businessId ? { label: `${nodeKind}设置`, onClick: () => act.business({ id: view.businessId, section: 'basics' }) } : { label: '世界设置', onClick: () => act.company('basics') };
  const Page = pages[current];
  return (
    <SettingsFrame
      frame="role-settings"
      label={`岗位设置 · ${view.name}`}
      heading={view.name}
      groups={[{ sections: shown }]}
      current={current}
      onPick={(key) => act?.roleSettings(key)}
      onClose={() => act?.roleSettings(undefined)}
      closeLabel="关闭岗位设置"
      up={up}
    >
      {view.missing ? <Text tone="secondary">无法读取岗位</Text> : <Page key={`${current}:${view.roleId}:${view.objectVersion}:${view.settingsVersion}:${view.agent?.bindingVersion ?? 0}:${view.supervisor}`} view={view} />}
    </SettingsFrame>
  );
}
