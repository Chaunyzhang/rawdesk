import type { RoundActivityItem } from '@rawdesk/contracts/original';

/**
 * 做的一件事画成一行话（老板 2026-12-08：工具行别出原始入参 JSON，里面是设备号、世界号这些编号）：
 * 动作 + 对象，比如“读取 notes.md”“运行 pnpm test”“搜索 “TODO””“打开网页 example.com”。
 * 认得的工具按名字给动作；对象从入参里挑一个看得懂的字段，路径只留文件名、网址只留域名，像编号的值不显示。认不出就只写工具名，不写入参。
 * nameOf 把岗位 id 换成名字：派单、转派写给谁（“派单给 Leader”）。targetName 可传入回执里的目标显示名（如 DelegateResult.displayName）。
 */
export function workText(i: RoundActivityItem, nameOf?: (roleId: string) => string, targetName?: string): string {
  const a = i.activity;
  if (isThinking(i)) return thinkingText(i);
  if (a.kind === 'fileChange') {
    const files = a.files ?? [];
    if (!files[0]) return '修改文件';
    return `修改 ${baseName(files[0])}${files.length > 1 ? ` 等 ${files.length} 个文件` : ''}`;
  }
  const input = toolInput(i.body);
  const name = a.toolName ?? '';
  const rawdesk = rawdeskToolKey(name);
  if (rawdesk) return rawdeskTool(rawdesk, input, nameOf, targetName);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (name === 'ToolSearch') return toolSearch(input);
  const fallback = a.kind === 'command' ? '运行命令' : a.kind === 'subagent' ? '交给子代理' : a.kind === 'backgroundTask' ? '后台任务' : undefined;
  const verb = own(vendorTools, name) ?? (mcp ? `${mcp[1]} · ${mcp[2]}` : fallback ?? (name || '工具'));
  // 入参不是 JSON（有的驱动直接给一句说明）：就用这句
  const what = input ? detail(input) : i.body.trim() ? oneLine(i.body) : undefined;
  return what ? `${verb} ${what}` : verb;
}

/**
 * 模型的思考（引擎 activity.kind 'thinking'：Claude Code 的 thinking 块、Codex 的 reasoning、Antigravity 的 thought，老板 2026-12-10）。
 * 正文是 Agent 给看的思考内容，没给就是空的。契约里加上 thinking 之前的引擎不报，按字符串比，旧引擎也能编译
 */
export const isThinking = (i: RoundActivityItem): boolean => (i.activity.kind as string) === 'thinking';

/** 思考那一件写成一行：驱动量到了多久就写“思考了 8 秒”（照 Claude 桌面端的 Thought for 8s），没量到只写“思考” */
function thinkingText(i: RoundActivityItem): string {
  const ms = (i.activity as { durationMs?: unknown }).durationMs;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '思考';
  if (ms < 1000) return '思考了不到 1 秒';
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `思考了 ${secs} 秒`;
  const rest = secs % 60;
  return `思考了 ${Math.floor(secs / 60)} 分${rest ? ` ${rest} 秒` : '钟'}`;
}

export type Input = Record<string, unknown>;

const asObject = (value: unknown): Input | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Input) : undefined;

const parse = (body: string): Input | undefined => {
  try {
    return asObject(JSON.parse(body));
  } catch {
    return undefined;
  }
};

