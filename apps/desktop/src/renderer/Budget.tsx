import { useEffect, useState } from 'react';
import type { CommandError, WorldAddress } from '@rawdesk/contracts/base';
import type { LedgerBalance, LedgerScope, UsageBasis } from '@rawdesk/contracts/round';
import type { Outcome } from '../preload/mail.js';
import type { BudgetSource, BudgetView, LimitChange, OwnerApi, OwnerChange, OwnerPreview, OwnerResult } from '../preload/owner.js';
import { errorMessage, receiptLabel, type Locale } from './errors.js';

const words = {
  zh: {
    business: '业务预算', company: '公司全局预算', window: '订阅账号额度', noRound: '这个岗位现在没有在跑的轮次，暂时没有适用的预算。',
    round: '本轮', account: '账号', model: '模型', used: '已用', reserved: '在途预留', correction: '订正', limit: '上限', noLimit: '未设上限', zeroLimit: '上限为 0，这个范围已停新派单',
    share: '已用加在途占上限', reported: '厂商回报', estimated: '估算', confidence: '可信度', basisSource: '来源', reason: '依据', at: '读数时间',
    edit: '改上限', review: '核对后本人确认', closeEditor: '收起', loading: '正在读取…', retry: '重新读取', newLimit: '新上限', invalid: '金额最多 6 位小数，百分比最多 2 位小数且不超过 100%',
    summary: '操作', target: '目标', impact: '影响', digest: '操作摘要', version: '依据版本', confirm: '本人确认并提交', discard: '放弃', close: '关闭',
    confirming: '等待本人确认…', cancelled: '已取消本人确认，没有提交', decision: '决定号', changeVersion: '版本',
    setLimit: (scope: string, amount: string) => `${scope}：上限改为 ${amount}`,
    limitImpact: '用到 80% 提醒一次；已用加在途到 100% 后，这个范围停止新派单和唤醒。正在跑的轮次照常结束，来信照常收下。',
    accounts: (refs: string) => `本业务在用的账号：${refs}（取自各岗位和 Worker 最近一轮）`,
    noAccount: '本业务还没有岗位或 Worker 跑过轮，没有在用的账号，所以没有账号额度账。',
    noWindows: (ref: string) => `账号 ${ref} 跑的轮没有额度窗口，账号额度这道刹车对它不适用。`,
  },
  en: {
    business: 'Business budget', company: 'Company budget', window: 'Subscription windows', noRound: 'This role has no round running, so no budget applies yet.',
    round: 'This round', account: 'Account', model: 'Model', used: 'Used', reserved: 'Reserved', correction: 'Correction', limit: 'Limit', noLimit: 'No limit', zeroLimit: 'The limit is 0, so no new dispatch starts in this scope',
    share: 'Used and reserved of limit', reported: 'Reported by vendor', estimated: 'Estimated', confidence: 'Confidence', basisSource: 'Source', reason: 'Basis', at: 'Read at',
    edit: 'Change limit', review: 'Review, then confirm in person', closeEditor: 'Hide', loading: 'Loading…', retry: 'Read again', newLimit: 'New limit', invalid: 'Up to 6 decimals for money, 2 for percent, at most 100%',
    summary: 'Operation', target: 'Target', impact: 'Effect', digest: 'Operation digest', version: 'Based on version', confirm: 'Confirm in person and submit', discard: 'Discard', close: 'Close',
    confirming: 'Waiting for your confirmation…', cancelled: 'Confirmation cancelled. Nothing was submitted.', decision: 'Decision', changeVersion: 'version',
    setLimit: (scope: string, amount: string) => `${scope}: change the limit to ${amount}`,
    limitImpact: 'One reminder at 80%. When used plus reserved reaches 100%, no new dispatch or wake-up starts in this scope. Running rounds finish and mail is still received.',
    accounts: (refs: string) => `Accounts this business uses: ${refs} (from the latest round of each role and worker)`,
    noAccount: 'No role or worker of this business has run a round, so no account is in use and there is no account window.',
    noWindows: (ref: string) => `Rounds on account ${ref} have no quota window, so the account brake does not apply to them.`,
  },
};

const confidenceText = {
  low: { zh: '低', en: 'low' }, medium: { zh: '中', en: 'medium' }, high: { zh: '高', en: 'high' },
};

