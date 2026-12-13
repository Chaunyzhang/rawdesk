import { X } from 'lucide-react';
import { useState } from 'react';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { Button, Dialog, FormRow, IconButton, Input, Segmented, Select, Text, useSubmit } from '../shared/ui/index.js';
import { useActions, type CompanySettingsView, type CredentialView, type ToolView } from '../features/desk/index.js';
import { Block, Line, Problem } from './SettingsDialog.js';
import styles from './ToolSettings.module.css';

/**
 * 公司设置 › MCP 服务器（老板 2026-12-11 选 B：在设置里登记，逐个岗位勾选；照 Orca 的 MCP servers）：
 * 一行一个服务器，名字下面是命令或网址、几个岗位在用；“编辑…”“删除…”。最下面“添加…”。
 * 带凭据的服务器改过以后要老板重新保存才给岗位（引擎 awaitingOwner），那一行写“需重新保存”。
 */
export function Tools({ view }: { view: CompanySettingsView }) {
  const [editing, setEditing] = useState<ToolView | 'new'>();
  const [removing, setRemoving] = useState<ToolView>();
  const act = useActions();
  if (!view.tools) return <Problem text={view.errors.mcp ?? '正在读取 MCP 服务器'} />;
  const credentials = (view.credentials ?? []).map((c) => c.name);
  return (
    <>
      {editing && <ToolEditor tool={editing === 'new' ? undefined : editing} taken={view.tools.map((t) => t.name)} credentials={credentials} onClose={() => setEditing(undefined)} />}
      {removing && (
        <Dialog title={`删除 ${removing.name}？`} confirm="删除" onConfirm={() => act?.engine({ kind: 'mcp.remove', name: removing.name })} onClose={() => setRemoving(undefined)}>
          {removing.roles.length > 0 && <Text tone="secondary">{`${removing.roles.map((r) => r.name).join('、')} 下一轮起不再使用它`}</Text>}
        </Dialog>
      )}
      <Block>
        {view.tools.length ? (
          view.tools.map((t) => (
            <Line
              key={t.name}
              name={t.name}
              line={[t.summary, t.awaitingOwner ? '需重新保存' : '', t.roles.length ? `${t.roles.length} 个岗位在用` : ''].filter(Boolean).join(' · ')}
              end={
                <>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(t)}>
                    {t.awaitingOwner ? '保存…' : '编辑…'}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setRemoving(t)}>
                    删除…
                  </Button>
                </>
              }
            />
          ))
        ) : (
          <Line name="暂无 MCP 服务器" />
        )}
      </Block>
      <div>
        <Button size="sm" onClick={() => setEditing('new')}>
          添加…
        </Button>
      </div>
    </>
  );
}

type Pair = { name: string; source: 'text' | 'credential'; value: string };

const pairsOf = (server?: ToolServer): Pair[] =>
  ((server?.transport === 'http' ? server.headers : server?.env) ?? []).map((x) =>
    x.credentialRef !== undefined ? { name: x.name, source: 'credential', value: x.credentialRef } : { name: x.name, source: 'text', value: x.text ?? '' },
  );

/** 按空白分参数，引号里的空白不分（照终端的写法） */
function splitArgs(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
}

const joinArgs = (args: string[] = []) => args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');

/**
 * 添加 / 编辑一个 MCP 服务器：名称、类型（本机命令 / 远程）、命令和参数或网址、环境变量或请求头。
 * 环境变量、请求头的值可以是文字，也可以选一个登记过的凭据（密钥不写在这里，写进“凭据”）。名字定了不能改（引擎按名字认）。
 */