/** 解析工具调用入参：兼容 Claude Code 直接传 input、Codex mcpToolCall 包在 arguments、Antigravity 包在 rawInput/args */
export function toolInput(body: string): Input | undefined {
  const obj = parse(body);
  if (!obj) return undefined;
  const unwrap = (v: unknown) => asObject(v) ?? (typeof v === 'string' ? parse(v) : undefined);
  if (obj['rawInput'] !== undefined) {
    const inner = unwrap(obj['rawInput']);
    if (inner) return inner;
  }
  if (obj['arguments'] !== undefined && (typeof obj['type'] === 'string' || typeof obj['tool'] === 'string' || typeof obj['server'] === 'string')) {
    const inner = unwrap(obj['arguments']);
    if (inner) return inner;
  }
  if (obj['args'] !== undefined && (typeof obj['sessionUpdate'] === 'string' || typeof obj['toolCallId'] === 'string' || typeof obj['type'] === 'string')) {
    const inner = unwrap(obj['args']);
    if (inner) return inner;
  }
  return obj;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
/** 第一行非空的，太长截掉 */
const oneLine = (s: string, max = 80) => {
  const first = s.split('\n').find((l) => l.trim())?.trim() ?? '';
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
};
const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
const hostOf = (u: string) => {
  try {
    return new URL(u).host || oneLine(u);
  } catch {
    return oneLine(u);
  }
};
/** 编号（UUID、长十六进制串）不给人看 */
const looksLikeId = (s: string) => /^[0-9a-f-]{16,}$/i.test(s);
const own = (map: Record<string, string>, key: string) => (Object.hasOwn(map, key) ? map[key] : undefined);

/** 各家 Agent 自带的工具（Claude Code、Codex、Antigravity）：动作 */
const vendorTools: Record<string, string> = {
  Read: '读取',
  NotebookRead: '读取',
  Write: '写入',
  Edit: '修改',
  MultiEdit: '修改',
  NotebookEdit: '修改',
  Bash: '运行',
  PowerShell: '运行',
  BashOutput: '查看命令输出',
  KillShell: '停止命令',
  KillBash: '停止命令',
  Grep: '搜索',
  Glob: '查找文件',
  LS: '查看目录',
  WebFetch: '打开网页',
  WebSearch: '搜索网页',
  TodoWrite: '更新清单',
  Task: '交给子代理',
  Agent: '交给子代理',
  invoke_subagent: '交给子代理',
  Skill: '使用技能',
  shell: '运行',
  exec_command: '运行',
  commandExecution: '运行',
  apply_patch: '修改文件',
  read_file: '读取',
  web_search: '搜索网页',
  update_plan: '更新计划',
};

/** 入参里挑一个看得懂的：路径、命令、搜索词、网址、说明 */
function detail(input: Input): string | undefined {
  const path = text(input['file_path']) ?? text(input['notebook_path']) ?? text(input['path']);
  const command = text(input['command']) ?? text(input['cmd']);
  if (command) return oneLine(command);
  const pattern = text(input['pattern']);
  if (pattern) return `“${oneLine(pattern, 40)}”${path ? ` · ${baseName(path)}` : ''}`;
  if (path) return baseName(path);
  const url = text(input['url']);
  if (url) return hostOf(url);
  const query = text(input['query']);
  if (query) return `“${oneLine(query, 40)}”`;
  for (const key of ['description', 'skill', 'title', 'name', 'Role', 'prompt', 'Prompt']) {
    const v = text(input[key]);
    if (v && !looksLikeId(v)) return oneLine(v);
  }
  return undefined;
}

/** Claude Code 按需加载工具：select:a,b 是要用哪几个，别的是按关键词找 */
function toolSearch(input: Input | undefined): string {
  const query = text(input?.['query']) ?? '';
  if (!query.startsWith('select:')) return query ? `查找工具 “${oneLine(query, 40)}”` : '查找工具';
  const names = query.slice('select:'.length).split(',').map((n) => n.trim()).filter(Boolean);
  const labels = names.map((n) => {
    const rawdesk = rawdeskToolKey(n);
    if (rawdesk) return rawdeskTool(rawdesk, undefined);
    const m = /^mcp__(.+?)__(.+)$/.exec(n);
    return m ? m[2]! : (own(vendorTools, n) ?? n);
  });
  return labels.length ? `加载工具 ${[...new Set(labels)].join('、')}` : '加载工具';
}

/** RawDesk 自己的工具（引擎方法名把“.”换成“_”）：常用的直接给动作，其余按管哪一块，读的写“查看”，别的写“处理” */
const rawdeskTools: Record<string, string> = {
  conversation_send: '发消息',
  assignments_dispatch: '派单',
  assignments_deliver: '交货',
  assignments_claim: '领单',
  assignments_return_for_rework: '退回返工',
  assignments_withdraw: '撤回派单',
  assignments_transfer: '转派',
  inbox_ask: '找老板',
  inbox_request_material: '找老板要材料',
  approvals_request: '申请审批',
  organization_spawn_worker: '新建临时 Worker',
  templates_list: '查看模板',
  templates_createOrganization: '创建组织',
  templates_addNode: '添加层',
  templates_addRole: '添加岗位',
  templates_orgChart: '查看组织图',
};

/** 无 mcp__rawdesk__ 前缀时（Codex / Antigravity 裸名）只认明确属于 RawDesk 契约的工具名 */
const knownRawdeskTools = new Set<string>([
  ...Object.keys(rawdeskTools),
  'assignments_delegate',
  'assignments_list',
  'assignments_read',
  'assignments_put_todo',
  'assignments_set_graph',
  'conversation_read',
  'conversation_list',
  'conversation_open',
  'conversation_members',
  'conversation_set_members',
  'conversation_delivery_status',
  'conversation_read_rounds',
  'conversation_subscribe',
  'inbox_list',
  'inbox_read',
  'inbox_reply',
  'inbox_withdraw',
  'inbox_subscribe',
  'approvals_read',
  'organization_read',
  'organization_create',
  'organization_apply',
  'organization_update',
  'organization_archive',
  'organization_revise_settings',
  'organization_list_workers',
  'organization_read_avatar',
  'plugins_list',
  'plugins_install',
  'plugins_uninstall',
  'plugins_restore',
  'tools_list',
  'tools_call',
  'occupancy_status',
  'occupancy_pause',
  'occupancy_resume',
  'occupancy_close',
  'occupancy_reset',
  'occupancy_replace',
  'occupancy_select_agent',
  'occupancy_bind_account',
  'occupancy_interrupt',
  'occupancy_interrupt_status',
  'occupancy_start',
  'occupancy_stop_subagent',
  'occupancy_capabilities',
  'occupancy_capacity',
  'occupancy_dispatch_status',
  'occupancy_recovery_status',
  'occupancy_register_account',
  'occupancy_control_readings',
  'agents_list',
  'agents_bindings',
  'agents_login',
  'agents_rescan',
  'memory_graph',
  'memory_search',
  'memory_query',
  'budget_read',
  'wakeups_schedule',
  'wakeups_status',
  'wakeups_update',
  'wakeups_remove',
  'wakeups_set_loop',
  'wakeups_wait',
  'wakeups_subscribe_source',
  'artifacts_read',
  'artifacts_register',
  'workspaces_read',
  'workspaces_write',
  'workspaces_list',
  'workspaces_find',
  'workspaces_diff',
  'workspaces_create_worktree',
  'workspaces_release_worktree',
  'workspaces_transfer',
  'activity_query',
  'activity_subscribe',
  'notifications_status',
  'notifications_configure',
  'extensions_install_skill',
  'extensions_update_skill',
  'extensions_share_skill',
  'devices_status',
  'devices_capabilities',
  'devices_attach_vm',
  'devices_cancel_mail',
  'revisions_list',
  'revisions_read',
  'system_messages',
  'system_subscribe',
  'runtime_status',
  'runtime_update_status',
  'runtime_watch_status',
  'runtime_rollback',
  'actions_reconcile',
  'pricing_publish',
]);

/** 识别 RawDesk 工具名：兼容 mcp__rawdesk__<tool>、rawdesk:<tool> 及 Codex / Antigravity 裸名（限定在已知 RawDesk 工具集内） */
export function rawdeskToolKey(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const prefixed = /^(?:mcp__)?rawdesk(?:__|:)(.+)$/.exec(name);
  if (prefixed) return prefixed[1]!.replace(/\./g, '_');
  const normalized = name.replace(/\./g, '_');
  return knownRawdeskTools.has(normalized) ? normalized : undefined;
}

const rawdeskAreas: Record<string, string> = {
  conversation: '对话',
  assignments: '任务单',
  inbox: '找老板的事',
  approvals: '审批',
  organization: '组织',
  memory: '记录',
  budget: '预算',
  wakeups: '定时提醒',
  artifacts: '交付物',
  workspaces: '工作区',
  activity: '动态',
  agents: 'Agent',
  occupancy: '岗位',
  notifications: '通知',
  extensions: '扩展',
  devices: '设备',
  revisions: '修改记录',
  system: '系统提醒',
  runtime: '运行时',
  plugins: '插件',
  tools: '插件工具',
  templates: '模板',
};

function rawdeskTool(tool: string, input: Input | undefined, nameOf?: (roleId: string) => string, targetName?: string): string {
  const params = input?.['params'] && typeof input['params'] === 'object' ? (input['params'] as Input) : input;
  if (tool === 'assignments_delegate') return delegateText(params, nameOf, targetName);
  const title = text(params?.['title']);
  const known = own(rawdeskTools, tool);
  // 派给谁：offeredTo（本世界派单）、toRole（转派，契约 TransferParams.toRole）、dispatch.offeredTo（跨世界派单 PeerDispatchParams）
  const peerDispatch = asObject(params?.['dispatch']);
  const who = [params?.['offeredTo'], params?.['toRole'], peerDispatch?.['offeredTo']]
    .map((r) => (r && typeof r === 'object' ? text((r as Input)['roleId']) : undefined))
    .find(Boolean);
  const resolved = who && nameOf ? nameOf(who) : undefined;
  const name = resolved && resolved !== who ? resolved : targetName && !looksLikeId(targetName) ? targetName : undefined;
  if (known && name) return `${known}给 ${name}`;
  const label = title ?? text(params?.['displayName']) ?? text(params?.['name']);
  if (known) return label && !looksLikeId(label) ? `${known} ${oneLine(label, 40)}` : known;
  const [area = '', verb = ''] = tool.split('_');
  const what = own(rawdeskAreas, area) ?? 'RawDesk';
  return `${/^(read|list|query|status|graph|members|capabilities|bindings|delivery|subscribe)/.test(verb) ? '查看' : '处理'}${what}`;
}

/**
 * 一次派活（assignments_delegate）：没写给谁就是新建一个临时 Worker（名字就是任务名），写成“派给 Worker：任务名”；
 * 写了给谁（岗位 id 或预设岗位名，比如 pm）优先按组织岗位名，其次回执里的 displayName，再不然非编号照写、编号兜底写“岗位”
 */
function delegateText(params: Input | undefined, nameOf?: (roleId: string) => string, targetName?: string): string {
  const task = text(params?.['task']);
  const to = text(params?.['to']);
  let who: string;
  if (to) {
    const resolved = nameOf?.(to);
    if (resolved && resolved !== to) who = resolved;
    else if (targetName && !looksLikeId(targetName)) who = targetName;
    else if (!looksLikeId(to)) who = to;
    else who = '岗位';
  } else {
    who = 'Worker';
  }
  return task ? `派给 ${who}：${oneLine(task, 40)}` : `派给 ${who}`;
}
