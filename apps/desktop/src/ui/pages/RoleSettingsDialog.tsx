import { Bot, Clock, FolderOpen, History, Puzzle, ScrollText, UserRound } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { NamedConfiguration, RoleSettings } from '@rawdesk/contracts/organization';
import { Button, Dialog, FormRow, Input, Select, Switch, Text, TextArea, useSubmit } from '../shared/ui/index.js';
import { useActions, type RolePanelView, efforts, harnesses, modelsOf, repeats, type Repeat, type RoleSection } from '../features/desk/index.js';
import { Block, Entry, Form, Line, NoFolder, SettingsFrame, type FrameSection } from './SettingsDialog.js';

/** 岗位设置的分区（Spec §3 岗位设置弹窗；顺序照 Copilot Studio 的 Agent 概览） */
const sections: readonly FrameSection<RoleSection>[] = [
  { key: 'basics', icon: UserRound, label: '基本' },
  { key: 'agent', icon: Bot, label: 'Agent 与模型' },
  { key: 'folders', icon: FolderOpen, label: '工作目录' },
  { key: 'instructions', icon: ScrollText, label: '指令' },
  { key: 'skills', icon: Puzzle, label: '技能' },
  { key: 'wakes', icon: Clock, label: '定时' },
  { key: 'history', icon: History, label: '改动历史' },
];

