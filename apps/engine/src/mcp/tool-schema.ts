import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { createValidators } from '@rawdesk/contracts/validation';
import { isWorkspaceTool, localFailure } from '@rawdesk/device-transport/local';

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
    if (path === '/expectedVersion') hint = '建业务或岗位时，expectedVersion 必须是 0。';
    if (path === '/params/kind') {
      const params = object(command.params) ? command.params : undefined;
      hint = params?.kind === 'node' && Object.hasOwn(params, 'selection')
        ? '只有 kind="role" 才允许传 selection，建业务（kind="node"）不要传 selection。'
        : 'kind 只能是 node 或 role，建业务用 node。';
    }
    if (path === '/params/displayName') hint = '用 displayName 填写业务或岗位的名称（非空字符串）。';
  }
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

// Clients receive standalone input schemas. Resolve each reference relative to its
// source document, retaining a local definition when an input is recursive.
function inline(input: Schema, file: string, get: Get): Schema {
  const definitions: Fields = {};
  const recursive = new Map<string, string>();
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
      if (name === undefined) return expanded;
      definitions[name] = expanded;
      return { $ref: '#/definitions/' + name };
    }
    return Object.fromEntries(Object.entries(schema).map(([key, val]) => [key, expand(val, source)]));
  }
  return { ...expand(input, file) as Schema, ...(recursive.size && { definitions }) };
}

// Loaded with the session instead of behind the vendor's tool search: the calls a role makes to hand work on.
export const upfrontTools = new Set(['assignments.delegate', 'assignments.deliver', 'conversation.send']);

// The session token already proves the caller, so an omitted target means the caller's own world, instance or role.
// Role-addressed methods default to the caller only where a role acts for itself; reading another role keeps target required.
export type TargetDefault = 'role' | 'world' | 'instance';
const selfTarget = (method: string) => /^(assignments|wakeups)\./.test(method) ||
  ['organization.spawnWorker', 'inbox.ask', 'inbox.requestMaterial', 'artifacts.register'].includes(method);
function targetDefault(method: string, ref: unknown): TargetDefault | undefined {
  if (typeof ref !== 'string') return undefined;
  if (ref.endsWith('#/definitions/WorldAddress')) return 'world';
  if (ref.endsWith('#/definitions/InstanceAddress')) return isWorkspaceTool(method) ? undefined : 'instance';
  if (ref.endsWith('#/definitions/RoleAddress') && selfTarget(method)) return 'role';
  return undefined;
}

