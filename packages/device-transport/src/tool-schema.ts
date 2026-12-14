import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { createValidators } from '@rawdesk/contracts/validation';
import { isWorkspaceTool, localFailure, targetDefaultKind, type TargetDefault } from './local.js';
export type { TargetDefault };
export { toolInputExample } from './tool-example.js';

type Get = (ref: string) => ReturnType<typeof baseValidator>;
type Schema = Parameters<typeof createValidators>[1][number];
type Issue = NonNullable<ReturnType<Get>['errors']>[number];
type Fields = Record<string, unknown>;

function escape(key: string) { return key.replaceAll('~', '~0').replaceAll('/', '~1'); }
function unescape(key: string) { return key.replaceAll('~1', '/').replaceAll('~0', '~'); }
function object(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function invalid(location: string, commandId: string, hint?: string) {
  const { error } = localFailure('INVALID_ARGUMENT', commandId);
  return { error: { ...error, location }, ...(hint && { hint }) };
}

function fieldIssue(issue: Issue) {
  const key = issue.params.missingProperty ?? issue.params.additionalProperty;
  const path = issue.instancePath + (typeof key === 'string' ? '/' + escape(key) : '');
  const allowed = issue.params.allowedValues ?? issue.params.allowedValue;
  return { path, hint: allowed === undefined ? issue.message! : 'Expected ' + JSON.stringify(allowed) };
}

function reject(command: WireCommandEnvelope, { path, hint }: ReturnType<typeof fieldIssue>): never {
  if (command?.method === 'organization.create') {
    if (path === '/expectedVersion') hint = '建节点或岗位时，expectedVersion 必须是 0。';
    if (path === '/params/kind') {
      const params = object(command.params) ? command.params : undefined;
      hint = params?.kind === 'node' && Object.hasOwn(params, 'selection')
        ? '只有 kind="role" 才允许传 selection，建节点（kind="node"）不要传 selection。'
        : 'kind 只能是 node 或 role，建节点用 node。';
    }
    if (path === '/params/displayName') hint = '用 displayName 填写节点或岗位的名称（非空字符串）。';
  }
  if (path === '/target/roleId' && command?.method === 'artifacts.read')
    hint = '读附件请去掉 target.roleId，保留 deviceId、instanceId、worldId。读当前世界可省略 target。';
  if (path === '/target/roleId' && command?.method === 'conversation.deliveryStatus') hint = '请补齐岗位地址 deviceId、instanceId、worldId、roleId。';
  if (command?.method === 'conversation.read' && (path === '/target' || path.startsWith('/target/')))
    hint = 'target 与 params 同级，填岗位地址 {deviceId,instanceId,worldId,roleId}。会话号放 params.conversationId。';
  if (command?.method === 'assignments.putTodo' && (path === '/expectedVersion' || path === '/params/expectedVersion'))
    hint = 'expectedVersion 与 params 同级。验收或新建待办填 0，更新填该待办的当前版本。';
  if (command?.method === 'assignments.dispatch' || command?.method === 'conversation.send') {
    if (path === '/target/roleId') hint = command.method === 'assignments.dispatch'
      ? 'target 填派单岗位的完整地址，roleId 用自己的岗位 ID。' : '发信的 target 填世界地址（deviceId、instanceId、worldId）。';
    if (path === '/params/offeredTo' || path.startsWith('/params/offeredTo/') || /^\/params\/recipients\/\d+(?:\/|$)/.test(path))
      hint += '；岗位地址要包含 deviceId、instanceId、worldId、roleId。';
    if (path === '/params/workspace') hint += '；workspace 示例 {"ownerDeviceId":"设备ID","rootId":"已登记的根","relativePath":"."}。';
  }
  throw invalid(path || '/', command?.commandId, hint);
}

const envelope = baseValidator('#/definitions/CommandEnvelope');
const headerFields = (envelope.schema as Schema).properties!;
export function validateEnvelope(command: WireCommandEnvelope) {
  if (!envelope(command)) reject(command, fieldIssue(envelope.errors![0]!));
}

const roleTarget = baseValidator('#/definitions/RoleAddress');

// Operations whose handlers actually compare command.expectedVersion.
const versionedMethods = new Set([
  'organization.create', 'organization.update', 'organization.archive', 'organization.reviseSettings',
  'occupancy.selectAgent', 'occupancy.pause', 'occupancy.resume',
  'assignments.claim', 'workspaces.releaseWorktree', 'conversation.setMembers',
  'assignments.putTodo', 'assignments.setGraph', 'inbox.reply', 'inbox.withdraw',
  'wakeups.update', 'wakeups.remove',
  'occupancy.close',
  'conversation.open', 'conversation.send', 'assignments.deliver', 'assignments.returnForRework',
  'extensions.updateSkill', 'mcp.setServer', 'mcp.removeServer', 'notifications.configure', 'wakeups.schedule', 'wakeups.subscribeSource', 'wakeups.setLoop',
]);

function isExpectedVersionBan(key: string, value: unknown) {
  return key === 'not' && object(value) && Array.isArray(value.required) &&
    value.required.length === 1 && value.required[0] === 'expectedVersion';
}

function hoistRepeated(root: Schema, defs: Fields, refHints: Map<string, string>): Schema {
  let current = root;
  const usedNames = new Set(Object.keys(defs));
  let fallbackIndex = 0;

  const visitChildren = (node: Fields, visit: (child: unknown, key: string) => void) => {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'properties' && object(value)) {
        for (const propSchema of Object.values(value)) visit(propSchema, key);
      } else {
        visit(value, key);
      }
    }
  };

  const replaceNode = (node: unknown, targetSig: string, ref: string): unknown => {
    if (Array.isArray(node)) return node.map(item => replaceNode(item, targetSig, ref));
    if (!object(node)) return node;
    if (JSON.stringify(node) === targetSig) return { $ref: ref };
    return replaceChildren(node, targetSig, ref);
  };

  const replaceChildren = (node: Fields, targetSig: string, ref: string): Fields =>
    Object.fromEntries(Object.entries(node).map(([k, v]) => [
      k,
      k === 'properties' && object(v)
        ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, replaceNode(pv, targetSig, ref)]))
        : replaceNode(v, targetSig, ref),
    ]));

  for (;;) {
    const counts = new Map<string, number>();
    const samples = new Map<string, Schema>();
    const walk = (node: unknown) => {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (!object(node) || typeof node.$ref === 'string') return;
      const sig = JSON.stringify(node);
      if (sig.length >= 40 && (node.type === 'object' || node.oneOf || node.anyOf || node.enum)) {
        counts.set(sig, (counts.get(sig) ?? 0) + 1);
        if (!samples.has(sig)) samples.set(sig, node as Schema);
      }
      visitChildren(node, child => walk(child));
    };
    walk(current);
    for (const def of Object.values(defs)) {
      if (object(def)) visitChildren(def, child => walk(child));
    }

    let best: { sig: string; hint: string | undefined; gain: number } | undefined;
    for (const [sig, count] of counts.entries()) {
      if (count < 2) continue;
      const hint = refHints.get(sig);
      const baseName = hint ?? ('def' + fallbackIndex);
      const refBytes = 23 + baseName.length + 2; // {"$ref":"#/definitions/<name>"}
      const defOverhead = baseName.length + 4;  // "<name>":...,
      const gain = (count - 1) * (sig.length - refBytes) - defOverhead;
      if (gain <= 0) continue;
      if (!best || sig.length > best.sig.length || (sig.length === best.sig.length && gain > best.gain)) {
        best = { sig, hint, gain };
      }
    }
    if (!best) break;

    let name: string;
    if (best.hint === undefined) {
      while (usedNames.has('def' + fallbackIndex)) fallbackIndex++;
      name = 'def' + fallbackIndex++;
    } else if (!usedNames.has(best.hint)) {
      name = best.hint;
    } else {
      let suffix = 2;
      while (usedNames.has(best.hint + suffix)) suffix++;
      name = best.hint + suffix;
    }
    usedNames.add(name);

    const ref = '#/definitions/' + name;
    current = replaceNode(current, best.sig, ref) as Schema;
    for (const key of Object.keys(defs)) {
      const def = defs[key];
      if (object(def)) defs[key] = replaceChildren(def, best.sig, ref);
    }
    defs[name] = samples.get(best.sig)!;
  }

  return Object.keys(defs).length ? { ...current, definitions: defs } : current;
}