// Money is in millionths of the currency, windows in basis points. Shown exactly, at least two decimals.
function fixed(value: number, scale: number, digits: number): string {
  const sign = value < 0 ? '-' : '';
  const whole = Math.abs(value);
  const fraction = String(whole % scale).padStart(digits, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${sign}${Math.floor(whole / scale)}.${fraction}`;
}

export const formatQuantity = (scope: LedgerScope, value: number) =>
  scope.kind === 'accountWindow' ? `${fixed(value, 100, 2)}%` : `${fixed(value, 1_000_000, 6)} ${scope.currency ?? ''}`.trim();

// Returns the limit in the scope's unit, or undefined when the text is not a valid amount.
export function parseLimit(scope: LedgerScope, text: string): number | undefined {
  const digits = scope.kind === 'accountWindow' ? 2 : 6;
  const match = new RegExp(`^(\\d+)(?:\\.(\\d{1,${digits}}))?$`).exec(text.trim());
  if (!match) return undefined;
  const value = Number(match[1]) * 10 ** digits + Number((match[2] ?? '').padEnd(digits, '0'));
  if (!Number.isSafeInteger(value)) return undefined;
  return scope.kind === 'accountWindow' && value > 10_000 ? undefined : value;
}

export function scopeName(scope: LedgerScope, locale: Locale): string {
  const text = words[locale];
  if (scope.kind === 'node') return `${text.business} ${scope.scopeId}`;
  if (scope.kind === 'world') return text.company;
  return `${text.account} ${scope.scopeId} · ${scope.windowId}`;
}

export function basisText(basis: UsageBasis, locale: Locale): string {
  const text = words[locale];
  const at = `${text.at} ${new Date(basis.observedAtMs).toISOString()}`;
  if (basis.kind === 'reported') return `${text.reported} · ${text.basisSource} ${basis.sourceRef} · ${at}`;
  const confidence = basis.confidence ? ` · ${text.confidence} ${confidenceText[basis.confidence][locale]}` : '';
  return `${text.estimated}${confidence} · ${text.reason} ${basis.reason ?? ''} · ${text.basisSource} ${basis.sourceRef} · ${at}`;
}

export function LedgerLine({ balance, locale, onEdit }: { balance: LedgerBalance; locale: Locale; onEdit?(balance: LedgerBalance): void }) {
  const text = words[locale];
  const { scope, limit } = balance;
  let limitText: string;
  if (limit === undefined) limitText = text.noLimit;
  else if (limit === 0) limitText = `${text.limit} ${formatQuantity(scope, 0)} · ${text.zeroLimit}`;
  // Rounded down, so the share never reads 80% or 100% before the brake fact does.
  else limitText = `${text.limit} ${formatQuantity(scope, limit)} · ${text.share} ${Math.floor(((balance.used + balance.reserved) * 100) / limit)}%`;
  return (
    <li>
      <strong>{scopeName(scope, locale)}</strong>
      <p>
        {text.used} {formatQuantity(scope, balance.used)} · {text.reserved} {formatQuantity(scope, balance.reserved)}
        {balance.correction !== 0 && <> · {text.correction} {formatQuantity(scope, balance.correction)}</>}
        {' · '}{limitText}
      </p>
      {/* A ledger without any usage posting yet has no reading to source. */}
      {balance.basis && <small>{basisText(balance.basis, locale)}</small>}
      {onEdit && <button type="button" onClick={() => onEdit(balance)}>{text.edit}</button>}
    </li>
  );
}

export const scopeKey = (scope: LedgerScope) => [scope.kind, scope.scopeId, scope.windowId ?? ''].join('\n');


// An account a business's rounds ran on, with the quota windows those rounds were bound to. No window means the
// account brake did not apply to them.
export interface AccountUse {
  accountRef: string;
  windowIds: readonly string[];
}

export function BudgetBody({ view, accounts, locale, onEdit }: {
  view: BudgetView; accounts?: readonly AccountUse[] | undefined; locale: Locale; onEdit?(balance: LedgerBalance): void;
}) {
  const text = words[locale];
  const { binding, snapshot } = view;
  return (
    <section aria-label={text.business}>
      {binding && (
        <p>
          {text.round} · {binding.scopeId ?? binding.worldId} · {text.account} {binding.accountRef} · {text.model} {binding.model}
        </p>
      )}
      {accounts && (accounts.length === 0 ? <p>{text.noAccount}</p> : (
        <>
          <p>{text.accounts(accounts.map(account => account.accountRef).join('、'))}</p>
          {accounts.filter(account => account.windowIds.length === 0).map(account => (
            <p key={account.accountRef}>{text.noWindows(account.accountRef)}</p>
          ))}
        </>
      ))}
      {!snapshot ? <p>{text.noRound}</p> : (
        <ul>
          {snapshot.node && <LedgerLine balance={snapshot.node} locale={locale} {...(onEdit ? { onEdit } : {})} />}
          <LedgerLine balance={snapshot.world} locale={locale} {...(onEdit ? { onEdit } : {})} />
          {snapshot.accountWindows.map(window => (
            <LedgerLine key={scopeKey(window.scope)} balance={window} locale={locale} {...(onEdit ? { onEdit } : {})} />
          ))}
        </ul>
      )}
    </section>
  );
}

// What the owner reads before confirming. The digest beside it is what gets signed.
export interface ChangeLines {
  summary: string;
  target: string;
  impact: string;
}

export function limitLines(change: LimitChange, locale: Locale): ChangeLines {
  const { scope, limit } = change.params.limit;
  const { worldId, deviceId, instanceId } = change.company;
  return {
    summary: words[locale].setLimit(scopeName(scope, locale), formatQuantity(scope, limit)),
    target: `${worldId} · ${deviceId}/${instanceId}`,
    impact: words[locale].limitImpact,
  };
}

export function resultText(result: OwnerResult, locale: Locale): string {
  const text = words[locale];
  if (!('commandId' in result)) return text.cancelled;
  if ('error' in result) return `${receiptLabel(result.status, locale)} · ${errorMessage(result.error, locale)}`;
  const { decisionId, version } = result.result;
  const decided = typeof decisionId === 'string' ? ` · ${text.decision} ${decisionId}` : '';
  const versioned = typeof version === 'number' ? ` · ${text.changeVersion} ${version}` : '';
  return `${receiptLabel(result.status, locale)}${decided}${versioned}`;
}

// The engine took the change or may have. Either way this command and its proof are spent.
export const spent = (result: OwnerResult | undefined) =>
  result !== undefined && 'commandId' in result && result.status !== 'failed';

export function ChangePreview({ lines, preview, locale }: { lines: ChangeLines; preview: OwnerPreview; locale: Locale }) {
  const text = words[locale];
  return (
    <dl>
      <dt>{text.summary}</dt><dd>{lines.summary}</dd>
      <dt>{text.target}</dt><dd>{lines.target} · {preview.targetId}</dd>
      <dt>{text.version}</dt><dd>{preview.targetVersion}</dd>
      <dt>{text.impact}</dt><dd>{lines.impact}</dd>
      <dt>{text.digest}</dt><dd><code>{preview.digest}</code></dd>
    </dl>
  );
}

// Shows the change, asks for the system owner confirmation and reports what the engine did with it.
// After an applied or unknown outcome it does not confirm again: the owner checks the state and starts a new change.
export function ConfirmChange({ api, change, lines, locale, onResult, onClose }: {
  api: OwnerApi; change: OwnerChange; lines: ChangeLines; locale: Locale;
  onResult?(result: OwnerResult): void; onClose(): void;
}) {
  const text = words[locale];
  const [preview, setPreview] = useState<OwnerPreview>();
  const [error, setError] = useState<CommandError>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<OwnerResult>();

  useEffect(() => {
    let current = true;
    setPreview(undefined);
    setResult(undefined);
    void api.prepare(change).then(outcome => {
      if (!current) return;
      if (outcome.ok) setPreview(outcome.value);
      setError(outcome.ok ? undefined : outcome.error);
    });
    return () => {
      current = false;
    };
  }, [api, change]);

  const done = spent(result);

  async function confirm() {
    if (!preview || busy || done) return;
    setBusy(true);
    try {
      const outcome = await api.confirm(change, preview.digest);
      setResult(outcome);
      onResult?.(outcome);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      {error && <p role="alert">{errorMessage(error, locale)}</p>}
      {preview && <ChangePreview lines={lines} preview={preview} locale={locale} />}
      {result && <p role="status">{resultText(result, locale)}</p>}
      <button type="button" disabled={!preview || busy || done} onClick={() => void confirm()}>{busy ? text.confirming : text.confirm}</button>
      <button type="button" disabled={busy} onClick={onClose}>{result ? text.close : text.discard}</button>
    </section>
  );
}

// The input is locked while a change is under review. Closing the review starts a new change with a new command id.
// expectedVersion is the limit row version the owner looked at, as budget.read returned it.
export const limitChangeFor = (company: WorldAddress, balance: LedgerBalance, limit: number, commandId: string): LimitChange => ({
  operation: 'budget.setLimit', commandId, company,
  params: { limit: { scope: balance.scope, limit } }, expectedVersion: balance.limitVersion,
});

function LimitEditor({ api, company, balance, locale, onResult, onClose }: {
  api: OwnerApi; company: WorldAddress; balance: LedgerBalance; locale: Locale;
  onResult(result: OwnerResult): void; onClose(): void;
}) {
  const text = words[locale];
  const [input, setInput] = useState({ text: '', commandId: crypto.randomUUID() });
  const [change, setChange] = useState<LimitChange>();
  const limit = parseLimit(balance.scope, input.text);

  return (
    <div>
      <label>
        {text.newLimit} · {scopeName(balance.scope, locale)}{' '}
        <input
          value={input.text}
          inputMode="decimal"
          disabled={change !== undefined}
          onChange={event => {
            const next = event.target.value;
            setInput(current => (next === current.text ? current : { text: next, commandId: crypto.randomUUID() }));
          }}
        />
        {balance.scope.kind === 'accountWindow' ? ' %' : ` ${balance.scope.currency ?? ''}`}
      </label>
      {input.text !== '' && limit === undefined && <p role="alert">{text.invalid}</p>}
      {!change && (
        <>
          <button
            type="button"
            disabled={limit === undefined}
            onClick={() => limit !== undefined && setChange(limitChangeFor(company, balance, limit, input.commandId))}
          >
            {text.review}
          </button>
          <button type="button" onClick={onClose}>{text.closeEditor}</button>
        </>
      )}
      {change && (
        <ConfirmChange
          api={api} change={change} lines={limitLines(change, locale)} locale={locale}
          onResult={onResult}
          onClose={() => {
            setChange(undefined);
            setInput(current => ({ ...current, commandId: crypto.randomUUID() }));
          }}
        />
      )}
    </div>
  );
}

// One business read per account in use: each read returns the business and company ledgers and that account's windows.
// The business and company ledgers come from the first read; the windows of every account are listed.
export function mergeAccountViews(views: readonly BudgetView[]): BudgetView {
  const [first, ...rest] = views;
  if (!first?.snapshot) return first!;
  const seen = new Set(first.snapshot.accountWindows.map(window => scopeKey(window.scope)));
  const accountWindows = [...first.snapshot.accountWindows];
  for (const window of rest.flatMap(view => view.snapshot?.accountWindows ?? [])) {
    if (seen.has(scopeKey(window.scope))) continue;
    seen.add(scopeKey(window.scope));
    accountWindows.push(window);
  }
  return { ...first, snapshot: { ...first.snapshot, accountWindows } };
}

// A business source with accounts in use is read once per account; any failed read fails the whole view.
export async function readBudgetView(
  api: Pick<OwnerApi, 'budget'>, source: BudgetSource, accounts?: readonly AccountUse[],
): Promise<Outcome<BudgetView>> {
  const sources: BudgetSource[] = 'company' in source && accounts && accounts.length > 0
    ? accounts.map(({ accountRef }) => ({ company: source.company, params: { ...source.params, accountRef } }))
    : [source];
  const views: BudgetView[] = [];
  for (const outcome of await Promise.all(sources.map(one => api.budget(one)))) {
    if (!outcome.ok) return outcome;
    views.push(outcome.value);
  }
  return { ok: true, value: mergeAccountViews(views) };
}

// accounts, for a business source, are the accounts its rounds ran on: their windows are read and listed too.
export function Budget({ api, source, accounts, locale }: {
  api: OwnerApi; source: BudgetSource; accounts?: readonly AccountUse[] | undefined; locale: Locale;
}) {
  const text = words[locale];
  const [view, setView] = useState<BudgetView>();
  const [error, setError] = useState<CommandError>();
  const [editingKey, setEditingKey] = useState<string>();
  const [reads, setReads] = useState(0);
  // Read again when the source changes in value, not on every new object from the parent.
  const sourceKey = JSON.stringify([source, accounts]);

  // Another source starts empty, so nothing from the previous business stays on screen.
  useEffect(() => {
    setView(undefined);
    setError(undefined);
    setEditingKey(undefined);
  }, [sourceKey]);

  useEffect(() => {
    let current = true;
    void readBudgetView(api, source, accounts).then(outcome => {
      if (!current) return;
      if (outcome.ok) setView(outcome.value);
      setError(outcome.ok ? undefined : outcome.error);
    });
    return () => {
      current = false;
    };
  }, [api, sourceKey, reads]);

  const reload = () => setReads(count => count + 1);
  const snapshot = view?.snapshot;
  // The editor follows the latest read of the same ledger.
  const editing = snapshot && [...(snapshot.node ? [snapshot.node] : []), snapshot.world, ...snapshot.accountWindows]
    .find(balance => scopeKey(balance.scope) === editingKey);

  // Applied or unknown: read the ledger again to see the limit and its version where they stand.
  function settled(result: OwnerResult) {
    if (spent(result)) reload();
  }

  return (
    <div>
      {error && <p role="alert">{errorMessage(error, locale)} <button type="button" onClick={reload}>{text.retry}</button></p>}
      {!view ? (!error && <p>{text.loading}</p>) : (
        <BudgetBody view={view} accounts={accounts} locale={locale} onEdit={balance => setEditingKey(scopeKey(balance.scope))} />
      )}
      {view && editing && (
        <LimitEditor
          key={editingKey}
          api={api} company={view.company} balance={editing} locale={locale}
          onResult={settled} onClose={() => setEditingKey(undefined)}
        />
      )}
    </div>
  );
}