const descriptions: Record<string, string> = {
  'assignments.delegate': '把一件事交给 Worker，一次调用完成：不填 to 就在你的业务里新建一个临时 Worker（名字取 task），派单并替它领好单；' +
    '它做完交货时会作为一封信叫醒你。params 示例 {"task":"查预设模板在哪调","prompt":"只读调查，交回模板文件位置和改法"}。' +
    '接着给同一个 Worker 派活，to 填上次返回的 worker.roleId；交给已有岗位，to 填它的 roleId 或预设岗位名（如 leader、pm）。' +
    'preset 是新建时用的预设岗位，默认 worker。不用填 target。' +
    '定向派给本世界岗位时，若对方暂时不能开工，单子仍会收下，回执会当场附带 reasonCode、reason（额度用完且知道时间时另带 retryAtMs）。',
  'assignments.deliver': '交货回原单。assignmentId 是叫醒你的那封派单信的 causeId；没有登记的成果 artifacts 填 []。不用填 target。',
  'assignments.dispatch': '只是把一件事交给人做，用 assignments_delegate 更省事。target 可不填。给当前世界的 PM 派活的 params 示例 ' +
    '{"offeredTo":{"deviceId":"设备ID","instanceId":"实例ID","worldId":"世界ID","roleId":"pm"},' +
    '"workspace":{"ownerDeviceId":"设备ID","rootId":"已登记的根","relativePath":"."},"messageId":"新消息号","body":"核对需求"}。' +
    '本世界定向派单可省略 conversationId，引擎按岗位确定专属会话。给其他岗位（含叫醒你的岗位）传结果用 conversation_send，群里发言用 kind="post"。本轮回复只进你和老板的对话。回执的 result.assignment.assignmentId 用于领单和交货，交货回到原单。公开招领和跨世界派单仍须指定会话。' +
    '定向派给本世界岗位时，若对方暂时不能开工，单子仍会收下，回执会当场附带 reasonCode、reason（额度用完且知道时间时另带 retryAtMs）。',
  'conversation.send': 'target 可不填。给单个岗位发信的 params 示例 ' +
    '{"recipients":[{"deviceId":"设备ID","instanceId":"实例ID","worldId":"世界ID","roleId":"pm"}],"messageId":"新消息号","body":"已接手"}。' +
    '本世界岗位间传话可省略 conversationId，引擎按发件人和收件人定会话，实际号在 result.conversationId。给老板的话直接写在这一轮的回复里，不要用这个工具。给其他岗位（含叫醒你的岗位）传结果也用这个工具。本轮回复只进你和老板的对话。群聊发言用 kind="post"、conversationId、messageId、body，可用 mentions 点名。其他形式见跨世界发信、盲评回复和揭示的参数分支。',
  'organization.spawnWorker': '只是要人做一件事，用 assignments_delegate 一步建人加派单。target 可不填。临时岗按创建时的任命、执行机、目录和范围开工，之后独立运行，同世界任何岗位都能管它。params 示例 {"presetRoleKey":"worker","displayName":"验收员"}。' +
    '默认继承调用岗位的 Agent。要另选已登记的 Agent，params 同时填 deviceId、instanceId 和 selection:{accountRef:"已登记的引用"}。返回 result.role 作为派单的 offeredTo。',
  'organization.create': 'target 用当前世界的地址（deviceId、instanceId、worldId），expectedVersion 填 0。' +
    '建业务的 params 示例 {"kind":"node","id":"lab","displayName":"Skill实验室","executionScope":{"scope":"node","worldId":"世界ID","scopeId":"lab"}}。' +
    '新建节点时 id 与 executionScope.scopeId 填同一值。' +
    '建 Leader、PM、Worker 时沿用这个 executionScope，每次改用 kind="role"、独立 id 和 displayName。新岗位默认继承调用岗位的 Agent，创建时可传 selection:{accountRef:"已登记的引用"}。',
  'organization.update': 'target 用当前世界的地址，expectedVersion 填 subject 当前版本（刚建好是 1）。' +
    '业务目录示例 params={subject:{kind:"node",id:"lab"},changes:{roots:{preferredRoot:W,roots:[{kind:"folder",workspace:W}]}}}，' +
    'W={ownerDeviceId:"设备ID",rootId:"已登记的根",relativePath:"."}。设置世界的办公室用 changes.office=W。' +
    '在业务上设置 changes.relations，例如 [{relationId:"leader-pm",kind:"link",from:{kind:"role",id:"leader"},to:{kind:"role",id:"pm"},responsibility:"交接需求"}]。' +
    '关系只是具名链接，不决定谁能管谁或谁收信。传该对象的完整关系列表。要恢复历史版本，传 subject 和 restoreVersion。',
  'occupancy.selectAgent': '给岗位选 Agent。用 agents.list（view=agents）取 catalog 里的 driverId 和 execution，用 agents.bindings（view=agents）取岗位的 scope、bindingVersion 和 occupancyGeneration。' +
    'target 填岗位地址，expectedVersion 填 bindingVersion，params 填 agent、scope、occupancyGeneration 和可选的 model。在岗换人须选 mode：carry（带原文材料）、summary（先请原 Agent 在原会话写交接摘要，只把摘要交给新 Agent）或 clear（清上下文）。' +
    'summary 立即返回 actionId 即交接号，用 occupancy.status 带 params.handoffId 查进度和结果；写不成时会给出原因，可改选 carry 或 clear。',
  'occupancy.close': '收回你派出的临时 Worker：它交了货、不再需要时调用。target 填它的岗位地址（assignments_delegate 回执里的 result.worker，或 organization_spawn_worker 回执里的 result.role），' +
    'params 填 {}，不用填 expectedVersion，引擎按它现在的状态收回。收回后它退出所在的群，再给它发信会被退回；对话和做过的事都留档。' +
    '结束常驻岗位当前的工位才用 params {"kind":"placement","occupancyGeneration":当前代数}，并填 expectedVersion。',
  'organization.archive': '归档业务或岗位，历史保留。target 用当前世界的地址，params 示例 {"subject":{"kind":"role","id":"岗位ID"}}，' +
    'expectedVersion 填 subject 当前版本。归档还没收回的临时 Worker 就是收回它，和 occupancy_close 一样。',
  'inbox.reply': 'Answer a question addressed to you (kind="answer"), or give an invited opinion (kind="opinion").',
  'conversation.deliveryStatus': 'target 填收件岗位的完整地址。params 按发信命令号 {"commandId":"命令号"} 或会话 {"conversationId":"会话号"} 查；' +
    '跨世界按原号查用 {"source":{"deviceId":"发端设备ID","instanceId":"发端实例ID","worldId":"发端世界ID"},"sourceGeneration":1,"commandId":"原命令号"}。' +
    'messages 只列还在途的逐岗投递，state="queued" 时若收件岗位暂时不能开工，会同带 reasonCode、reason（额度用完且知道时间时另带 retryAtMs）。processed 每封办完的信列一次，只有 messageId、conversationId 和 completedPosition。' +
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

function rolePermissionModeLocation(command: WireCommandEnvelope): string | undefined {
  const params = object(command.params) ? command.params : undefined;
  if (!params) return;
  if (command.method === 'occupancy.selectAgent' && params.permissionMode !== undefined) return 'params.permissionMode';
  if (['occupancy.replace', 'occupancy.start', 'organization.create', 'organization.spawnWorker'].includes(command.method) &&
      object(params.selection) && params.selection.permissionMode !== undefined) return 'params.selection.permissionMode';
}

function roleInput(method: string, branch: Schema, get: Get, file: string): { schema: Schema; target?: TargetDefault } {
  if (method === 'organization.create') {
    branch = (branch.oneOf as Schema[]).find(option => option.properties!.target.$ref === '#/definitions/WorldAddress')!;
  }
  const { method: _method, ...fields } = branch.properties!;
  // Retain method-level constraints as well as the target/params definitions.
  // Operation annotations (especially x-result) describe the catalog, not inputs.
  const constraints = Object.fromEntries(Object.entries(branch).filter(([key]) =>
    !['properties', 'required', 'description'].includes(key) && !key.startsWith('x-')));
  const target = targetDefault(method, (fields.target as Schema | undefined)?.$ref);
  const schema = stripPermissionMode(inline({ ...constraints, type: 'object', additionalProperties: false,
    required: [...(target ? [] : ['target']), 'params', ...(branch.required ?? [])],
    properties: { commandId: headerFields.commandId, expectedVersion: headerFields.expectedVersion, ...fields },
  }, file, get)) as Schema;
  if (method === 'inbox.reply') {
    const params = schema.properties!.params;
    params.oneOf = params.oneOf.filter((option: Schema) =>
      option.properties!.kind.enum.some((kind: string) => kind === 'answer' || kind === 'opinion'));
  }
  return { schema, ...(target && { target }) };
}

function branchShape(schema: Schema, value: Fields): { tagged: boolean; known: number; missing: number } {
  const variants = (schema.oneOf ?? schema.anyOf) as Schema[] | undefined;
  if (variants && !schema.properties) return variants.map(s => branchShape(s, value)).sort(compareShape)[0]!;
  const required: string[] = schema.required ?? [];
  const keys = new Set([...Object.keys(schema.properties ?? {}), ...required]);
  return { tagged: Boolean(schema.properties?.kind?.enum?.includes(value.kind) ||
      (value.kind !== undefined && schema.properties?.kind?.const === value.kind) ||
      (value.scope !== undefined && schema.properties?.scope?.const === value.scope)),
    known: [...keys].filter(key => Object.hasOwn(value, key)).length,
    missing: required.filter(key => !Object.hasOwn(value, key)).length };
}
function compareShape(a: ReturnType<typeof branchShape>, b: ReturnType<typeof branchShape>) {
  return Number(b.tagged) - Number(a.tagged) || b.known - a.known || a.missing - b.missing;
}

function describeShapes(schema: Schema): string[] {
  const variants = (schema.oneOf ?? schema.anyOf) as Schema[] | undefined;
  if (variants && !schema.properties) return variants.flatMap(describeShapes);
  return [(schema.required ?? Object.keys(schema.properties ?? {})).join(', ')];
}

// AJV determines acceptance. Only on rejection, inspect the failing subschema and
// diagnose the variant identified by the caller's tag or supplied fields.
function diagnose(get: Get, ref: string, schema: Schema, value: unknown, issues: Issue[]): ReturnType<typeof fieldIssue> {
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
      const tags = variants.flatMap(s => s.properties?.kind?.enum ?? []);
      if (tags.length && Object.hasOwn(value, 'kind') && !tags.includes(value.kind))
        return { path: '/kind', hint: 'Allowed kind values: ' + tags.join(', ') };
      if (variants.every(s => Object.keys(s).length === 1 && s.required)) {
        const groups = variants.map(s => s.required!.join(' + '));
        return { path: '', hint: (last.keyword === 'oneOf' ? 'Provide exactly one of: ' : 'Provide at least one of: ') + groups.join(', ') };
      }
      const ranked = variants.map((s, index) => ({ s, index, ...branchShape(s, value) })).sort(compareShape);
      const best = ranked[0]!;
      const closest = best.tagged || best.known > 0 ? ranked.filter(candidate => compareShape(candidate, best) === 0) : ranked;
      const errors = closest.map(({ s, index }) => inspect(s, '/' + last.keyword + '/' + index, value));
      const first = errors[0];
      if (first && errors.every(error => error?.path === first.path && error.hint === first.hint)) return first;
      // With no distinguishing field, report the alternatives instead of guessing a missing field.
      const shapes = closest.flatMap(({ s }) => describeShapes(s)).filter(Boolean);
      return { path: '', hint: 'Choose one input shape' + (shapes.length ? ': ' + shapes.join(' or ') : '') };
    }
    if (last.keyword === 'not' && schema.not) {
      const banned = (schema.not.anyOf ?? [schema.not]) as Schema[];
      const keys = banned.find(s => s.required?.every((k: string) => Object.hasOwn(value, k)))?.required;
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
  const validate = createValidators(id, [{ ...inputSchema, $id: id }]);
  const check = validate('#');
  return { inputSchema, description: descriptions[method] ?? fallback, ...(target && { target }), check(command: WireCommandEnvelope) {
    const denied = rolePermissionModeLocation(command);
    if (denied) {
      const { error } = localFailure('ACCESS_DENIED', command.commandId);
      throw { error: { ...error, location: denied } };
    }
    const { protocolMajor: _major, method: _method, ...input } = command;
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