// These shared records recur throughout a single batch of tool descriptions.
// Drop only their record-level commentary on the expanded copy. Keep field
// documentation, operation-specific guidance and every validation keyword.
const structuralRefs = new Set([
  'ExecutionScope', 'ScopeOwnership', 'MailboxRef', 'ScopedArtifactRef', 'ArtifactVersionRef',
  'WorkspaceFileVersion', 'WorkspaceLocation', 'PullRequestRef',
]);

// Clients receive standalone input schemas. Resolve each reference relative to its
// source document, retaining local definitions for recursive or repeated subtrees.
function inline(input: Schema, file: string, get: Get, prune?: (schema: Schema) => void): Schema {
  const definitions: Fields = {};
  const recursive = new Map<string, string>();
  const refHints = new Map<string, string>();
  const visiting = new Set<string>();
  function expand(schema: unknown, source: string): unknown {
    if (Array.isArray(schema)) return schema.map(item => expand(item, source));
    if (!object(schema)) return schema;
    if (typeof schema.$ref === 'string') {
      const ref = schema.$ref.startsWith('#') ? source + schema.$ref : schema.$ref;
      if (visiting.has(ref)) {
        const name = recursive.get(ref) ?? 'ref' + recursive.size;
        recursive.set(ref, name);
        return { $ref: '#/definitions/' + name };
      }
      visiting.add(ref);
      const [document, pointer] = ref.split('#');
      let target: unknown = get(document!).schema;
      for (const part of (pointer ?? '').split('/').slice(1)) {
        if (Array.isArray(target)) target = target[Number(part)];
        else if (object(target)) target = target[unescape(part)];
        else throw new Error('Invalid contract reference ' + ref);
      }
      if (target === undefined) throw new Error('Unknown contract reference ' + ref);
      const expanded = expand(target, document!);
      visiting.delete(ref);
      const name = recursive.get(ref);
      if (name !== undefined) {
        definitions[name] = expanded;
        return { $ref: '#/definitions/' + name };
      }
      const match = /#\/definitions\/([^/]+)$/.exec(ref);
      if (match && object(expanded)) {
        if (structuralRefs.has(match[1]!) && typeof expanded.description === 'string') delete expanded.description;
        const stripped = stripPermissionMode(expanded);
        const sig = JSON.stringify(stripped);
        if (!refHints.has(sig)) refHints.set(sig, match[1]!);
      }
      return expanded;
    }
    return Object.fromEntries(Object.entries(schema).map(([key, val]) => [key, expand(val, source)]));
  }
  const expanded = stripPermissionMode(expand(input, file)) as Schema;
  for (const key of Object.keys(definitions)) definitions[key] = stripPermissionMode(definitions[key]);
  prune?.(expanded);
  return hoistRepeated(expanded, definitions, refHints);
}