function ToolEditor({ tool, taken, credentials, onClose }: { tool?: ToolView | undefined; taken: string[]; credentials: string[]; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const server = tool?.server;
  const [name, setName] = useState(server?.name ?? '');
  const [transport, setTransport] = useState<'stdio' | 'http'>(server?.transport ?? 'stdio');
  const [command, setCommand] = useState(server?.command ?? '');
  const [args, setArgs] = useState(joinArgs(server?.args));
  const [url, setUrl] = useState(server?.url ?? '');
  const [pairs, setPairs] = useState<Pair[]>(pairsOf(server));
  const trimmed = name.trim();
  const nameError = !trimmed
    ? '请输入名称'
    : !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmed)
      ? '名称只能用字母、数字、- 和 _'
      : /^rawdesk$/i.test(trimmed)
        ? '这个名称已被 RawDesk 使用'
        : !tool && taken.includes(trimmed)
          ? '已有同名服务器'
          : undefined;
  const commandError = transport === 'stdio' && !command.trim() ? '请输入命令' : undefined;
  const urlError = transport === 'http' && !/^https?:\/\/\S{4,}$/.test(url.trim()) ? '请输入以 http:// 或 https:// 开头的网址' : undefined;
  const pairError = pairs.some((p) => !p.name.trim() || (p.source === 'credential' && !p.value)) ? '请填写名称并选择凭据' : undefined;
  const set = (i: number, next: Partial<Pair>) => setPairs(pairs.map((p, k) => (k === i ? { ...p, ...next } : p)));
  const items = pairs.map((p) => (p.source === 'credential' ? { name: p.name.trim(), credentialRef: p.value } : { name: p.name.trim(), text: p.value }));
  const save = () => {
    const next: ToolServer =
      transport === 'stdio'
        ? { name: trimmed, transport, command: command.trim(), ...(args.trim() ? { args: splitArgs(args) } : {}), ...(items.length ? { env: items } : {}) }
        : { name: trimmed, transport, url: url.trim(), ...(items.length ? { headers: items } : {}) };
    act?.engine({ kind: 'mcp.set', server: next });
  };
  const pairLabel = transport === 'stdio' ? '环境变量' : '请求头';
  return (
    <Dialog title={tool ? `编辑 ${tool.name}` : '添加 MCP 服务器'} confirm="保存" onClose={onClose} onConfirm={() => check.submit([nameError, commandError, urlError, pairError], save)}>
      <FormRow label="名称" error={check.show(nameError)}>
        {tool ? <Text tone="primary">{tool.name}</Text> : <Input label="名称" value={name} placeholder="github" onChange={(e) => setName(e.target.value)} />}
      </FormRow>
      <FormRow label="类型">
        <Segmented label="类型" value={transport} options={[{ value: 'stdio', label: '本机命令' }, { value: 'http', label: '远程' }]} onChange={setTransport} />
      </FormRow>
      {transport === 'stdio' ? (
        <>
          <FormRow label="命令" error={check.show(commandError)}>
            <Input label="命令" value={command} placeholder="npx" onChange={(e) => setCommand(e.target.value)} />
          </FormRow>
          <FormRow label="参数">
            <Input label="参数" value={args} placeholder="@playwright/mcp@latest" onChange={(e) => setArgs(e.target.value)} />
          </FormRow>
        </>
      ) : (
        <FormRow label="网址" error={check.show(urlError)}>
          <Input label="网址" value={url} placeholder="https://" onChange={(e) => setUrl(e.target.value)} />
        </FormRow>
      )}
      <FormRow label={pairLabel} error={check.show(pairError)}>
        <div className={styles['pairs']}>
          {pairs.map((p, i) => (
            <div key={i} className={styles['pair']}>
              <Input label={`${pairLabel}名称`} value={p.name} placeholder="名称" onChange={(e) => set(i, { name: e.target.value })} />
              <Select
                label="值的来源"
                value={p.source}
                options={[{ value: 'text', label: '文字' }, ...(credentials.length || p.source === 'credential' ? [{ value: 'credential' as const, label: '凭据' }] : [])]}
                onChange={(source) => set(i, { source, value: source === 'credential' ? (credentials[0] ?? '') : '' })}
              />
              {p.source === 'credential' ? (
                <Select label="凭据" value={p.value} placeholder="选择凭据" options={credentials.map((c) => ({ value: c, label: c }))} onChange={(value) => set(i, { value })} />
              ) : (
                <Input label="值" value={p.value} placeholder="值" onChange={(e) => set(i, { value: e.target.value })} />
              )}
              <IconButton icon={X} label={`移除${pairLabel}`} size="sm" onClick={() => setPairs(pairs.filter((_, k) => k !== i))} />
            </div>
          ))}
          <div>
            <Button size="sm" variant="ghost" onClick={() => setPairs([...pairs, { name: '', source: 'text', value: '' }])}>
              {`添加${pairLabel}`}
            </Button>
          </div>
        </div>
      </FormRow>
    </Dialog>
  );
}

