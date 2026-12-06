import type { BudgetLimitEdit, IrreversibleRule, SettingsChange } from '@rawdesk/contracts/owner';

export function settingsName(value: string) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, '所选项目');
}

export function budgetSubject(scope: BudgetLimitEdit['scope']) {
  switch (scope.kind) {
    case 'company': return '公司预算';
    case 'business': return '业务「' + settingsName(scope.scopeId) + '」预算';
    case 'accountWindow': return 'Agent「' + settingsName(scope.scopeId) + '」的「' + settingsName(scope.windowId!) + '」额度';
    case 'accountMoney': return 'Agent「' + settingsName(scope.scopeId) + '」的金额预算';
    case 'accountCredits': return 'Agent「' + settingsName(scope.scopeId) + '」的点数预算';
    default: throw new Error('INVALID_ARGUMENT');
  }
}

// Embedded with reviewOperation in the native service. Everything shown comes from the reviewed bytes.
export function settingsReview(changes: SettingsChange[], companyId: string): string {
  const name = settingsName;
  function describe(value: unknown): string {
    if (Array.isArray(value)) return value.map(describe).join('、') || '空列表';
    if (value !== null && typeof value === 'object')
      return Object.entries(value).map(([key, val]) => name(key) + '为' + describe(val)).join('，') || '无条件';
    if (typeof value === 'boolean') return value ? '是' : '否';
    return value === null ? '空值' : name(String(value));
  }
  function rules(list: IrreversibleRule[]): string {
    return list.map(rule => [
      rule.operation === 'git.merge' ? '合并代码' : name(rule.operation),
      rule.repository && '仓库 ' + name(rule.repository), rule.targetBranch && '分支 ' + name(rule.targetBranch),
      rule.parameters && describe(rule.parameters),
    ].filter(Boolean).join('，')).join('；') || '无';
  }
  function amount({ scope, limit }: BudgetLimitEdit) {
    if (limit === null || limit === 'unlimited') return '不限';
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('INVALID_ARGUMENT');
    const places = scope.kind === 'accountWindow' ? 2 : 6;
    const digits = String(limit).padStart(places + 1, '0');
    const fraction = digits.slice(-places).replace(/0+$/, '');
    return digits.slice(0, -places) + (fraction ? '.' + fraction : '') + (places === 2 ? '%' : ' ' + name(scope.currency!));
  }
  const on = (value: boolean | undefined) => value ? '开' : '关';
  const lines = changes.map(({ method, before, params }) => {
    switch (method) {
      case 'budget.setLimit': {
        const from = before.limit!, to = params.limit!, { scope } = to;
        return budgetSubject(scope) + '上限从' + amount(from) + '改为' + amount(to) +
          (scope.kind === 'accountCredits' ? '，允许使用点数从' + on(from.creditsEnabled) + '改为' + on(to.creditsEnabled) : '');
      }
      case 'approvals.setRules':
        return '需要本人批准的操作从「' + rules(before.rules!) + '」改为「' + rules(params.rules!) + '」';
      case 'privacy.setGrant': {
        const grant = params.grant!, state = (value: boolean) => value ? '允许' : '不允许';
        return '业务「' + name(grant.businessId) + '」在设备「' + name(grant.execution.deviceId) + '」的实例「' +
          name(grant.execution.instanceId) + '」使用' + (grant.resourceKind === 'browserIdentity' ? '浏览身份' : '凭据') +
          '「' + name(grant.credentialRef) + '」从' + state(before.grant!.granted) + '改为' + state(grant.granted);
      }
      case 'notifications.configure':
        return '系统通知从' + on(before.enabled) + '改为' + on(params.enabled) + '，声音从' + on(before.sound) + '改为' + on(params.sound);
      default: throw new Error('INVALID_ARGUMENT');
    }
  });
  if (!lines.length) throw new Error('INVALID_ARGUMENT');
  const company = name(companyId);
  return [company === '所选项目' ? '保存所选公司的设置' : '保存公司「' + company + '」的设置', ...lines].join('\n');
}