export interface DiscoveryToolDef {
  name: 'tools_search' | 'tools_describe' | 'tools_call';
  description: string;
  inputSchema: Record<string, unknown>;
  validate(input: unknown, commandId: string): void;
}

export function oneLineSummary(description: string): string {
  const line = description.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const sentenceEnd = (from: number) => {
    const zh = line.indexOf('。', from);
    const tail = line.slice(from);
    const enMatch = /\.(?=\s|$)/.exec(tail);
    const en = enMatch ? from + enMatch.index : -1;
    if (zh >= 0 && (en < 0 || zh < en)) return zh + 1;
    return en >= 0 ? en + 1 : -1;
  };
  let end = sentenceEnd(0);
  if (end > 0 && end < 25 && line.startsWith('target')) {
    const nextEnd = sentenceEnd(end);
    if (nextEnd > 0) end = nextEnd;
  }
  const summary = end > 0 ? line.slice(0, end).trim() : line;
  return summary.length > 220 ? summary.slice(0, 217) + '...' : summary;
}

function makeDiscoveryTool(
  name: DiscoveryToolDef['name'],
  description: string,
  inputSchema: Schema,
): DiscoveryToolDef {
  const id = name + '.json';
  let validator: ReturnType<typeof createValidators> | undefined;
  return {
    name,
    description,
    inputSchema,
    validate(input: unknown, commandId: string) {
      const validate = validator ??= createValidators(id, [{ ...inputSchema, $id: id }]);
      const check = validate('#');
      if (!check(input)) {
        const trouble = diagnose(validate, '#', inputSchema, input, check.errors!);
        throw invalid(trouble.path || '/', commandId, trouble.hint);
      }
    },
  };
}

let cachedDiscoveryTools: readonly DiscoveryToolDef[] | undefined;

export function createDiscoveryTools(): readonly DiscoveryToolDef[] {
  if (cachedDiscoveryTools) return cachedDiscoveryTools;
  cachedDiscoveryTools = [
    makeDiscoveryTool(
      'tools_search',
      '关键词或空格分隔的全名，默认 5 项。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          commandId: headerFields.commandId,
          query: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    ),
    makeDiscoveryTool(
      'tools_describe',
      '按名查参数和 tools_call 示例。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['names'],
        properties: {
          commandId: headerFields.commandId,
          names: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            minItems: 1,
            maxItems: 20,
            uniqueItems: true,
          },
        },
      },
    ),
    makeDiscoveryTool(
      'tools_call',
      '内置 {name,params,target?,expectedVersion?}，插件 {name,arguments}。fullResult 取原文。waitMs 仅普通 occupancy_status、本地 assignments_read，最多 10 秒。',
      {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          commandId: headerFields.commandId,
          name: { type: 'string', minLength: 1 },
          params: { type: 'object' },
          target: { type: 'object' },
          expectedVersion: headerFields.expectedVersion,
          arguments: { type: 'object' },
          fullResult: { type: 'boolean' },
          waitMs: { type: 'integer', minimum: 0, maximum: 30000 },
        },
      },
    ),
  ];
  return cachedDiscoveryTools;
}

// Called only after the discovery schema has checked all outer fields. The
// selected tool still validates the resulting arguments, including its target.
export function toolsCallArguments(input: Fields, method: string | undefined, commandId: string): Fields {
  const { name, commandId: outerId, fullResult, waitMs, arguments: args, ...flat } = input;
  const field = Object.keys(flat)[0];
  if (!method) {
    // The model can send an empty built-in envelope for a no-input plugin.
    // Treat only that as omission. The plugin still validates {} itself.
    if (args === undefined && field === 'params' && Object.keys(flat).length === 1 &&
        object(flat.params) && !Object.keys(flat.params).length) return {};
    if (field) throw invalid('/' + field, commandId, '插件参数请全部放入 arguments。');
    return object(args) ? args : {};
  }
  if (!object(args)) return flat;
  if (outerId !== undefined && args.commandId !== undefined && outerId !== args.commandId)
    throw invalid('/arguments/commandId', commandId, '内外层 commandId 不一致，请只传一个。');

  const nested = Object.hasOwn(args, 'arguments');
  if (!field && !nested) return args;
  const hint = method === 'artifacts.read' ? '只保留一层 params.asset，mode 放在 params 内，target 与 params 同级。'
    : method === 'assignments.read' ? '本地单号放在 params.assignmentId，target 与 params 同级，勿重复传地址。'
      : '内置工具用 {name,params,target?,expectedVersion?}，不要混用或嵌套 arguments。';
  if ((method !== 'artifacts.read' && method !== 'assignments.read') || (field && nested))
    throw invalid(nested ? '/arguments/arguments' : '/arguments', commandId, hint);

  // Accept only {target, arguments:{params}} at one of the two levels.
  const wrapper = nested ? args : flat;
  const inner = nested ? args.arguments : args;
  const prefix = nested ? '/arguments' : '';
  const extra = Object.keys(wrapper).find(key => key !== 'target' && key !== 'arguments');
  if (extra !== undefined) throw invalid(prefix + '/' + escape(extra), commandId, hint);
  if (!object(inner)) throw invalid(prefix + '/arguments', commandId, hint);
  const unexpected = Object.keys(inner).find(key => key !== 'params');
  if (unexpected !== undefined) throw invalid(prefix + '/arguments/' + escape(unexpected), commandId, hint);
  if (!Object.hasOwn(inner, 'params')) throw invalid(prefix + '/arguments/params', commandId, hint);
  return { ...(Object.hasOwn(wrapper, 'target') && { target: wrapper.target }), params: inner.params };
}

