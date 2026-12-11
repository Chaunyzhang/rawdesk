import { canonicalJson } from '@rawdesk/contracts/base';
import type { NotificationEvents } from '@rawdesk/contracts/collaboration';
import { sameSettingsTarget, type BudgetLimitEdit, type CredentialSetting, type IrreversibleRule, type ScopeGrant, type SettingsChange } from '@rawdesk/contracts/owner';

export function settingsName(value: unknown): string {
  if (!(typeof value === 'string' && value.length > 0)) throw new Error('INVALID_ARGUMENT');
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\b(dev-)?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, (_, dev) => dev ? '开发实例' : '所选项目');
}

export function desktopEnrollmentPrompt(instance: string) {
  const label = settingsName(instance);
  const subject = instance.startsWith('dev-') && label !== '开发实例' ? '开发实例' : '实例';
  return '为' + subject + '「' + label + '」登记预算凭据\n持有它的程序可以直接修改这个实例的预算。凭据授权和不可逆操作仍需本人确认。';
}

// This function and its two contract helpers are embedded in both native signers.
// Only strings cross the boundary. Each signer hashes the actual details itself.
export function settingsReview(raw: string, details: string, detailsHash: string): string {
  function check(ok: unknown, code = 'INVALID_ARGUMENT'): asserts ok {
    if (!ok) throw new Error(code);
  }
  function fields(value: unknown, required: string[], optional: string[] = []) {
    check(value && typeof value === 'object' && !Array.isArray(value));
    check(required.every(key => Object.hasOwn(value, key)) &&
      Object.keys(value).every(key => required.includes(key) || optional.includes(key)));
  }
  const name = settingsName;
  function clean(value: unknown): string {
    check(typeof value === 'string' && value.length > 0);
    return (value as string).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ');
  }
  function version(value: unknown) { check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0); }
  function on(value: unknown) { check(typeof value === 'boolean'); return value ? '开' : '关'; }
  function describe(value: unknown): string {
    if (Array.isArray(value)) return value.map(describe).join('、') || '空列表';
    if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      return entries.map(([key, val]) => (key ? name(key) : '空文本') + '为' + describe(val)).join('，') || '无条件';
    }
    if (typeof value === 'boolean') return value ? '是' : '否';
    if (value === null) return '空值';
    return value === '' ? '空文本' : name(String(value));
  }
  function rules(list: IrreversibleRule[]) {
    check(Array.isArray(list));
    return list.map(rule => {
      fields(rule, ['ruleId', 'operation'], ['repository', 'targetBranch', 'parameters']);
      name(rule.ruleId);
      const parts = [rule.operation === 'git.merge' ? '合并代码' : name(rule.operation)];
      if ('repository' in rule) parts.push('仓库 ' + name(rule.repository));
      if ('targetBranch' in rule) parts.push('分支 ' + name(rule.targetBranch));
      if ('parameters' in rule) {
        check(rule.parameters && typeof rule.parameters === 'object' && !Array.isArray(rule.parameters));
        parts.push(describe(rule.parameters));
      }
      return parts.join('，');
    }).join('；') || '无';
  }
  function grantState(grant: ScopeGrant) {
    check(grant?.scope === 'world' || grant?.scope === 'node');
    fields(grant, grant.scope === 'node'
      ? ['scope', 'worldId', 'scopeId', 'execution', 'credentialRef', 'granted']
      : ['scope', 'worldId', 'execution', 'credentialRef', 'granted'], ['resourceKind']);
    fields(grant.execution, ['deviceId', 'instanceId']);
    name(grant.worldId); check(grant.worldId === issuer.worldId);
    if (grant.scope === 'node') name(grant.scopeId);
    name(grant.execution.deviceId); name(grant.execution.instanceId); name(grant.credentialRef);
    check(!('resourceKind' in grant) || grant.resourceKind === 'credential' || grant.resourceKind === 'browserIdentity');
    check(typeof grant.granted === 'boolean');
    return grant.granted ? '允许' : '不允许';
  }
  function events(value: NotificationEvents) {
    const labels = { ownerAction: '要老板出面', done: '做完了', problems: '出问题', system: '系统' };
    const keys = Object.keys(labels) as (keyof NotificationEvents)[];
    fields(value, keys);
    return keys.filter(key => on(value[key]) === '开').map(key => labels[key]).join('、') || '都不通知';
  }
  function roles(list: string[]) {
    check(Array.isArray(list));
    return list.map(id => {
      const fallback = clean(id);
      return roleNames && Object.hasOwn(roleNames, id) ? clean(roleNames[id]) : fallback;
    }).join('、') || '无';
  }
  function valueVersion(credential: CredentialSetting['credential']) {
    fields(credential, ['worldId', 'credentialRef', 'valueVersion']);
    check(credential.worldId === issuer.worldId);
    name(credential.credentialRef); version(credential.valueVersion);
    return credential.valueVersion;
  }
  function budget(edit: BudgetLimitEdit, previous: boolean) {
    fields(edit, ['scope', 'limit'], ['creditsEnabled']);
    const { scope, limit } = edit;
    const window = scope?.kind === 'accountWindow';
    fields(scope, ['kind', 'scopeId', window ? 'windowId' : 'currency']);
    const id = name(scope.scopeId), unit = window ? '%' : ' ' + name(scope.currency);
    let subject: string;
    switch (scope.kind) {
      case 'world': check(scope.scopeId === issuer.worldId); subject = '世界预算'; break;
      case 'node': subject = '节点「' + id + '」预算'; break;
      case 'accountWindow': subject = 'Agent「' + id + '」的「' + name(scope.windowId) + '」额度'; break;
      case 'accountMoney': subject = 'Agent「' + id + '」的金额预算'; break;
      case 'accountCredits': subject = 'Agent「' + id + '」的点数预算'; break;
      default: throw new Error('INVALID_ARGUMENT');
    }
    if ('creditsEnabled' in edit) { check(scope.kind === 'accountCredits'); on(edit.creditsEnabled); }
    if (limit === null || limit === 'unlimited') {
      check(previous || scope.kind === 'world' || scope.kind === 'node' || window);
      return { subject, amount: '不限' };
    }
    version(limit);
    check(!window || limit <= 10000);
    const places = window ? 2 : 6, digits = String(limit).padStart(places + 1, '0');
    const fraction = digits.slice(-places).replace(/0+$/, '');
    return { subject, amount: digits.slice(0, -places) + (fraction ? '.' + fraction : '') + unit };
  }
  function line(item: SettingsChange): string {
    fields(item, ['method', 'expectedVersion', 'before', 'params']);
    version(item.expectedVersion);
    const { before, params } = item;
    switch (item.method) {
      case 'budget.setLimit': {
        fields(before, ['limit']); fields(params, ['limit']);
        const from = budget(before.limit!, true), to = budget(params.limit!, false);
        check(sameSettingsTarget(item, issuer.worldId));
        return to.subject + '上限从' + from.amount + '改为' + to.amount + (params.limit!.scope.kind === 'accountCredits' ?
          '，允许使用点数从' + on(before.limit!.creditsEnabled ?? false) + '改为' + on(params.limit!.creditsEnabled ?? false) : '');
      }
      case 'approvals.setRules':
        fields(before, ['rules']); fields(params, ['rules']);
        return '需要本人批准的操作从「' + rules(before.rules!) + '」改为「' + rules(params.rules!) + '」';
      case 'privacy.setGrant': {
        fields(before, ['grant']); fields(params, ['grant']);
        const grant = params.grant!, from = grantState(before.grant!), to = grantState(grant);
        check(sameSettingsTarget(item, issuer.worldId));
        return (grant.scope === 'node' ? '节点「' + name(grant.scopeId) + '」' : '世界「' + name(grant.worldId) + '」') +
          '在设备「' + name(grant.execution.deviceId) + '」的实例「' +
          name(grant.execution.instanceId) + '」使用' + (grant.resourceKind === 'browserIdentity' ? '浏览身份' : '凭据') +
          '「' + name(grant.credentialRef) + '」从' + from + '改为' + to;
      }
      case 'privacy.setCredential': {
        fields(before, ['credential']); fields(params, ['credential']);
        const from = valueVersion(before.credential!), to = valueVersion(params.credential!);
        check(sameSettingsTarget(item, issuer.worldId) && (to === 0 ? from > 0 : to === from + 1));
        const label = '凭据「' + name(params.credential!.credentialRef) + '」';
        return to === 0 ? label + '删除：值从这台电脑的钥匙串移除，它的授权全部关闭' :
          from === 0 ? label + '登记：值存进这台电脑的钥匙串' : label + '换成新的值';
      }
      case 'notifications.configure': {
        fields(before, ['enabled', 'sound'], ['events', 'mutedRoles']); fields(params, ['enabled', 'sound'], ['events', 'mutedRoles']);
        check(!('events' in params) || 'events' in before);
        check(!('mutedRoles' in params) || 'mutedRoles' in before);
        if ('events' in before && !('events' in params)) events(before.events!);
        if ('mutedRoles' in before && !('mutedRoles' in params)) roles(before.mutedRoles!);
        const parts = ['系统通知从' + on(before.enabled) + '改为' + on(params.enabled) + '，声音从' + on(before.sound) + '改为' + on(params.sound)];
        if ('events' in params) parts.push('通知的事从「' + events(before.events!) + '」改为「' + events(params.events!) + '」');
        if ('mutedRoles' in params) parts.push('静音的岗位从「' + roles(before.mutedRoles!) + '」改为「' + roles(params.mutedRoles!) + '」');
        return parts.join('，');
      }
      default: throw new Error('INVALID_ARGUMENT');
    }
  }

  const challenge = JSON.parse(raw), change = JSON.parse(details);
  check(challenge && typeof challenge === 'object' && !Array.isArray(challenge));
  check(['challengeId', 'controlId', 'world', 'request', 'expiresAtMs'].every(key => Object.hasOwn(challenge, key)));
  const { request, world: issuer } = challenge;
  const batch = request?.operation === 'owner.applySettings';
  check(!('device' in challenge) && (batch ? challenge.kind === 'settings' : !('kind' in challenge)));
  const roleNames = challenge.roleNames;
  if ('roleNames' in challenge) {
    check(batch && roleNames && typeof roleNames === 'object' && !Array.isArray(roleNames));
    for (const [id, label] of Object.entries(roleNames)) { check(id.length > 0); clean(label); }
  }
  fields(request, ['operation', 'operationDigest', 'targetId', 'targetVersion', ...(batch ? ['settingsBytes'] : [])]);
  fields(issuer, ['deviceId', 'instanceId', 'worldId']);
  name(challenge.challengeId); name(challenge.controlId); name(issuer.deviceId);
  const world = name(issuer.worldId), instance = name(issuer.instanceId);
  version(challenge.expiresAtMs); version(request.targetVersion);
  fields(change, ['method', 'target', 'params', ...(batch ? [] : ['expectedVersion'])]);
  check(canonicalJson(challenge) === raw && canonicalJson(change) === details &&
    request.operationDigest === detailsHash && change.method === request.operation &&
    canonicalJson(change.target) === canonicalJson(issuer), 'OWNER_DIGEST_MISMATCH');
  if (batch) {
    check(request.settingsBytes === details && request.targetVersion === 0 &&
      request.targetId === 'owner.settings:' + issuer.worldId, 'OWNER_DIGEST_MISMATCH');
    fields(change.params, ['changes']);
    check(Array.isArray(change.params.changes) && change.params.changes.length);
    const title = world === '所选项目' ? '保存所选世界的设置' : '保存世界「' + world + '」的设置';
    return [title, ...change.params.changes.map(line)].join('\n');
  }
  check(request.operation === 'budget.setLimit');
  check(change.expectedVersion === request.targetVersion, 'OWNER_DIGEST_MISMATCH');
  fields(change.params, ['limit']);
  const edit = change.params.limit;
  const { subject, amount } = budget(edit, false);
  const { kind, scopeId, windowId } = edit.scope;
  check(request.targetId === ['budget.limit', kind, scopeId, ...(windowId ? [windowId] : [])].join(':'), 'OWNER_DIGEST_MISMATCH');
  const title = (world === '所选项目' ? '所选世界的预算设置' : '世界「' + world + '」的预算设置') + '（实例「' + instance + '」，版本 ' + request.targetVersion + '）';
  return title + '\n' + subject + '上限改为' + amount +
    (kind === 'accountCredits' ? '\n允许动用 credits：' + (edit.creditsEnabled ? '开启' : '关闭') : '');
}