function Basics({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [name, setName] = useState(view.name);
  const [duty, setDuty] = useState(view.responsibility);
  const check = useSubmit();
  const changed = name.trim() !== view.name || duty !== view.responsibility;
  const missingName = name.trim() ? undefined : '要填名字';
  return (
    <Block title="名字和职责">
      <Form
        action={
          <Button size="sm" variant="primary" disabled={!changed} onClick={() => check.submit([missingName], () => run?.({ kind: 'role.basics', roleId: view.roleId, displayName: name.trim(), responsibility: duty }))}>
            保存
          </Button>
        }
      >
        <FormRow label="名字" error={check.show(missingName)}>
          <Input label="名字" value={name} onChange={(e) => setName(e.target.value)} />
        </FormRow>
        <FormRow stacked label="职责">
          <TextArea framed label="职责" rows={4} value={duty} onChange={(e) => setDuty(e.target.value)} />
        </FormRow>
      </Form>
    </Block>
  );
}

/**
 * 放在哪、上级：同一组两行，选了就生效（老板 2026-12-06：单选的下拉不配保存）。
 * 放在：公司直属或某个业务（岗位对象的 executionScope）；换了以后上级要是不在新业务，引擎那边一并去掉，到“上级”重挑。
 * 上级：同一业务的岗位和公司直属岗位里挑（不含自己和自己的下级），或者没有上级。
 */
function Placement({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [where, setWhere] = useState(view.businessId);
  const [boss, setBoss] = useState(view.supervisor);
  return (
    <Block>
      <FormRow label="放在" hint="换了以后，不在新业务的上级会去掉">
        <Select
          label="放在"
          value={where}
          options={view.places.map((p) => ({ value: p.id, label: p.name }))}
          onChange={(id) => {
            setWhere(id);
            if (id !== view.businessId) run?.({ kind: 'role.scope', roleId: view.roleId, ...(id ? { businessId: id } : {}) });
          }}
        />
      </FormRow>
      <FormRow label="上级">
        <Select
          label="上级"
          value={boss}
          options={[{ value: '', label: '没有上级' }, ...view.supervisors.map((r) => ({ value: r.id, label: r.name }))]}
          onChange={(id) => {
            setBoss(id);
            if (id !== view.supervisor) run?.({ kind: 'role.supervisor', roleId: view.roleId, ...(id ? { supervisorId: id } : {}) });
          }}
        />
      </FormRow>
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
        <FormRow label="权限标签" hint="几个标签用逗号隔开">
          <Input label="权限标签" value={text} placeholder="还没有" onChange={(e) => setText(e.target.value)} />
        </FormRow>
      </Form>
    </Block>
  );
}

/** 基本：名字和职责、放在、上级、权限标签（各自保存：引擎里是各自的改动） */
function BasicsPage({ view }: { view: RolePanelView }) {
  return (
    <>
      <Basics view={view} />
      <Placement view={view} />
      <Tags view={view} />
    </>
  );
}

/**
 * 工作目录：这个岗位的默认目录（引擎只许岗位有默认目录），从这台电脑登记的目录里挑，选了就生效；
 * 没设时跟业务的首选目录（公司直属的跟公司办公目录），按钮上写这句占位字，不当假选项。本机一个目录都没登记时只写一行 + “登记新目录…”。
 */
function Folders({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [root, setRoot] = useState(view.defaultRoot);
  const follow = view.business ? '跟业务的首选目录' : '跟公司的办公目录';
  const options = [
    ...(view.defaultRoot && !view.folders.some((f) => f.key === view.defaultRoot) ? [{ value: view.defaultRoot, label: view.workdir ?? view.defaultRoot }] : []),
    ...view.folders.map((f) => ({ value: f.key, label: f.path })),
  ];
  return (
    <Block>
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
        <NoFolder name="默认目录" line={view.defaultRoot ? `现在是 ${view.workdir ?? view.defaultRoot}；要换，先在这台电脑上登记一个目录` : `${follow}；要换，先在这台电脑上登记一个目录`} />
      )}
    </Block>
  );
}

/** 只改正在用的那套配置（多套配置不露出来）；一套都没有时存成“日常” */
function usedConfig(settings: RoleSettings) {
  const configs = settings.configurations ?? [];
  const used = configs.find((c) => c.name === settings.selectedConfiguration) ?? configs[0];
  return { configs, used };
}

function Agent({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const { configs, used } = usedConfig(view.settings);
  const [agent, setAgent] = useState<NamedConfiguration>(used ?? { name: '日常', harness: 'claude', model: '' });
  const [accountRef, setAccountRef] = useState('');
  const accounts = view.accounts.filter((a) => a.driverId === agent.harness);
  const changed = JSON.stringify(agent) !== JSON.stringify(used ?? { name: '日常', harness: 'claude', model: '' });
  const check = useSubmit();
  const missingModel = changed && !agent.model.trim() ? '要选模型' : undefined;
  const save = () => {
    if (changed && agent.model.trim()) {
      const next = { ...agent, model: agent.model.trim() };
      const configurations = used ? configs.map((c) => (c === used ? next : c)) : [...configs, next];
      run?.({ kind: 'role.settings', roleId: view.roleId, settings: { ...view.settings, configurations, selectedConfiguration: next.name } });
    }
    if (accountRef) run?.({ kind: 'role.bind', roleId: view.roleId, accountRef, driverId: agent.harness, ...(agent.model.trim() ? { model: agent.model.trim() } : {}) });
  };
  const models = [...new Set([...(modelsOf[agent.harness] ?? []), ...(agent.model ? [agent.model] : [])])];
  return (
    <Block title="用哪个 Agent 和模型">
      <Form
        action={
          <Button size="sm" variant="primary" disabled={!changed && !accountRef} onClick={() => check.submit([missingModel], save)}>
            保存
          </Button>
        }
      >
        <FormRow label="Agent">
          <Select
            label="Agent"
            value={agent.harness}
            options={harnesses}
            onChange={(harness) => {
              // 换 Agent：模型清空重选（参考 Copilot、Cline 先选服务商再选模型），账号回到默认
              setAgent({ ...agent, harness, model: modelsOf[harness]?.[0] ?? '' });
              setAccountRef('');
            }}
          />
        </FormRow>
        <FormRow label="账号" hint={accounts.length ? undefined : '在设置 › 这台电脑 › 账号里登记后会列在这里'}>
          <Select label="账号" value={accountRef} options={[{ value: '', label: '本机默认账号' }, ...accounts.map((a) => ({ value: a.accountRef, label: a.accountRef }))]} onChange={setAccountRef} />
        </FormRow>
        <FormRow label="模型" error={check.show(missingModel)}>
          {modelsOf[agent.harness]?.length ? (
            <Select label="模型" value={agent.model} options={models.map((m) => ({ value: m, label: m }))} onChange={(model) => setAgent({ ...agent, model })} />
          ) : (
            <Input label="模型" value={agent.model} placeholder="模型名，比如 gpt-5" onChange={(e) => setAgent({ ...agent, model: e.target.value })} />
          )}
        </FormRow>
        <FormRow label="思考强度">
          <Select
            label="思考强度"
            value={agent.reasoningEffort ?? ''}
            options={efforts}
            onChange={(v) => setAgent(v ? { ...agent, reasoningEffort: v } : (Object.fromEntries(Object.entries(agent).filter(([k]) => k !== 'reasoningEffort')) as NamedConfiguration))}
          />
        </FormRow>
      </Form>
    </Block>
  );
}

/** 换个账号接手（occupancy.replace）：开过会话才有；接法 带着上下文 / 从头开始 */
function Replace({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const { used } = usedConfig(view.settings);
  const harness = used?.harness ?? 'claude';
  const accounts = view.accounts.filter((a) => a.driverId === harness);
  const [picked, setAccountRef] = useState('');
  // 没挑过或挑的那个已经不在了，就用第一个：下拉里永远是真账号
  const accountRef = accounts.some((a) => a.accountRef === picked) ? picked : (accounts[0]?.accountRef ?? '');
  const [mode, setMode] = useState<'carry' | 'clear'>('carry');
  // 这台电脑还没登记这个 Agent 的账号：不摆表单，只写一行原因和去哪登记（老板 2026-12-06：设置里不能摆死东西）
  if (!accounts.length)
    return (
      <Block title="换个账号接手">
        <Line name="还没有可以换的账号" line="在设置 › 这台电脑 › 账号里登记后，就能在这里换" />
      </Block>
    );
  return (
    <Block title="换个账号接手">
      <Form
        action={
          <Button
            size="sm"
            variant="primary"
            onClick={() => run?.({ kind: 'role.replace', roleId: view.roleId, accountRef, driverId: harness, ...(used?.model ? { model: used.model } : {}), mode })}
          >
            换上
          </Button>
        }
      >
        <FormRow label="账号">
          <Select label="账号" value={accountRef} options={accounts.map((a) => ({ value: a.accountRef, label: a.accountRef }))} onChange={setAccountRef} />
        </FormRow>
        <FormRow label="接法">
          <Select
            label="接法"
            value={mode}
            options={[
              { value: 'carry', label: '带着上下文接着干' },
              { value: 'clear', label: '从头开始' },
            ]}
            onChange={setMode}
          />
        </FormRow>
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
  const run = useActions()?.engine;
  const [prompt, setPrompt] = useState(view.settings.prompt ?? '');
  const [soul, setSoul] = useState(view.settings.soul ?? '');
  const [rules, setRules] = useState(view.settings.businessRules ?? '');
  const changed = prompt !== (view.settings.prompt ?? '') || soul !== (view.settings.soul ?? '') || (!!view.business && rules !== (view.settings.businessRules ?? ''));
  const save = () =>
    run?.({
      kind: 'role.settings',
      roleId: view.roleId,
      settings: { ...view.settings, prompt, soul, ...(view.business ? { businessRules: rules } : {}) },
    });
  return (
    <Block title="它怎么做事">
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
        <FormRow stacked label="性格">
          <TextArea framed label="性格" rows={3} value={soul} onChange={(e) => setSoul(e.target.value)} />
        </FormRow>
        {view.business && (
          <FormRow stacked label="业务规则">
            <TextArea framed label="业务规则" rows={4} value={rules} onChange={(e) => setRules(e.target.value)} />
          </FormRow>
        )}
      </Form>
    </Block>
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
      <Block title="已装的">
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
            <Text role="secondary" tone="tertiary">还没有技能</Text>
          </Entry>
        )}
      </Block>
      <Block title="装一个技能">
        {view.folders.length ? (
          <Form
            action={
              <Button size="sm" variant="primary" onClick={() => run?.({ kind: 'skill.install', roleId: view.roleId, rootId: root, relativePath: path.trim() || '.' })}>
                装上
              </Button>
            }
          >
            <FormRow label="在哪个工作目录">
              <Select label="在哪个工作目录" value={root} options={view.folders.map((f) => ({ value: f.id, label: f.path }))} onChange={setRoot} />
            </FormRow>
            <FormRow label="技能包文件夹" hint="文件夹里要有 SKILL.md；就在目录根上写 .">
              <Input label="技能包文件夹" value={path} placeholder="比如 skills/report" onChange={(e) => setPath(e.target.value)} />
            </FormRow>
          </Form>
        ) : (
          <NoFolder name="还没有工作目录" line="技能包要从工作目录里找，先在这台电脑上登记一个" />
        )}
      </Block>
    </>
  );
}

/** 技能的“更新…”（从哪个目录装新版本）和“导出…”（导出到哪个目录）：同一个小弹窗，目录 + 子文件夹 */
function SkillFolder({ view, kind, skill, onClose }: { view: RolePanelView; kind: 'update' | 'export'; skill: { packageId: string; version: string }; onClose: () => void }) {
  const run = useActions()?.engine;
  const check = useSubmit();
  const [root, setRoot] = useState(view.folders[0]?.id ?? '');
  const [path, setPath] = useState('');
  const missingRoot = root ? undefined : '先在设置 › 这台电脑 › 工作目录里登记';
  const update = kind === 'update';
  return (
    <Dialog
      title={update ? `更新 ${skill.packageId}` : `导出 ${skill.packageId} ${skill.version}`}
      confirm={update ? '装新版本' : '导出'}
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
      <FormRow label={update ? '从哪个目录' : '导出到哪个目录'} error={check.show(missingRoot)}>
        <Select label={update ? '从哪个目录' : '导出到哪个目录'} value={root} options={view.folders.map((f) => ({ value: f.id, label: f.path }))} onChange={setRoot} />
      </FormRow>
      <FormRow label="文件夹" hint={update ? '新版本的技能包所在的文件夹，要有 SKILL.md；就在目录根上写 .' : '导出到这个目录下的哪个文件夹；就在目录根上写 .'}>
        <Input label="文件夹" value={path} placeholder="比如 skills/report" onChange={(e) => setPath(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}

/** 改一个定时：同“加一个定时”的三项 */
function WakeEdit({ view, wake, onClose }: { view: RolePanelView; wake: RolePanelView['wakeRules'][number]; onClose: () => void }) {
  const run = useActions()?.engine;
  const check = useSubmit();
  const [next, setNext] = useState({ time: wake.clock, repeat: wake.repeat, prompt: wake.prompt });
  const missing = next.prompt.trim() ? undefined : '要写它做什么';
  return (
    <Dialog
      title="改定时"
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
      <FormRow label="要它做的事" error={check.show(missing)}>
        <Input label="要它做的事" value={next.prompt} onChange={(e) => setNext({ ...next, prompt: e.target.value })} />
      </FormRow>
    </Dialog>
  );
}

/** 循环（wakeups.setLoop）：一轮做完自己接着来一轮；一行一个（开关 + 删除），下面“加一个循环” */
function Loops({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  const [prompt, setPrompt] = useState('');
  return (
    <>
      <Block title="循环">
        {view.loops.length === 0 && (
          <Entry>
            <Text role="secondary" tone="tertiary">还没有循环</Text>
          </Entry>
        )}
        {view.loops.map((l) => (
          <Entry
            key={l.id}
            end={
              <>
                <Switch checked={l.active} label={l.active ? '暂停这个循环' : '恢复这个循环'} onChange={(active) => run?.({ kind: 'loop.set', roleId: view.roleId, loopId: l.id, active })} />
                <Button size="sm" variant="ghost" onClick={() => run?.({ kind: 'loop.remove', roleId: view.roleId, loopId: l.id })}>
                  删除
                </Button>
              </>
            }
          >
            <Text tone={l.active ? 'primary' : 'tertiary'} truncate>{l.prompt || '接着做上一轮没做完的'}</Text>
          </Entry>
        ))}
      </Block>
      <Block title="加一个循环">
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
              加上
            </Button>
          }
        >
          <FormRow label="每轮要它做的事" hint="空着就是接着做上一轮没做完的">
            <Input label="每轮要它做的事" value={prompt} placeholder="例如：把待办里的下一件做掉" onChange={(e) => setPrompt(e.target.value)} />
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
  const missingPrompt = wake.prompt.trim() ? undefined : '要写它做什么';
  const [editing, setEditing] = useState<RolePanelView['wakeRules'][number]>();
  return (
    <>
      {editing && <WakeEdit view={view} wake={editing} onClose={() => setEditing(undefined)} />}
      <Block title="已有的定时">
        {view.errors.wakes && (
          <Entry>
            <Text role="secondary" tone="tertiary">{view.errors.wakes}</Text>
          </Entry>
        )}
        {!view.errors.wakes && view.wakes.length === 0 && (
          <Entry>
            <Text role="secondary" tone="tertiary">还没有定时</Text>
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
                      label={x.active ? '暂停这个定时' : '恢复这个定时'}
                      onChange={(active) => run?.({ kind: 'wake.edit', roleId: view.roleId, ruleId: x.id, localTime: rule.clock, repeat: rule.repeat, prompt: rule.prompt, active })}
                    />
                  )}
                  {rule && (
                    <Button size="sm" variant="ghost" onClick={() => setEditing(rule)}>
                      改…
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
      <Block title="加一个定时">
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
              加上
            </Button>
          }
        >
          <FormRow label="时间">
            <Input label="时间" type="time" value={wake.time} onChange={(e) => setWake({ ...wake, time: e.target.value })} />
          </FormRow>
          <FormRow label="重复">
            <Select label="重复" value={wake.repeat} options={repeats} onChange={(repeat) => setWake({ ...wake, repeat })} />
          </FormRow>
          <FormRow label="要它做的事" error={check.show(missingPrompt)}>
            <Input label="要它做的事" value={wake.prompt} placeholder="例如：汇总昨天各业务的进度" onChange={(e) => setWake({ ...wake, prompt: e.target.value })} />
          </FormRow>
        </Form>
      </Block>
      <Loops view={view} />
    </>
  );
}

function HistoryList({ view }: { view: RolePanelView }) {
  const run = useActions()?.engine;
  return (
    <Block title="改过的版本">
      {view.errors.revisions && (
        <Entry>
          <Text role="secondary" tone="tertiary">{view.errors.revisions}</Text>
        </Entry>
      )}
      {!view.errors.revisions && view.revisions.length === 0 && (
        <Entry>
          <Text role="secondary" tone="tertiary">还没有改动</Text>
        </Entry>
      )}
      {view.revisions.map((r, i) => (
        <Entry
          key={`${r.version}-${r.what}`}
          end={
            i > 0 && (
              <Button size="sm" variant="ghost" onClick={() => run?.({ kind: 'revision.restore', subject: { kind: 'role', id: view.roleId }, version: r.version, what: r.what })}>
                恢复到这版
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

const pages: Record<RoleSection, (p: { view: RolePanelView }) => ReactNode> = {
  basics: BasicsPage,
  agent: AgentPage,
  folders: Folders,
  instructions: Instructions,
  skills: Skills,
  wakes: Wakes,
  history: HistoryList,
};

/**
 * 岗位设置弹窗（Spec §3）：和设置弹窗同一个框（`SettingsFrame`）。
 * 入口：岗位行“⋯”→“岗位设置…”、概况栏的行。临时 Worker 只有定时。
 * 每个分区自己保存；保存后引擎回新版本，分区按新版本重新读（key 带版本）。
 */
export function RoleSettingsDialog({ section, view }: { section: RoleSection; view: RolePanelView }) {
  const act = useActions();
  const shown = view.worker ? sections.filter((s) => s.key === 'wakes') : sections;
  const current = shown.some((s) => s.key === section) ? section : (shown[0]?.key ?? 'wakes');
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
      closeLabel="关上岗位设置"
    >
      {view.missing ? <Text tone="secondary">读不到这个岗位</Text> : <Page key={`${current}:${view.roleId}:${view.objectVersion}:${view.settingsVersion}:${view.supervisor}`} view={view} />}
    </SettingsFrame>
  );
}