// The session token already proves the caller, so an omitted target means the caller's own world, instance or role.
// Role-addressed methods default to the caller only where a role acts for itself; reading another role keeps target required.
function targetDefault(method: string, ref: unknown): TargetDefault | undefined {
  return targetDefaultKind(method, ref);
}

export function toolDescription(method: string, fallback: string) {
  return descriptions[method] ?? fallback;
}

const descriptions: Record<string, string> = {
  'agents.bindings': '查当前任命用 params.view="agents"，省略 scope。provenance 表示继承或显式任命。指定范围时顶层是该范围配置，有 effective 则按它判断实际绑定。改任用同范围的版本。',
  'assignments.delegate': '顶级派单省略 requireReview，交货唤醒。to 填 roleId，省略则按 baseRoleId（默认 defaultHelperRoleId）建临时岗并代领。' +
    '子单用 parentAssignmentId 继承目录，可选 parentVersion 锁版本、requireReview:true 先验子单。收单看 reasonCode、reason、retryAtMs，勿重派。',
  'assignments.claim': '领单用 params.assignmentId 和 expectedVersion（取 assignments_read 的 version）。单号取派单信 causeId。已领取或返工不重领。',
  'assignments.putTodo': '派单岗验收须传顶层 expectedVersion=0 和非空 params.acceptance。核对 assignments_read 的最新交付，用 accept: 加 lastDelivery.deliveryId 作 todoId，status 填 accepted。普通待办新建用 0，更新用待办版本。',
  'assignments.read': '本地读单用 params.assignmentId（来信 causeId），可省 target。lastDelivery.review 仅表本单验收，dependencyReview 为关联凭据，sourceReviews 为附件来源凭据，附件下标从 0 起。交货来信唤醒。',
  'wakeups.wait': '登记后结束本轮。condition 填 assignmentId 和 kind（delivery 等交付，acceptance 等验收，可指定 deliveryId）。可选 afterCommitSequence，等返工填退回回执的 commitSequence。',
  'assignments.returnForRework': '原单退回，传 assignmentId 和 body。省略 messageId 自动生成新信，不复用来信号。',
  'artifacts.register': '登记文件用 params.assignmentId 和 executionFile（location 和 SHA256 digest）。位置相对已登记的根且须在任务目录内。将返回的完整引用填入 assignments_deliver 的 attachments，artifacts 留给工作树版本。',
  'artifacts.read': '读附件用 params.asset 传 assignments_read 的完整 attachments[i]，加 params.mode="path" 可同时取校验和只读副本。整份看 verification.matchesAsset，range 仅本段。独立复算直接读 readOnlyCopy.path，勿手抄 Base64。offset、length 分段，fullResult=true 取原始字节。工作树用 params.ref。',
  'assignments.deliver': '本地交货 params 传 assignmentId（派单信 causeId）、messageId、body、artifacts（无工作树成果填 []）。文件完整引用放 attachments。上交子单附件须先验收子单，失败勿删附件交文字。original 仅跨世界。',
  'conversation.read': 'target 填岗位地址 {deviceId,instanceId,worldId,roleId}，按会话查信传 params.conversationId。派单读 assignments_list，轮次读 conversation_read_rounds。',
  'assignments.dispatch': '派单，交货来信唤醒，勿轮询。新建临时岗并代领用 assignments_delegate。当前世界 params 示例 ' +
    '{"offeredTo":{"deviceId":"设备ID","instanceId":"实例ID","worldId":"世界ID","roleId":"目标岗位ID"},' +
    '"workspace":{"ownerDeviceId":"设备ID","rootId":"已登记的根","relativePath":"."},"messageId":"新消息号","body":"核对需求"}。' +
    '本世界定向派单可省略 conversationId，公开招领和跨世界须指定。回执 result.assignment.assignmentId 用于领单和向原单交货。' +
    '目录相对已授权根，勿猜路径。目录预检失败未派单。已收单但暂不能开工看 reasonCode、reason 和可选 retryAtMs，勿重派。',
  'conversation.send': 'target 可不填。问一个本地岗位并等回复加 ask:true。回复岗位来信只填 messageId、body 和 replyToMessageId（原信的 messageId），收件人和因果由引擎确定。给单个岗位发信的 params 示例 ' +
    '{"recipients":[{"deviceId":"设备ID","instanceId":"实例ID","worldId":"世界ID","roleId":"目标岗位ID"}],"messageId":"新消息号","body":"已接手"}。' +
    '本世界岗位间传话可省略 conversationId，引擎按发件人和收件人定会话，实际号在 result.conversationId。给老板的话直接写在这一轮的回复里，不要用这个工具。给其他岗位（含叫醒你的岗位）传结果也用这个工具。本轮回复只进你和老板的对话。群聊发言用 kind="post"、conversationId、messageId、body，可用 mentions 点名。其他形式见跨世界发信、盲评回复和揭示的参数分支。',
  'organization.spawnWorker': '只是要人做一件事，用 assignments_delegate 一步建人加派单。target 可不填。临时岗按创建时的任命、执行机、目录和范围开工，之后独立运行，同世界任何岗位都能管它。params 示例 {"baseRoleId":"底板岗位ID","displayName":"验收员"}。' +
    '默认继承调用岗位的 Agent。要另选已登记的 Agent，params 同时填 deviceId、instanceId 和 selection:{accountRef:"已登记的引用"}。返回 result.role 作为派单的 offeredTo。',
  'organization.create': 'target 用当前世界的地址（deviceId、instanceId、worldId），expectedVersion 填 0。' +
    '建节点的 params 示例 {"kind":"node","id":"lab","displayName":"实验室","carriesBudget":false,"carriesCredentials":false,"executionScope":{"scope":"world","worldId":"世界ID"}}。' +
    '普通节点沿用世界范围。只有承载预算或凭据的节点才能作为 node 执行范围，scopeId 填该节点 id。' +
    '建岗用 kind="role"、独立 id 和 displayName，归属实验室传 nodeId="lab"，沿用其 executionScope。orgId 只填真实组织 ID，独立节点省略。新岗位默认继承调用岗位的 Agent，创建时可传 selection:{accountRef:"已登记的引用"}。',
  'organization.update': 'target 用当前世界的地址，expectedVersion 填 subject 当前版本（刚建好是 1）。' +
    '节点目录示例 params={subject:{kind:"node",id:"lab"},changes:{roots:{preferredRoot:W,roots:[{kind:"folder",workspace:W}]}}}，' +
    'W={ownerDeviceId:"设备ID",rootId:"已登记的根",relativePath:"."}。设置世界的办公室用 changes.office=W。' +
    '在节点上设置 changes.relations，例如 [{relationId:"role-a-to-b",kind:"link",from:{kind:"role",id:"role-a"},to:{kind:"role",id:"role-b"},responsibility:"交接需求"}]。' +
    '关系只是具名链接，不决定谁能管谁或谁收信。传该对象的完整关系列表。要恢复历史版本，传 subject 和 restoreVersion。',
  'occupancy.replace': '在岗换账号或实例。target 填岗位地址，params 填 occupancyGeneration、selection 和布尔开关 carryContext（true 带前任原文材料交接；false 先请原 Agent 在原会话写交接摘要，只把摘要交给新 Agent）。carryContext 为 false 时立即返回交接号 actionId，用 occupancy.status 查进度和结果；要清空上下文请用 occupancy_reset。',
  'occupancy.reset': '清空当前岗位的会话上下文，为在岗 Agent 新开会话并保留岗位信箱与记忆。target 填岗位地址，params 填 occupancyGeneration。',
  'occupancy.selectAgent': '给岗位选 Agent。用 agents.list（view=agents）取 catalog 里的 driverId 和 execution，用 agents.bindings（view=agents）取岗位的 scope、bindingVersion 和 occupancyGeneration。' +
    'target 填岗位地址，expectedVersion 填 bindingVersion，params 填 agent、scope、occupancyGeneration 和可选的 model、reasoningEffort。' +
    '在岗只换同一登录同一执行机上的模型或思考力度时，不传 carryContext，直接沿用原会话生效；在岗换 Agent 或跨账号/跨执行机交接须传布尔值 carryContext：true（带前任原文材料交接）或 false（先请原 Agent 在原会话写交接摘要，只把摘要交给新 Agent）。' +
    'carryContext 为 false 时立即返回 actionId 即交接号，用 occupancy.status 带 params.handoffId 查进度和结果；写不成时会给出原因（不会自动改走带原文或清空），可改传 carryContext: true，或换完后另调 occupancy_reset 清空上下文。',
  'occupancy.close': '收回临时岗前用 assignments_list 核对在途单和待验交付。target 填它的岗位地址（assignments_delegate 回执里的 result.worker，或 organization_spawn_worker 回执里的 result.role），' +
    'params 填 {}，不用填 expectedVersion，引擎按它现在的状态收回。收回后它退出所在的群，再给它发信会被退回；对话和做过的事都留档。' +
    '结束常驻岗位当前的工位才用 params {"kind":"placement","occupancyGeneration":当前代数}，并填 expectedVersion。',
  'organization.archive': '归档组织（org）、节点（node）或岗位（role），历史保留。归档组织或节点会同时归档全部下级节点和岗位。target 用当前世界的地址，params 示例 {"subject":{"kind":"role","id":"岗位ID"}}，' +
    'expectedVersion 填 subject 当前版本。归档还没收回的临时岗就是收回它，和 occupancy_close 一样。',
  'inbox.ask': '需要老板拿主意、做选择或拍板的唯一提问方式（用提问卡，不用厂商自带提问框）。target 可不填（默认填当前岗位自己的地址 {deviceId,instanceId,worldId,roleId}）。' +
    'params 必填：itemId（卡片唯一ID）、messageId（卡片来源唯一ID，问老板不另发信，本轮结束后放出）、conversationId（问老板填 "owner/<你的roleId>"，如 "owner/raw"，或填你已加入的群聊会话ID）、' +
    'body（写清背景和问题）、recipient（问老板填同世界的 {"deviceId","instanceId","worldId","kind":"owner","subjectId":"owner"}）。' +
    '可选填 options（字符串数组，每项不能为空，把清晰选项列出来；老板也可自定义回复）和 requestKind（默认 "question" 普通提问；"decision" 为老板拍板，此时 recipient.kind 必须为 "owner"）。' +
    '老板通过 inbox.reply 答复后，回信会回到原 conversationId（causeKind="message"、causeId 为原 messageId）并自动叫醒提问岗位。',
  'inbox.reply': 'Answer a question addressed to you (kind="answer"), or give an invited opinion (kind="opinion").',
  'conversation.deliveryStatus': 'target 填收件岗位的完整地址；发件岗也可用自己的地址查已处理的信，mailState=processed 时 deliveries 为空。params 按发信命令号 {"commandId":"命令号"} 或会话 {"conversationId":"会话号"} 查；' +
    '跨世界按原号查用 {"source":{"deviceId":"发端设备ID","instanceId":"发端实例ID","worldId":"发端世界ID"},"sourceGeneration":1,"commandId":"原命令号"}。' +
    'messages 只列还在途的逐岗投递，state="queued" 时若收件岗位暂时不能开工，会同带 reasonCode、reason（已知重试时间时另带 retryAtMs）。processed 每封办完的信列一次，只有 messageId、conversationId 和 completedPosition。' +
    'corrections 列更正和被更正的原动作，信删了也能查到。peerDeliveries 是跨世界投递，state="processed" 时带收端的 completedPosition，不再列逐岗 roles。' +
    '看不到或没查到的信不出现在结果里。',
};

