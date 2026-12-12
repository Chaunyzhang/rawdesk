import type { ExecutionScope, RoleAddress } from '@rawdesk/contracts/base';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InboxItem, SystemMessage } from '@rawdesk/contracts/owner';
import type { LedgerScope } from '@rawdesk/contracts/round';

type Item = InboxItem;
type Details = Record<string, unknown>;
type Reader = { readRow(ref: { domain: string; id: string }): { version: number; value: Details } | undefined };

export const agentItem = (item: Item) =>
  ['question', 'decision', 'material', 'approval', 'execution.formPending', 'execution.permissionPending'].includes(item.kind);

export function organizationName(tx: Reader, domain: 'role' | 'node' | 'org', id: string) {
  const value = tx.readRow({ domain: 'organization.' + domain, id })?.value;
  const saved = value?.organization as { values?: { displayName?: string } } | undefined;
  return saved?.values?.displayName || (domain === 'role' && typeof value?.displayName === 'string' ? value.displayName : undefined);
}

export function agentName(tx: Reader, accountRef: string | undefined, driverId?: string) {
  const registration = accountRef &&
    (tx.readRow({ domain: 'occupancy.account', id: accountRef })?.value as RegisteredAccount | undefined)?.registration;
  switch (driverId ?? (registration && registration.driverId)) {
    case 'claude': return 'Claude Code';
    case 'codex': return 'Codex';
    case 'agy': case 'antigravity': return 'Antigravity';
    default: return 'Agent';
  }
}

export function budgetBody(scope: LedgerScope, threshold: number, name?: string) {
  const label = scope.kind === 'world' ? '这个世界的预算' : scope.kind === 'node' ?
    (name ? '节点「' + name + '」的预算' : '这个节点的预算') : (name ?? '这个 Agent') + ' 的额度';
  return threshold === 80 ? label + '已用到 80%。' : label + '已用满，新的活已暂停。调高上限或等额度恢复后自动继续。';
}

export function failureBody(kind: string, role: string, agent: string) {
  if (kind === 'execution.ACCOUNT_LOGIN_REQUIRED') return role + ' 用的 ' + agent + ' 未登录，请重新登录。';
  if (kind === 'execution.ACCOUNT_QUOTA_EXHAUSTED') return role + ' 用的 ' + agent + ' 额度已用完，请稍后重试。';
  return role + ' 这一轮，' + agent + ' 的模型服务出错，这一轮没做完。';
}

export const detailsRef = (id: string) => ({ domain: 'owner-inbox.systemDetails', id });

export function clearReminder(tx: Reader, id: string, kind: SystemMessage['kind'], expectedVersion?: number) {
  const ref = { domain: 'owner-inbox.item', id };
  const row = tx.readRow(ref);
  // The binding or ledger trigger may already have applied this same transition in this transaction.
  return row?.value.kind === kind && row.value.status === 'open' && (expectedVersion === undefined || row.version === expectedVersion)
    ? [{ ref, ...(expectedVersion !== undefined && { expectedVersion }),
    next: { version: row.version + 1, value: { ...row.value, status: 'resolved' } } }] : [];
}

export function clearAgentMissing(tx: Reader, role: RoleAddress, scope: Partial<ExecutionScope>, version?: number) {
  const scopeId = scope.scope === 'node' ? scope.scopeId ?? null : null;
  return clearReminder(tx, JSON.stringify(['execution.accountMissing', scopeId, role.roleId]), 'execution.accountMissing', version);
}

// Use the original threshold event's identity when the ledger's brake is lifted.
export function clearBudgetReminder(tx: Reader, scope: LedgerScope) {
  const ledgerId = JSON.stringify([scope.kind, scope.scopeId, scope.windowId ?? null]);
  const id = tx.readRow({ domain: 'owner-inbox.budgetActive', id: ledgerId })?.value.itemId;
  return typeof id === 'string' ? clearReminder(tx, id, 'budget.alert') : [];
}

function legacyAccountRef(item: Item): string | undefined {
  let key: unknown;
  try { key = JSON.parse(item.itemId); } catch { return; }
  if (!Array.isArray(key) || key[0] !== item.kind || typeof key[1] !== 'string') return;
  if (key[1] === 'account' && typeof key[2] === 'string') return key[2];
}