/**
 * 公司设置 › 凭据（老板 2026-12-11 设置对照第 2 条，照 T3 Code 的 Secrets）：登记的凭据只列名字，值存在这台电脑的钥匙串里，
 * 谁也读不回来。“更换…”填新值、“删除…”会关掉它的所有授权；添加、更换、删除都要老板本人确认（系统弹窗）。
 * 哪个业务能用它在业务设置 › 凭据里开。
 */
export function Credentials({ view }: { view: CompanySettingsView }) {
  const act = useActions();
  const [replacing, setReplacing] = useState<string>();
  const [removing, setRemoving] = useState<CredentialView>();
  if (!view.credentials) return <Problem text={view.errors.credentials ?? '正在读取凭据'} />;
  const date = (ms: number) => new Date(ms).toLocaleDateString('zh-CN');
  return (
    <>
      {replacing && <SecretDialog name={replacing} onClose={() => setReplacing(undefined)} />}
      {removing && (
        <Dialog title={`删除 ${removing.name}？`} confirm="删除" onConfirm={() => act?.engine({ kind: 'credential.remove', credentialRef: removing.name })} onClose={() => setRemoving(undefined)}>
          <Text tone="secondary">
            {[removing.grants ? `关闭 ${removing.grants} 项授权` : '', removing.tools.length ? `${removing.tools.join('、')} 将无法使用` : ''].filter(Boolean).join('；') || '钥匙串里的值一并删除'}
          </Text>
        </Dialog>
      )}
      <Block>
        {view.credentials.length ? (
          view.credentials.map((c) => (
            <Line
              key={c.name}
              name={c.name}
              line={[`更新于 ${date(c.updatedAtMs)}`, c.grants ? `${c.grants} 项授权` : '', c.tools.length ? `用于 ${c.tools.join('、')}` : ''].filter(Boolean).join(' · ')}
              end={
                <>
                  <Button size="sm" variant="ghost" onClick={() => setReplacing(c.name)}>
                    更换…
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setRemoving(c)}>
                    删除…
                  </Button>
                </>
              }
            />
          ))
        ) : (
          <Line name="暂无凭据" />
        )}
      </Block>
      <div>
        <Button size="sm" onClick={() => setReplacing('')}>
          添加…
        </Button>
      </div>
    </>
  );
}

/** 添加凭据（name 空）或给已有凭据换值：值只在这一步填，保存后进钥匙串 */
function SecretDialog({ name: existing, onClose }: { name: string; onClose: () => void }) {
  const act = useActions();
  const check = useSubmit();
  const [name, setName] = useState(existing);
  const [value, setValue] = useState('');
  const trimmed = name.trim();
  const nameError = !trimmed ? '请输入名称' : trimmed.length > 128 ? '名称最多 128 个字' : undefined;
  const valueError = value ? undefined : '请输入值';
  return (
    <Dialog
      title={existing ? `更换 ${existing}` : '添加凭据'}
      confirm="保存"
      onClose={onClose}
      onConfirm={() => check.submit([nameError, valueError], () => act?.engine({ kind: 'credential.save', credentialRef: trimmed, value }))}
    >
      {!existing && (
        <FormRow label="名称" error={check.show(nameError)}>
          <Input label="名称" value={name} placeholder="github-token" onChange={(e) => setName(e.target.value)} />
        </FormRow>
      )}
      <FormRow label="值" error={check.show(valueError)}>
        <Input label="值" type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} />
      </FormRow>
    </Dialog>
  );
}