function stripPermissionMode(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripPermissionMode);
  if (!object(schema)) return schema;
  const next: Fields = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && object(value)) {
      const props: Fields = {};
      for (const [prop, sub] of Object.entries(value)) {
        if (prop === 'permissionMode') continue;
        props[prop] = stripPermissionMode(sub);
      }
      next[key] = props;
    } else {
      next[key] = stripPermissionMode(value);
    }
  }
  return next;
}

function roleInput(method: string, branch: Schema, get: Get, file: string): { schema: Schema; target?: TargetDefault } {
  if (method === 'organization.create') {
    branch = (branch.oneOf as Schema[]).find(option => option.properties!.target.$ref === '#/definitions/WorldAddress')!;
  }
  const { method: _method, ...fields } = branch.properties!;
  const keepVersion = versionedMethods.has(method);
  // Retain method-level constraints as well as the target/params definitions.
  // Operation annotations (especially x-result) describe the catalog, not inputs.
  const constraints = Object.fromEntries(Object.entries(branch).filter(([key, val]) =>
    !['properties', 'required', 'description'].includes(key) &&
    !key.startsWith('x-') &&
    (keepVersion || !isExpectedVersionBan(key, val))));
  const target = targetDefault(method, (fields.target as Schema | undefined)?.$ref);
  const { target: _selfTarget, ...otherFields } = fields;
  const visibleFields = target === 'role' ? otherFields : fields;
  const input: Schema = {
    ...constraints,
    type: 'object',
    additionalProperties: false,
    required: [...new Set([...(target ? [] : ['target']), 'params', ...(branch.required ?? []),
      ...(method === 'assignments.claim' ? ['expectedVersion'] : [])])],
    properties: { commandId: headerFields.commandId, ...(keepVersion && { expectedVersion: headerFields.expectedVersion }), ...visibleFields },
  };
  const schema = inline(input, file, get, method === 'inbox.reply'
    ? root => {
        const params = root.properties!.params;
        params.oneOf = params.oneOf.filter((option: Schema) =>
          option.properties!.kind.enum.some((kind: string) => kind === 'answer' || kind === 'opinion'));
      }
    : undefined);
  // The desktop projections are owner-only and are not session tool variants.
  if (method === 'agents.bindings') schema.properties!.params.properties.view.enum = ['agents'];
  if (method === 'assignments.list') delete schema.properties!.params.properties.latestOnly;
  if (method === 'organization.listWorkers') {
    delete schema.properties!.params.properties.activeOnly;
    delete schema.properties!.params.properties.includeRoleIds;
  }
  // The short delegate description covers the same fields in the RAW upfront
  // list. Remove duplicate prose only, leaving validation constraints intact.
  if (method === 'assignments.delegate') {
    for (const field of Object.values<Schema>(schema.properties!.params.properties)) delete field.description;
  }
  if (method === 'assignments.putTodo') {
    const params = schema.properties!.params;
    delete params.description;
    params.properties.acceptance.description = 'todoId 以 accept: 开头时必填，写核验依据。';
  }
  if (method === 'assignments.deliver') {
    for (const variant of (schema.properties!.params.oneOf ?? []) as Schema[]) {
      if (variant.properties?.stateVersion)
        variant.description = '本地交货版本取 assignments_read。顶层 expectedVersion 取 version，params.stateVersion 只取 state.version，params.claimVersion 取 claim.claimVersion。无 state 时省略 stateVersion。';
    }
  }
  if (method === 'assignments.returnForRework') {
    const params = schema.properties!.params;
    params.required = params.required.filter((key: string) => key !== 'messageId');
  }
  return { schema, ...(target && { target }) };
}