export function systemMessage(tx: Reader, item: Item, eventData?: Details): SystemMessage | undefined {
  const stored = tx.readRow(detailsRef(item.itemId))?.value;
  const details: Details = { sourceId: item.sourceId, ...eventData, ...stored };
  const role = organizationName(tx, 'role', item.sourceRole.roleId) ?? '这个岗位';
  let body = item.body;
  const kind = item.kind === 'runtime.failed' && item.itemId.startsWith('["runtime.buildFailed",') ? 'runtime.buildFailed' : item.kind;
  let category: SystemMessage['category'];
  switch (kind) {
    case 'budget.alert': {
      const threshold = details.threshold ?? (body.includes('80%') ? 80 : 100);
      category = threshold === 100 ? 'reminder' : 'notification';
      const scope = details.scope as LedgerScope | undefined;
      details.threshold = threshold;
      if (!stored) {
        details.originalBody = body;
        body = scope ? budgetBody(scope, Number(threshold), scope.kind === 'node' ?
          organizationName(tx, 'node', scope.scopeId) : agentName(tx, scope.scopeId)) :
          threshold === 80 ? '预算已用到 80%。' : '预算已用满，新的活已暂停。调高上限或等额度恢复后自动继续。';
      }
      break;
    }
    case 'execution.accountMissing':
      category = 'reminder';
      if (!stored) body = role + ' 还没连上 Agent，暂时不能开始工作。';
      break;
    case 'execution.processStopFailed':
      category = 'reminder';
      if (!stored) body = role + ' 这一轮的进程停不下来';
      break;
    case 'execution.unsent':
      category = 'reminder';
      if (!stored) body = role + ' 有消息没能发给 Agent。';
      break;
    case 'execution.ACCOUNT_LOGIN_REQUIRED': case 'execution.ACCOUNT_QUOTA_EXHAUSTED': case 'execution.VENDOR_ERROR':
      category = kind === 'execution.VENDOR_ERROR' ? 'error' : 'reminder';
      if (!stored) {
        details.originalBody = body;
        const reason = body.indexOf('厂商回报：');
        if (reason >= 0) details.vendorReason = body.slice(reason + '厂商回报：'.length);
        const accountRef = legacyAccountRef(item);
        if (accountRef) details.accountRef = accountRef;
        body = failureBody(kind, role, agentName(tx, accountRef));
      }
      break;
    case 'runtime.failed': case 'runtime.buildFailed':
      category = 'error';
      if (!stored) {
        details.originalBody = body;
        body = kind === 'runtime.buildFailed' ? 'RawDesk 新版本没能构建成功，当前版本继续运行。' :
          body.includes('退回') ? 'RawDesk 换新版本没成功，已退回上一个版本。' : 'RawDesk 换新版本没成功。';
      }
      break;
    case 'execution.invalidReport':
      category = 'error';
      if (typeof stored?.bodyAtFailure === 'string' && stored.bodyAtFailure !== body) {
        details.outcome = body;
        body = stored.bodyAtFailure;
      } else if (!stored) {
        details.originalBody = body;
        body = role + ' 这一轮的执行结果没能记下。';
      }
      break;
    case 'execution.accountSwitched':
      category = 'notification';
      break;
    case 'organization.changed':
      category = 'notification';
      details.handled = item.status === 'resolved';
      break;
    default: return;
  }
  const createdAtMs = item.createdAtMs ?? 0;
  return { itemId: item.itemId, sourceRole: item.sourceRole, scope: item.scope, worldId: item.worldId,
    ...(item.scopeId !== undefined && { scopeId: item.scopeId }),
    category, kind,
    body, details, createdAtMs, updatedAtMs: item.updatedAtMs ?? createdAtMs,
    ...(category === 'reminder' && { state: item.status === 'open' ? 'active' : 'cleared' }) };
}

export function openReminder(tx: Reader, item: Item, details: Details) {
  const ref = { domain: 'owner-inbox.item', id: item.itemId };
  const current = tx.readRow(ref);
  if (current && current.value.kind !== item.kind) throw Object.assign(new Error('Conflicting reminder identity'), {
    code: 'WRITE_CONFLICT', location: ref.domain, retry: 'reconcileFirst',
  });
  const info = detailsRef(item.itemId);
  const metadata = tx.readRow(info);
  const version = current?.version ?? 0;
  return { rows: [
    { ref, expectedVersion: version, next: { version: version + 1, value: item as Details } },
    { ref: info, expectedVersion: metadata?.version ?? 0, next: { version: (metadata?.version ?? 0) + 1, value: details } },
  ] };
}