function deref(get: Get, schema: Schema): Schema {
  let current = schema;
  while (typeof current.$ref === 'string') current = get(current.$ref).schema as Schema;
  return current;
}

function branchShape(get: Get, schema: Schema, value: Fields): { tagged: boolean; known: number; missing: number } {
  schema = deref(get, schema);
  const variants = (schema.oneOf ?? schema.anyOf) as Schema[] | undefined;
  if (variants && !schema.properties) return variants.map(s => branchShape(get, s, value)).sort(compareShape)[0]!;
  const required: string[] = schema.required ?? [];
  const keys = new Set([...Object.keys(schema.properties ?? {}), ...required]);
  const kind = schema.properties?.kind ? deref(get, schema.properties.kind) : undefined;
  const scope = schema.properties?.scope ? deref(get, schema.properties.scope) : undefined;
  return { tagged: Boolean(kind?.enum?.includes(value.kind) ||
      (value.kind !== undefined && kind?.const === value.kind) ||
      (value.scope !== undefined && scope?.const === value.scope)),
    known: [...keys].filter(key => Object.hasOwn(value, key)).length,
    missing: required.filter(key => !Object.hasOwn(value, key)).length };
}
function compareShape(a: ReturnType<typeof branchShape>, b: ReturnType<typeof branchShape>) {
  return Number(b.tagged) - Number(a.tagged) || b.known - a.known || a.missing - b.missing;
}

function describeShapes(get: Get, schema: Schema): string[] {
  schema = deref(get, schema);
  const variants = (schema.oneOf ?? schema.anyOf) as Schema[] | undefined;
  if (variants && !schema.properties) return variants.flatMap(s => describeShapes(get, s));
  return [(schema.required ?? Object.keys(schema.properties ?? {})).join(', ')];
}

// AJV determines acceptance. Only on rejection, inspect the failing subschema and
// diagnose the variant identified by the caller's tag or supplied fields.
function diagnose(get: Get, ref: string, schema: Schema, value: unknown, issues: Issue[]): ReturnType<typeof fieldIssue> {
  schema = deref(get, schema);
  if (schema.type === 'object' && !object(value)) return { path: '', hint: 'must be object' };
  const last = issues.at(-1)!;
  if (!issues.some(e => ['oneOf', 'anyOf', 'not'].includes(e.keyword))) return fieldIssue(issues[0]!);
  function inspect(child: Schema, pointer: string, data: unknown, prefix = '') {
    const id = child.$ref ?? ref + pointer;
    const check = get(id);
    if (check(data)) return;
    const trouble = diagnose(get, id, check.schema as Schema, data, check.errors!);
    return { ...trouble, path: prefix + trouble.path };
  }
  const piece = last.instancePath.split('/')[1];
  if (piece !== undefined) {
    const key = unescape(piece);
    if (object(value) && schema.properties?.[key]) {
      const trouble = inspect(schema.properties[key], '/properties/' + piece, value[key], '/' + piece);
      if (trouble) return trouble;
    }
    if (Array.isArray(value) && schema.items) {
      const trouble = inspect(schema.items as Schema, '/items', value[Number(key)], '/' + piece);
      if (trouble) return trouble;
    }
  }
  if (object(value)) {
    const variants = schema[last.keyword] as Schema[] | undefined;
    if (['oneOf', 'anyOf'].includes(last.keyword) && Array.isArray(variants)) {
      const tags = variants.flatMap(s => {
        const kind = deref(get, s).properties?.kind;
        return kind ? (deref(get, kind).enum ?? []) : [];
      });
      if (tags.length && Object.hasOwn(value, 'kind') && !tags.includes(value.kind))
        return { path: '/kind', hint: 'Allowed kind values: ' + tags.join(', ') };
      if (variants.every(s => { const d = deref(get, s); return Object.keys(d).length === 1 && d.required; })) {
        const groups = variants.map(s => deref(get, s).required!.join(' + '));
        return { path: '', hint: (last.keyword === 'oneOf' ? 'Provide exactly one of: ' : 'Provide at least one of: ') + groups.join(', ') };
      }
      const ranked = variants.map((s, index) => ({ s, index, ...branchShape(get, s, value) })).sort(compareShape);
      const best = ranked[0]!;
      const closest = best.tagged || best.known > 0 ? ranked.filter(candidate => compareShape(candidate, best) === 0) : ranked;
      const errors = closest.map(({ s, index }) => inspect(s, '/' + last.keyword + '/' + index, value));
      const first = errors[0];
      if (first && errors.every(error => error?.path === first.path && error.hint === first.hint)) return first;
      // With no distinguishing field, report the alternatives instead of guessing a missing field.
      const shapes = closest.flatMap(({ s }) => describeShapes(get, s)).filter(Boolean);
      return { path: '', hint: 'Choose one input shape' + (shapes.length ? ': ' + shapes.join(' or ') : '') };
    }
    if (last.keyword === 'not' && schema.not) {
      const notSchema = deref(get, schema.not);
      const banned = (notSchema.anyOf ?? [notSchema]) as Schema[];
      const keys = banned.map(s => deref(get, s)).find(s => s.required?.every((k: string) => Object.hasOwn(value, k)))?.required;
      if (keys?.length === 1) return { path: '/' + escape(keys[0]!), hint: 'Omit ' + keys[0] + ' for this input' };
    }
  }
  for (const [i, clause] of (schema.allOf ?? []).entries()) {
    const trouble = inspect(clause, '/allOf/' + i, value);
    if (trouble) return trouble;
  }
  if (schema.if) {
    const side = get(ref + '/if')(value) ? 'then' : 'else';
    if (schema[side]) {
      const trouble = inspect(schema[side], '/' + side, value);
      if (trouble) return trouble;
    }
  }
  return fieldIssue(issues[0]!);
}

export type MethodBranch = Schema & {
  properties: { method: { const: string } };
};
const cached = new WeakMap<MethodBranch, ReturnType<typeof buildTool>>();
interface SessionTool {
  inputSchema: Record<string, unknown>;
  description: string;
  target?: TargetDefault;
  check(command: WireCommandEnvelope): void;
}
function buildTool(branch: MethodBranch, get: Get, file: string, fallback: string): SessionTool {
  const method = branch.properties.method.const;
  const { schema: inputSchema, target } = roleInput(method, branch, get, file);
  const id = method + '.json';
  let validator: ReturnType<typeof createValidators> | undefined;
  return { inputSchema, description: toolDescription(method, fallback), ...(target && { target }), check(command: WireCommandEnvelope) {
    // Validate selfTarget RoleAddress separately before stripping target for the standalone schema check.
    const { protocolMajor: _major, method: _method, ...rest } = command;
    let input: Record<string, unknown> = rest;
    if (target === 'role') {
      if (!roleTarget(command.target)) {
        const issue = fieldIssue(roleTarget.errors![0]!);
        reject(command, { path: '/target' + issue.path, hint: issue.hint });
      }
      const { target: _target, ...withoutTarget } = rest;
      input = withoutTarget;
    }
    const validate = validator ??= createValidators(id, [{ ...inputSchema, $id: id }]);
    const check = validate('#');
    if (!check(input)) reject(command, diagnose(validate, '#', inputSchema, input, check.errors!));
  } };
}
export function sessionTool(branch: MethodBranch, get: Get, file: string, fallback: string): SessionTool {
  let tool = cached.get(branch);
  if (!tool) {
    tool = buildTool(branch, get, file, fallback);
    cached.set(branch, tool);
  }
  return tool;
}

// Search aliases live in the host only. They never enter the prompt or tool schema.
const searchAliases: Record<string, string> = {
  organization_read: '组织 组织架构 岗位 成员 查询',
  organization_create: '创建组织 新增岗位',
  organization_update: '修改组织 修改岗位',
  assignments_delegate: '派单 派活 委派 转派',
  assignments_list: '任务列表 查单',
  assignments_put_todo: '验收 结单 签收 accept acceptance approve 待办',
  artifacts_register: '附件 登记 文件',
  conversation_read: '会话 对话 消息 读取',
  conversation_send: '发信 发消息',
  agents_list: '模型 权限 账号',
};

const GENERIC_SEARCH_TERMS = new Set(['tool', 'tools', '工具']);

function buildSearchTerms(query: string): { terms: string[]; bonusTerms: string[]; normalized: string } {
  const normalized = query.trim().toLowerCase();
  const coreTerms = new Set<string>();
  const bonusTerms = new Set<string>();
  const singleCjk = new Set<string>();

  for (const part of normalized.split(/[\s/,，。、!！?？:：;；"'()（）【】[\]]+/).filter(Boolean)) {
    for (const rawWord of part.match(/[a-z0-9_.]+/g) ?? []) {
      const word = rawWord.replace(/^[_.]+|[_.]+$/g, '');
      if (!word) continue;
      if (GENERIC_SEARCH_TERMS.has(word)) bonusTerms.add(word);
      else coreTerms.add(word);
    }
    for (const cjk of part.match(/[\u4e00-\u9fff]+/g) ?? []) {
      if (cjk.includes('工具')) bonusTerms.add('工具');
      for (const run of cjk.split('工具').filter(Boolean)) {
        if (run.length === 1) singleCjk.add(run);
        else for (let i = 0; i < run.length - 1; i++) coreTerms.add(run.slice(i, i + 2));
      }
    }
  }

  const terms = coreTerms.size > 0
    ? [...coreTerms]
    : singleCjk.size > 0
      ? [...singleCjk]
      : [...bonusTerms];
  return { terms, bonusTerms: [...bonusTerms], normalized };
}

// Skip fuzzy description matches only for an explicit list of known
// built-ins. A mixed query must still search the live plugin catalog.
export function exactBuiltins<T>(query: string, index: ReadonlyMap<string, T>): T[] | undefined {
  const hits: T[] = [];
  for (const name of new Set(query.trim().split(/[\s,，、]+/))) {
    const tool = index.get(name);
    if (tool === undefined) return;
    hits.push(tool);
  }
  return hits;
}

export function rankTools<T extends { rawName: string; tool: { name: string; description: string } }>(
  entries: readonly T[], query: string,
) {
  const { terms, bonusTerms, normalized } = buildSearchTerms(query);
  const ranked = terms.length === 0
    ? []
    : entries
        .map(entry => {
          const mcpLower = entry.tool.name.toLowerCase();
          const rawLower = entry.rawName.toLowerCase();
          const nameHay = `${searchAliases[mcpLower] ?? ''} ${mcpLower} ${mcpLower.replaceAll('_', ' ')} ${rawLower} ${rawLower.replaceAll('.', ' ')}`;
          const fullHay = `${nameHay} ${entry.tool.description.toLowerCase()}`;
          let matchedCount = 0;
          let nameHits = 0;
          for (const term of terms) {
            if (!fullHay.includes(term)) continue;
            matchedCount++;
            if (nameHay.includes(term)) nameHits++;
          }
          if (matchedCount === 0) return undefined;
          let bonusHits = 0;
          for (const bonus of bonusTerms) {
            if (fullHay.includes(bonus)) bonusHits++;
          }
          const exactTier = mcpLower === normalized || rawLower === normalized ? 3
            : searchAliases[mcpLower]?.split(' ').includes(normalized) ? 2
            : mcpLower.startsWith(normalized) || rawLower.startsWith(normalized) ? 2
            : nameHay.includes(normalized) ? 1 : 0;
          const allMatched = matchedCount === terms.length ? 1 : 0;
          const coverage = matchedCount / terms.length;
          return { entry, exactTier, allMatched, coverage, nameHits, bonusHits };
        })
        .filter((item): item is NonNullable<typeof item> => item !== undefined)
        .sort((a, b) =>
          (b.exactTier - a.exactTier) ||
          (b.allMatched - a.allMatched) ||
          (b.coverage - a.coverage) ||
          (b.nameHits - a.nameHits) ||
          (b.bonusHits - a.bonusHits) ||
          a.entry.tool.name.localeCompare(b.entry.tool.name),
        );
  return ranked;
}
